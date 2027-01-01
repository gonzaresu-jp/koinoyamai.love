"use strict";

/**
 * リモート MCP サーバー公開（Phase 2b + Phase 4a/4b-1/4b-2: POST /api/mcp）
 *
 * - @modelcontextprotocol/sdk の StreamableHTTPServerTransport をステートレス構成で使用する。
 * - 公開ツールはすべて読み取り専用・公開データのみ（search_archive / get_schedule / get_recent_streams / get_stream_info）。
 * - search_archive は services/hybrid-search.js（全文×ベクトル RRF 統合）を利用する。
 * - 全 5 ツールに outputSchema / structuredContent および MCP Apps リソース（ui://koinoyamai/viewer.html）を付与する。
 * - MCP_API_KEY（任意）を設定すると Bearer API キー認証が有効になる（ヘッダーなしの公開アクセスは維持）。
 * - 有効な Bearer キーは MCP_API_KEY に一致するもの、または api_keys テーブルの発行済みキー
 *   （revoked=0。発行は POST /api/keys・services/api-keys.js。認証成功で last_used_at を更新）。
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { z } = require("zod");
const { ipKeyGenerator } = require("express-rate-limit");
const apiKeys = require("../services/api-keys");
const { getArchiveClient } = require("../services/archive-client");
const { getArchiveSnapshot, querySnapshotVideos } = require("../services/archive-snapshot");
const { getCachedEventsSnapshot } = require("../services/events-snapshot");
const {
  createHybridSearch,
  getHybridSearch,
  truncateExcerpt,
  safeYoutubeVideoUrl,
  thumbnailUrlFor,
} = require("../services/hybrid-search");

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const ALLOWED_HOST_RE = /^(?:koinoyamai\.love|test\.koinoyamai\.love|localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/;
const SEARCH_RATE_WINDOW_MS = 60 * 1000;
const SEARCH_RATE_MAX = 10;
const MAIN_TWITTER_USERNAME = "koinoya_mai";
const MAIN_TWITTER_URL_RE = /^https:\/\/(?:x\.com|twitter\.com)\/koinoya_mai\/status\/\d+/i;
const MAIN_TWITTER_MEDIA_BASE_URL = "https://koinoyamai.love/api/twitter-media/file";
const MCP_APP_URI = "ui://koinoyamai/viewer.html";
const MCP_APP_MIME = "text/html;profile=mcp-app";
const MCP_APP_META = {
  ui: {
    prefersBorder: false,
    csp: {
      resourceDomains: ["https://i.ytimg.com", "https://koinoyamai.love"],
    },
  },
};
const MCP_TOOL_UI_META = {
  ui: {
    resourceUri: MCP_APP_URI,
  },
};
const MCP_APP_HTML_PATH = path.join(__dirname, "..", "webui", "dist", "mcp-app-viewer.html");

let cachedMcpAppHtml = null;
function loadMcpAppHtml() {
  if (cachedMcpAppHtml) return cachedMcpAppHtml;
  try {
    cachedMcpAppHtml = fs.readFileSync(MCP_APP_HTML_PATH, "utf8");
    return cachedMcpAppHtml;
  } catch {
    return '<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>まいちゃんビューア</title></head><body><p>UI リソースを読み込めませんでした。テキスト結果を参照してください。</p></body></html>';
  }
}

const searchRateBuckets = new Map();

/** DNS Rebinding 対策用の Host ヘッダー検証 */
function isValidHostHeader(hostHeader) {
  if (typeof hostHeader !== "string") return false;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed || trimmed.length > 255) return false;
  return ALLOWED_HOST_RE.test(trimmed);
}

/** IP 単位の search_archive スロットリング（10 req/min/IP） */
function checkSearchRateLimit(ipKey, now = Date.now(), buckets = searchRateBuckets) {
  if (buckets.size > 2000) {
    for (const [k, b] of buckets.entries()) {
      if (now >= b.resetAt) buckets.delete(k);
    }
  }
  let bucket = buckets.get(ipKey);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + SEARCH_RATE_WINDOW_MS };
    buckets.set(ipKey, bucket);
  }
  if (bucket.count >= SEARCH_RATE_MAX) {
    const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    return { allowed: false, retryAfterSec };
  }
  bucket.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

/** 設定済みの MCP_API_KEY（未設定・空なら ""）。リクエストごとに読む */
function getConfiguredMcpApiKey(env = process.env) {
  const raw = env ? env.MCP_API_KEY : undefined;
  return typeof raw === "string" ? raw.trim() : "";
}

/** timingSafeEqual による一定時間比較（長さ違いは即不一致。例外を投げない） */
function safeEqualStrings(actual, expected) {
  const a = Buffer.from(String(actual), "utf8");
  const b = Buffer.from(String(expected), "utf8");
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** Authorization ヘッダーから Bearer トークンを取り出す（非 Bearer 形式・空トークンは null） */
function extractBearerToken(authHeader) {
  const raw = typeof authHeader === "string" ? authHeader.trim() : "";
  if (!raw) return null;
  const m = /^Bearer[ \t]+(.+)$/i.exec(raw);
  return m ? m[1].trim() || null : null;
}

/**
 * POST /api/mcp の任意 Bearer API キー認証（AGENTS.md §3 流儀: 比較は timingSafeEqual）。
 * 1. MCP_API_KEY 未設定・空            → 全リクエスト許可（従来どおり公開）
 * 2. 設定済み + Authorization なし・空  → 許可（公開アクセス維持）
 * 3. 設定済み + Bearer キー一致        → 許可
 * 4. 設定済み + 不一致・非 Bearer 形式 → 拒否（401 + WWW-Authenticate: Bearer）
 *    ※ 不一致の Bearer は発行済みキー（api_keys テーブル）でもう一度判定する（POST ハンドラ側）。
 */
function checkMcpBearerAuth(authHeader, configuredKey) {
  const key = typeof configuredKey === "string" ? configuredKey.trim() : "";
  if (!key) return { allowed: true };
  const raw = typeof authHeader === "string" ? authHeader.trim() : "";
  if (!raw) return { allowed: true };
  const presented = extractBearerToken(raw);
  if (!presented) return { allowed: false, reason: "scheme" };
  if (!safeEqualStrings(presented, key)) return { allowed: false, reason: "key" };
  return { allowed: true };
}

function escapeSqlLike(str) {
  return String(str || "").replace(/[\\%_]/g, (ch) => "\\" + ch);
}

/** SQLite CURRENT_TIMESTAMP (UTC) 等を +09:00 ISO 8601 に変換 */
function utcSqliteToJstIso(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/.test(s)) return s;
  let ms = NaN;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) {
    ms = Date.parse(s.replace(" ", "T") + "Z");
  } else {
    ms = Date.parse(s);
  }
  if (!Number.isFinite(ms)) return toJstIso(s);
  const d = new Date(ms + 9 * 3600 * 1000);
  const p2 = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}T${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}+09:00`;
}

function normalizeMainTweetUrl(rawUrl, tweetId) {
  if (typeof rawUrl === "string") {
    const trimmed = rawUrl.trim();
    if (MAIN_TWITTER_URL_RE.test(trimmed)) return trimmed;
    if (/^https?:\/\/(?:x\.com|twitter\.com)\//i.test(trimmed)) return null;
  }
  if (tweetId != null && /^\d{5,25}$/.test(String(tweetId).trim())) {
    return `https://x.com/${MAIN_TWITTER_USERNAME}/status/${String(tweetId).trim()}`;
  }
  return null;
}

function toJstIso(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s}T00:00:00+09:00`;
  const norm = s.replace(" ", "T");
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(norm)) return `${norm}:00+09:00`;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(norm)) return `${norm}+09:00`;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(norm)) return norm;
  return s;
}

/**
 * nassy /api/search のレスポンスから MCP 向けの構造化ヒット一覧を組み立てる。
 * - 抜粋は最大 200 文字にカット
 * - タイムスタンプ URL (?t=...s) は位置情報を持つ transcript（字幕）ヒット時のみ自動生成
 */
function formatSearchHits(data, limit = 10) {
  if (!data || typeof data !== "object") return { total: 0, returned: 0, hits: [] };
  const videosMap = (data.videos && !Array.isArray(data.videos) && typeof data.videos === "object")
    ? data.videos
    : {};
  const out = [];

  const pushHit = (hit, kind) => {
    if (!hit || typeof hit !== "object") return;
    const vid = typeof hit.video_id === "string" ? hit.video_id : "";
    const meta = (vid && videosMap[vid]) || {};
    const baseUrl = safeYoutubeVideoUrl(vid, hit.url || meta.url);

    let url = baseUrl;
    let timestampSec = null;
    if (kind === "transcript") {
      const ms = typeof hit.start_ms === "number" ? hit.start_ms : (typeof hit.offset_sec === "number" ? hit.offset_sec * 1000 : null);
      if (typeof ms === "number" && Number.isFinite(ms) && ms > 0 && VIDEO_ID_RE.test(vid)) {
        timestampSec = Math.floor(ms / 1000);
        url = `https://www.youtube.com/watch?v=${vid}&t=${timestampSec}s`;
      }
    }

    const entry = {
      video_id: vid || null,
      title: hit.title || meta.title || "",
      kind,
      stream_date_jst: meta.stream_date_jst || hit.stream_date_jst || null,
      excerpt: truncateExcerpt(hit.snippet || hit.text || hit.title || "", 200),
      url,
      thumbnail_url: thumbnailUrlFor(vid),
    };
    if (timestampSec !== null) entry.timestamp_sec = timestampSec;
    if (kind === "chat" && hit.author) entry.author = String(hit.author);
    out.push(entry);
  };

  for (const h of Array.isArray(data.title) ? data.title : []) pushHit(h, "title");
  for (const kind of ["transcript", "comment", "chat"]) {
    for (const h of Array.isArray(data[kind]) ? data[kind] : []) pushHit(h, kind);
  }
  for (const h of Array.isArray(data.results) ? data.results : []) pushHit(h, h.kind || "unknown");
  for (const h of Array.isArray(data.hits) ? data.hits : []) pushHit(h, h.kind || "unknown");

  const capped = out.slice(0, Math.max(1, Math.min(20, limit)));
  return {
    total: typeof data.total_hits === "number" ? data.total_hits : (typeof data.total === "number" ? data.total : out.length),
    returned: capped.length,
    hits: capped,
  };
}

/** 正常応答用: 後方互換テキスト（content）と構造化データ（structuredContent）を同時返却 */
function mcpStructuredResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

/** エラー応答用: outputSchema 検証と衝突しないよう structuredContent は付けない */
function mcpErrorResult(payload) {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}

function formatJstDateBoundary(daysOffset) {
  const d = new Date(Date.now() + daysOffset * 86400 * 1000 + 9 * 3600 * 1000);
  const p2 = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`;
}

function dbAllAsync(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    if (!db) return resolve([]);
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
  });
}

function dbGetAsync(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    if (!db) return resolve(null);
    db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null)));
  });
}

function createMcpServer({
  db,
  client,
  hybridSearch,
  clientIp = "unknown",
  searchRateBuckets: buckets = searchRateBuckets,
  skipSnapshots = false,
}) {
  const activeClient = client || getArchiveClient();
  const activeHybrid = hybridSearch || (client ? createHybridSearch({ archiveClient: activeClient }) : getHybridSearch());

  const server = new McpServer({
    name: "koinoyamai-love",
    version: "1.0.0",
  });

  const readOnlyAnnotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };

  server.registerResource(
    "koinoyamai-viewer",
    MCP_APP_URI,
    {
      title: "まいちゃんアーカイブ・予定ビューア",
      description: "配信アーカイブ検索・配信予定・最近の配信・詳細/AI要約・メイン X 投稿を表示する MCP Apps リッチ UI",
      mimeType: MCP_APP_MIME,
      _meta: MCP_APP_META,
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: MCP_APP_MIME,
          text: loadMcpAppHtml(),
          _meta: MCP_APP_META,
        },
      ],
    })
  );

  server.registerTool(
    "search_archive",
    {
      title: "アーカイブ検索（ハイブリッド対応）",
      description:
        "恋乃夜まいの YouTube 配信アーカイブから、タイトル・文字起こし（字幕）・コメント・ライブチャットおよび AI 配信要約をハイブリッド検索（RRF）します。q または author の少なくとも一方を指定してください。",
      inputSchema: {
        q: z.string().max(100).optional().describe("検索キーワード（最大100文字）"),
        author: z.string().max(200).optional().describe("ライブチャット投稿者名（最大200文字）"),
        mode: z.enum(["hybrid", "keyword", "semantic"]).optional().describe("検索方式（既定 hybrid: 全文×意味検索RRF、keyword: 全文のみ、semantic: AI要約のみ）"),
        kind: z.enum(["all", "title", "transcript", "comment", "chat"]).optional().describe("検索対象種別（既定 all）"),
        category: z.string().max(50).optional().describe("カテゴリ名（例: ASMR, 雑談, 歌枠）"),
        limit: z.number().int().min(1).max(20).optional().describe("取得件数（既定 10 / 上限 20）"),
        offset: z.number().int().min(0).max(1000).optional().describe("オフセット（既定 0）"),
      },
      outputSchema: {
        mode: z.enum(["hybrid", "keyword", "semantic"]),
        effective_mode: z.enum(["hybrid", "keyword", "semantic"]),
        fallback: z.boolean(),
        semantic_status: z.string(),
        rrf_k: z.number().int(),
        partial: z.boolean().optional(),
        pending_kinds: z.array(z.string()).optional(),
        total: z.number().int(),
        returned: z.number().int(),
        hits: z.array(z.object({
          video_id: z.string().nullable(),
          title: z.string(),
          kind: z.string(),
          stream_date_jst: z.string().nullable(),
          excerpt: z.string(),
          url: z.string().nullable(),
          thumbnail_url: z.string().nullable(),
          sources: z.array(z.string()),
          rrf_score: z.number(),
          timestamp_sec: z.number().int().optional(),
          topic: z.string().optional(),
          author: z.string().optional(),
        })),
      },
      annotations: readOnlyAnnotations,
      _meta: MCP_TOOL_UI_META,
    },
    async (args) => {
      const q = typeof args.q === "string" ? args.q.trim() : "";
      const author = typeof args.author === "string" ? args.author.trim() : "";
      if (!q && !author) {
        return mcpErrorResult({ error: "invalid_arguments", message: "q または author のいずれかを指定してください。" });
      }

      const rate = checkSearchRateLimit(clientIp, Date.now(), buckets);
      if (!rate.allowed) {
        return mcpErrorResult({
          error: "rate_limited",
          message: "検索リクエストの上限に達しました。しばらく待ってから再試行してください。",
          retryAfterSec: rate.retryAfterSec,
        });
      }

      const limit = args.limit ?? 10;
      const offset = args.offset ?? 0;
      const mode = args.mode || "hybrid";

      const result = await activeHybrid.search({
        q,
        author,
        kind: args.kind || "all",
        category: args.category || "",
        limit,
        offset,
        mode,
      });

      if (!result.ok) {
        return mcpErrorResult({
          error: result.error || "upstream_error",
          message: result.error === "semantic_unavailable"
            ? "現在意味検索サーバーにアクセスできません。mode=keyword または時間をおいて再試行してください。"
            : "現在アーカイブ検索サーバーにアクセスできません。時間をおいて再試行してください。",
        });
      }

      return mcpStructuredResult({
        mode: result.mode,
        effective_mode: result.effective_mode,
        fallback: result.fallback,
        semantic_status: result.semantic_status,
        rrf_k: result.rrf_k,
        partial: Boolean(result.partial),
        pending_kinds: Array.isArray(result.pending_kinds) ? result.pending_kinds : [],
        total: result.total,
        returned: result.returned,
        hits: result.hits,
      });
    }
  );

  server.registerTool(
    "get_schedule",
    {
      title: "配信予定取得",
      description: "恋乃夜まいの今後および直近の配信・動画投稿予定を取得します（日時は +09:00 JST 明示）。",
      inputSchema: {
        days_ahead: z.number().int().min(1).max(30).optional().describe("今日から先の日数（既定 7 / 上限 30）"),
      },
      outputSchema: {
        timezone: z.string(),
        days_ahead: z.number().int(),
        count: z.number().int(),
        events: z.array(z.object({
          id: z.union([z.number().int(), z.string()]),
          title: z.string(),
          platform: z.string(),
          event_type: z.string(),
          start_time: z.string().nullable(),
          end_time: z.string().nullable(),
          url: z.string().nullable(),
          description: z.string().nullable(),
        })),
      },
      annotations: readOnlyAnnotations,
      _meta: MCP_TOOL_UI_META,
    },
    async (args) => {
      const daysAhead = args.days_ahead ?? 7;
      const from = formatJstDateBoundary(0).slice(0, 10) + " 00:00:00";
      const to = formatJstDateBoundary(daysAhead + 1).slice(0, 10) + " 00:00:00";

      let rows = null;
      const snap = skipSnapshots ? null : getCachedEventsSnapshot();
      if (snap && Array.isArray(snap.events) && (!snap.rangeTo || to <= snap.rangeTo)) {
        rows = snap.events
          .filter((e) => e && e.status !== "cancelled" && e.start_time && String(e.start_time) >= from && String(e.start_time) < to)
          .sort((a, b) => String(a.start_time).localeCompare(String(b.start_time)));
      } else {
        try {
          rows = await dbAllAsync(
            db,
            "SELECT id, title, start_time, end_time, url, platform, event_type, description, status FROM events WHERE start_time >= ? AND start_time < ? AND status != 'cancelled' ORDER BY start_time ASC LIMIT 100",
            [from, to]
          );
        } catch {
          return mcpErrorResult({ error: "db_error", message: "予定データの取得に失敗しました。" });
        }
      }

      const items = (rows || []).map((e) => ({
        id: e.id ?? "",
        title: e.title || "",
        platform: e.platform || "other",
        event_type: e.event_type || "live",
        start_time: toJstIso(e.start_time),
        end_time: toJstIso(e.end_time),
        url: e.url || null,
        description: e.description ? truncateExcerpt(e.description, 200) : null,
      }));
      return mcpStructuredResult({ timezone: "Asia/Tokyo", days_ahead: daysAhead, count: items.length, events: items });
    }
  );

  server.registerTool(
    "get_recent_streams",
    {
      title: "最近の配信アーカイブ一覧",
      description: "最近の YouTube 配信アーカイブ一覧を取得します。",
      inputSchema: {
        limit: z.number().int().min(1).max(30).optional().describe("取得件数（既定 10 / 上限 30）"),
        category: z.string().max(50).optional().describe("カテゴリ名フィルタ"),
        offset: z.number().int().min(0).optional().describe("取得開始位置（既定 0）"),
      },
      outputSchema: {
        total: z.number().int().nullable(),
        returned: z.number().int(),
        streams: z.array(z.object({
          video_id: z.string(),
          title: z.string(),
          kind: z.string().nullable(),
          stream_at_jst: z.string().nullable(),
          duration_sec: z.number().nullable(),
          categories: z.array(z.string()),
          url: z.string().nullable(),
          thumbnail_url: z.string().nullable(),
          has_transcript: z.boolean(),
          has_chapters: z.boolean(),
          has_minutes: z.boolean(),
        })),
      },
      annotations: readOnlyAnnotations,
      _meta: MCP_TOOL_UI_META,
    },
    async (args) => {
      const limit = args.limit ?? 10;
      const category = typeof args.category === "string" ? args.category.trim() : "";
      const offset = args.offset ?? 0;

      let videos = null;
      let total = null;
      const snap = skipSnapshots ? null : getArchiveSnapshot();
      if (snap && Array.isArray(snap.videos)) {
        const res = querySnapshotVideos(snap, { category, sort: "stream_at_desc", limit, offset });
        videos = res.videos;
        total = typeof res.total === "number" ? res.total : null;
      } else {
        const params = new URLSearchParams({ sort: "stream_at_desc", limit: String(limit), offset: String(offset) });
        if (category) params.set("category", category);
        const res = await activeClient.fetchJson(`/api/videos?${params.toString()}`);
        if (!res.ok) {
          return mcpErrorResult({ error: "upstream_unavailable", message: "アーカイブ一覧の取得に失敗しました。" });
        }
        videos = Array.isArray(res.body && res.body.videos) ? res.body.videos.slice(0, limit) : [];
        total = typeof res.body?.total === "number" ? res.body.total : videos.length;
      }

      const items = (videos || []).map((v) => ({
        video_id: String(v.video_id || ""),
        title: v.title || "",
        kind: v.kind || null,
        stream_at_jst: toJstIso(v.stream_at_jst || v.stream_date_jst),
        duration_sec: typeof v.duration_sec === "number" ? v.duration_sec : null,
        categories: Array.isArray(v.categories) ? v.categories : [],
        url: safeYoutubeVideoUrl(v.video_id, v.url),
        thumbnail_url: thumbnailUrlFor(v.video_id),
        has_transcript: Boolean(v.has_transcript),
        has_chapters: Boolean(v.has_chapters),
        has_minutes: Boolean(v.has_minutes),
      }));
      return mcpStructuredResult({ total, returned: items.length, streams: items });
    }
  );

  server.registerTool(
    "get_stream_info",
    {
      title: "特定配信の詳細情報取得",
      description: "YouTube 動画 ID（11文字）を指定して、配信の詳細メタデータ・チャプター・要約セグメントを取得します。",
      inputSchema: {
        stream_id: z.string().regex(VIDEO_ID_RE).describe("YouTube 動画 ID（11文字。例: Qs2UPojkiSw）"),
      },
      outputSchema: {
        video_id: z.string(),
        title: z.string(),
        kind: z.string().nullable(),
        stream_at_jst: z.string().nullable(),
        duration_sec: z.number().nullable(),
        view_count: z.number().nullable(),
        like_count: z.number().nullable(),
        categories: z.array(z.string()),
        url: z.string().nullable(),
        thumbnail_url: z.string().nullable(),
        chapters: z.union([z.array(z.unknown()), z.record(z.string(), z.unknown())]).nullable(),
        minutes_count: z.number().int(),
        minutes: z.array(z.object({
          start_ms: z.number().nullable(),
          end_ms: z.number().nullable(),
          topic: z.string(),
          summary: z.string(),
        })),
      },
      annotations: readOnlyAnnotations,
      _meta: MCP_TOOL_UI_META,
    },
    async (args) => {
      const id = args.stream_id;
      const [videoRes, chaptersRes, minuteRows] = await Promise.all([
        activeClient.fetchJson(`/api/video/${id}`),
        activeClient.fetchJson(`/api/chapters/${id}`),
        dbAllAsync(
          db,
          "SELECT start_ms, end_ms, topic, summary FROM video_minutes WHERE video_id = ? ORDER BY start_ms ASC LIMIT 100",
          [id]
        ).catch(() => []),
      ]);

      if (!videoRes.ok && (!minuteRows || !minuteRows.length)) {
        return mcpErrorResult({
          error: videoRes.status === 404 ? "not_found" : "upstream_unavailable",
          message: videoRes.status === 404 ? "指定された配信が見つかりませんでした。" : "配信情報の取得に失敗しました。",
        });
      }

      const v = (videoRes.ok && videoRes.body) || {};
      const chapters = chaptersRes.ok && chaptersRes.body ? chaptersRes.body : null;
      return mcpStructuredResult({
        video_id: id,
        title: v.title || "",
        kind: v.kind || null,
        stream_at_jst: toJstIso(v.stream_at_jst || v.stream_date_jst),
        duration_sec: typeof v.duration_sec === "number" ? v.duration_sec : null,
        view_count: typeof v.view_count === "number" ? v.view_count : null,
        like_count: typeof v.like_count === "number" ? v.like_count : null,
        categories: Array.isArray(v.categories) ? v.categories : [],
        url: safeYoutubeVideoUrl(id, v.url),
        thumbnail_url: thumbnailUrlFor(id),
        chapters,
        minutes_count: minuteRows.length,
        minutes: minuteRows.map((r) => ({
          start_ms: typeof r.start_ms === "number" ? r.start_ms : null,
          end_ms: typeof r.end_ms === "number" ? r.end_ms : null,
          topic: r.topic || "",
          summary: truncateExcerpt(r.summary || "", 200),
        })),
      });
    }
  );

  server.registerTool(
    "get_tweets",
    {
      title: "X（Twitter）メイン投稿検索・一覧",
      description:
        "恋乃夜まいのメイン X（Twitter: @koinoya_mai）の最新投稿・メディア付き投稿を取得・キーワード検索します（限定/サブアカウントは一切含みません）。",
      inputSchema: {
        q: z.string().max(100).optional().describe("検索キーワード（任意・最大100文字）"),
        media_only: z.boolean().optional().describe("画像・動画付き投稿のみに絞り込む（既定 false）"),
        limit: z.number().int().min(1).max(30).optional().describe("取得件数（既定 10 / 上限 30）"),
        offset: z.number().int().min(0).max(500).optional().describe("オフセット（既定 0）"),
      },
      outputSchema: {
        account: z.string(),
        query: z.string().nullable(),
        media_only: z.boolean(),
        total: z.number().int(),
        returned: z.number().int(),
        tweets: z.array(z.object({
          id: z.union([z.number().int(), z.string()]),
          tweet_id: z.string().nullable(),
          title: z.string(),
          text: z.string(),
          posted_at_jst: z.string().nullable(),
          url: z.string().nullable(),
          media_url: z.string().nullable(),
          media_type: z.string().nullable(),
        })),
      },
      annotations: readOnlyAnnotations,
      _meta: MCP_TOOL_UI_META,
    },
    async (args) => {
      const q = typeof args.q === "string" ? args.q.trim() : "";
      const mediaOnly = Boolean(args.media_only);
      const limit = args.limit ?? 10;
      const offset = args.offset ?? 0;

      if (!db) {
        return mcpErrorResult({ error: "db_unavailable", message: "データベースが利用できません。" });
      }

      const whereParts = [
        `(
          (
            LOWER(TRIM(COALESCE(n.platform, ''))) = 'twittermain'
            AND (
              TRIM(COALESCE(n.url, '')) = ''
              OR LOWER(COALESCE(n.url, '')) LIKE '%/koinoya_mai/status/%'
            )
          )
          OR (
            LOWER(TRIM(COALESCE(n.platform, ''))) = 'twitter'
            AND LOWER(COALESCE(n.url, '')) LIKE '%/koinoya_mai/status/%'
          )
        )`,
        `LOWER(TRIM(COALESCE(n.platform, ''))) != 'twittersub'`,
      ];
      const params = [];

      if (q) {
        const pattern = `%${escapeSqlLike(q)}%`;
        whereParts.push(`(COALESCE(n.body, '') LIKE ? ESCAPE '\\' OR COALESCE(n.title, '') LIKE ? ESCAPE '\\' OR COALESCE(tm.tweet_text, '') LIKE ? ESCAPE '\\')`);
        params.push(pattern, pattern, pattern);
      }
      if (mediaOnly) {
        whereParts.push(`tm.id IS NOT NULL`);
      }

      const joinSql = `
        FROM notifications n
        LEFT JOIN twitter_media tm
          ON tm.id = (
            SELECT MIN(tm2.id)
            FROM twitter_media tm2
            WHERE tm2.tweet_id = n.tweet_id
              AND LOWER(tm2.username) = 'koinoya_mai'
          )
        WHERE ${whereParts.join(" AND ")}
      `;

      let countRow = null;
      let rows = [];
      try {
        [countRow, rows] = await Promise.all([
          dbGetAsync(db, `SELECT COUNT(*) AS cnt ${joinSql}`, params),
          dbAllAsync(
            db,
            `SELECT n.id, n.title, n.body, n.url, n.platform, n.tweet_id, n.created_at,
                    tm.id AS media_id, tm.media_type AS media_type, tm.tweet_text AS media_text
             ${joinSql}
             ORDER BY n.id DESC LIMIT ? OFFSET ?`,
            [...params, limit, offset]
          ),
        ]);
      } catch {
        return mcpErrorResult({ error: "db_error", message: "X 投稿データの取得に失敗しました。" });
      }

      const tweets = [];
      for (const r of rows || []) {
        const pf = String(r.platform || "").trim().toLowerCase();
        if (pf === "twittersub") continue;
        const safeUrl = normalizeMainTweetUrl(r.url, r.tweet_id);
        if (!safeUrl) continue;
        const hasMedia = r.media_id != null && Number.isFinite(Number(r.media_id));
        tweets.push({
          id: r.id ?? "",
          tweet_id: r.tweet_id != null ? String(r.tweet_id) : null,
          title: r.title || "",
          text: truncateExcerpt(r.media_text || r.body || "", 300),
          posted_at_jst: utcSqliteToJstIso(r.created_at),
          url: safeUrl,
          media_url: hasMedia ? `${MAIN_TWITTER_MEDIA_BASE_URL}/${Number(r.media_id)}` : null,
          media_type: hasMedia && r.media_type ? String(r.media_type) : null,
        });
      }

      const total = countRow && typeof countRow.cnt === "number" ? countRow.cnt : tweets.length;
      return mcpStructuredResult({
        account: `@${MAIN_TWITTER_USERNAME}`,
        query: q || null,
        media_only: mediaOnly,
        total,
        returned: tweets.length,
        tweets,
      });
    }
  );

  return server;
}

function extractClientIp(req) {
  const raw = req && (req.ip || (req.socket && req.socket.remoteAddress));
  return typeof raw === "string" && raw ? ipKeyGenerator(raw) : "unknown";
}

function register(app, db, opts = {}) {
  const hasCustomClient = Boolean(opts && opts.client);
  const client = hasCustomClient ? opts.client : getArchiveClient();
  const hybridSearch = (opts && opts.hybridSearch)
    || (hasCustomClient ? createHybridSearch({ archiveClient: client }) : getHybridSearch());
  const buckets = (opts && opts.searchRateBuckets) || searchRateBuckets;
  const skipSnapshots = Boolean(opts && opts.skipSnapshots);

  app.post("/api/mcp", async (req, res) => {
    const configuredKey = getConfiguredMcpApiKey();
    const auth = checkMcpBearerAuth(req.headers.authorization, configuredKey);
    let authAllowed = auth.allowed;
    if (authAllowed && !configuredKey) {
      // MCP_API_KEY 未設定時も公開アクセス（全許可）は維持するが、発行済みキーが提示されたら
      // 照合して last_used_at を記録する（#282: 未設定時は発行キーの認証・利用記録が丸ごと飛ばされていた）。
      // 照合結果は許可判定に使わない（未設定＝従来どおり全許可の仕様。回帰テスト [36] 3h）。
      const presented = extractBearerToken(req.headers.authorization);
      if (presented) await apiKeys.authenticateIssuedKey(db, presented).catch(() => null);
    }
    if (!authAllowed) {
      // env キー（MCP_API_KEY）と一致しない Bearer は、発行済みキー（api_keys テーブル）でも判定する。
      // 未設定・ヘッダーなしは上で従来どおり全許可（公開維持）のため、ここに来るのは
      // 「MCP_API_KEY 設定済み + Bearer 提示」だけ。発行キーも revoked=0 の行のみ有効。
      const presented = extractBearerToken(req.headers.authorization);
      const issued = presented ? await apiKeys.authenticateIssuedKey(db, presented) : null;
      if (issued) authAllowed = true;
    }
    if (!authAllowed) {
      // 誤った Bearer キーの提示のみ拒否（ヘッダーなしの公開アクセスは上で許可済み）
      return res.status(401).set("WWW-Authenticate", 'Bearer realm="koinoyamai", error="invalid_token"').json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Unauthorized: invalid Bearer API key" },
        id: null,
      });
    }

    const clientIp = extractClientIp(req);
    const server = createMcpServer({ db, client, hybridSearch, clientIp, searchRateBuckets: buckets, skipSnapshots });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error("[mcp] request error:", err && err.message ? err.message : err);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  app.all("/api/mcp", (req, res) => {
    res.set("Allow", "POST, OPTIONS");
    return res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed. Use POST /api/mcp (stateless)." },
      id: null,
    });
  });
}

module.exports = {
  register,
  isValidHostHeader,
  formatSearchHits,
  truncateExcerpt,
  createMcpServer,
  checkSearchRateLimit,
  checkMcpBearerAuth,
  getConfiguredMcpApiKey,
  extractBearerToken,
  safeEqualStrings,
  MCP_APP_URI,
  MCP_APP_MIME,
  loadMcpAppHtml,
};
