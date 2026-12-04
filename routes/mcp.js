"use strict";

/**
 * リモート MCP サーバー公開（Phase 2b: POST /api/mcp）
 *
 * - @modelcontextprotocol/sdk の StreamableHTTPServerTransport をステートレス構成で使用する。
 * - 公開ツールはすべて読み取り専用・公開データのみ（search_archive / get_schedule / get_recent_streams / get_stream_info）。
 * - 上流 nassy 保護のため services/archive-client.js（LRU キャッシュ・inflight 合流・サーキットブレーカー）を共有する。
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { z } = require("zod");
const { ipKeyGenerator } = require("express-rate-limit");
const { getArchiveClient } = require("../services/archive-client");
const { getArchiveSnapshot, querySnapshotVideos } = require("../services/archive-snapshot");
const { getCachedEventsSnapshot } = require("../services/events-snapshot");

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const ALLOWED_HOST_RE = /^(?:koinoyamai\.love|test\.koinoyamai\.love|localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/;
const SEARCH_RATE_WINDOW_MS = 60 * 1000;
const SEARCH_RATE_MAX = 10;

const searchRateBuckets = new Map();

/** DNS Rebinding 対策用の Host ヘッダー検証 */
function isValidHostHeader(hostHeader) {
  if (typeof hostHeader !== "string") return false;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed || trimmed.length > 255) return false;
  return ALLOWED_HOST_RE.test(trimmed);
}

/** IP 単位の search_archive スロットリング（10 req/min/IP） */
function checkSearchRateLimit(ipKey, now = Date.now()) {
  if (searchRateBuckets.size > 2000) {
    for (const [k, b] of searchRateBuckets.entries()) {
      if (now >= b.resetAt) searchRateBuckets.delete(k);
    }
  }
  let bucket = searchRateBuckets.get(ipKey);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + SEARCH_RATE_WINDOW_MS };
    searchRateBuckets.set(ipKey, bucket);
  }
  if (bucket.count >= SEARCH_RATE_MAX) {
    const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    return { allowed: false, retryAfterSec };
  }
  bucket.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

function truncateExcerpt(text, maxLen = 200) {
  const clean = String(text || "")
    .replace(/<\/?mark>/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen) + "...";
}

function safeYoutubeVideoUrl(videoId, fallbackUrl) {
  if (typeof videoId === "string" && VIDEO_ID_RE.test(videoId)) {
    return `https://www.youtube.com/watch?v=${videoId}`;
  }
  if (typeof fallbackUrl === "string" && /^https?:\/\//i.test(fallbackUrl.trim())) {
    return fallbackUrl.trim();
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
  if (!data || typeof data !== "object") return { total: 0, hits: [] };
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

function mcpJsonResult(payload, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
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

function createMcpServer({ db, client, clientIp = "unknown" }) {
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

  server.registerTool(
    "search_archive",
    {
      title: "アーカイブ全文検索",
      description:
        "恋乃夜まいの YouTube 配信アーカイブから、タイトル・文字起こし（字幕）・コメント・ライブチャットを全文検索します。q または author の少なくとも一方を指定してください。",
      inputSchema: {
        q: z.string().max(100).optional().describe("検索キーワード（最大100文字）"),
        author: z.string().max(200).optional().describe("ライブチャット投稿者名（最大200文字）"),
        kind: z.enum(["all", "title", "transcript", "comment", "chat"]).optional().describe("検索対象種別（既定 all）"),
        category: z.string().max(50).optional().describe("カテゴリ名（例: ASMR, 雑談, 歌枠）"),
        limit: z.number().int().min(1).max(20).optional().describe("取得件数（既定 10 / 上限 20）"),
        offset: z.number().int().min(0).max(1000).optional().describe("オフセット（既定 0）"),
      },
      annotations: readOnlyAnnotations,
    },
    async (args) => {
      const q = typeof args.q === "string" ? args.q.trim() : "";
      const author = typeof args.author === "string" ? args.author.trim() : "";
      if (!q && !author) {
        return mcpJsonResult({ error: "invalid_arguments", message: "q または author のいずれかを指定してください。" }, true);
      }

      const rate = checkSearchRateLimit(clientIp);
      if (!rate.allowed) {
        return mcpJsonResult(
          {
            error: "rate_limited",
            message: "検索リクエストの上限に達しました。しばらく待ってから再試行してください。",
            retryAfterSec: rate.retryAfterSec,
          },
          true
        );
      }

      const limit = args.limit ?? 10;
      const offset = args.offset ?? 0;
      const params = new URLSearchParams();
      if (q) params.set("q", q);
      if (author) params.set("author", author);
      if (args.kind) params.set("kind", args.kind);
      if (args.category) params.set("category", args.category);
      params.set("limit", String(limit));
      params.set("offset", String(offset));

      const res = await client.fetchJson(`/api/search?${params.toString()}`, {
        timeoutMs: client.searchTimeoutMs,
      });
      if (!res.ok) {
        return mcpJsonResult(
          {
            error: res.circuitOpen ? "upstream_unavailable" : res.aborted ? "upstream_timeout" : "upstream_error",
            message: "現在アーカイブ検索サーバーにアクセスできません。時間をおいて再試行してください。",
          },
          true
        );
      }
      return mcpJsonResult(formatSearchHits(res.body, limit));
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
      annotations: readOnlyAnnotations,
    },
    async (args) => {
      const daysAhead = args.days_ahead ?? 7;
      const from = formatJstDateBoundary(0).slice(0, 10) + " 00:00:00";
      const to = formatJstDateBoundary(daysAhead + 1).slice(0, 10) + " 00:00:00";

      let rows = null;
      const snap = getCachedEventsSnapshot();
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
          return mcpJsonResult({ error: "db_error", message: "予定データの取得に失敗しました。" }, true);
        }
      }

      const items = (rows || []).map((e) => ({
        id: e.id,
        title: e.title || "",
        platform: e.platform || "other",
        event_type: e.event_type || "live",
        start_time: toJstIso(e.start_time),
        end_time: toJstIso(e.end_time),
        url: e.url || null,
        description: e.description ? truncateExcerpt(e.description, 200) : null,
      }));
      return mcpJsonResult({ timezone: "Asia/Tokyo", days_ahead: daysAhead, count: items.length, events: items });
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
      },
      annotations: readOnlyAnnotations,
    },
    async (args) => {
      const limit = args.limit ?? 10;
      const category = typeof args.category === "string" ? args.category.trim() : "";

      let videos = null;
      let total = null;
      const snap = getArchiveSnapshot();
      if (snap && Array.isArray(snap.videos)) {
        const res = querySnapshotVideos(snap, { category, sort: "stream_at_desc", limit, offset: 0 });
        videos = res.videos;
        total = res.total;
      } else {
        const params = new URLSearchParams({ sort: "stream_at_desc", limit: String(limit), offset: "0" });
        if (category) params.set("category", category);
        const res = await client.fetchJson(`/api/videos?${params.toString()}`);
        if (!res.ok) {
          return mcpJsonResult({ error: "upstream_unavailable", message: "アーカイブ一覧の取得に失敗しました。" }, true);
        }
        videos = Array.isArray(res.body && res.body.videos) ? res.body.videos.slice(0, limit) : [];
        total = typeof res.body?.total === "number" ? res.body.total : videos.length;
      }

      const items = (videos || []).map((v) => ({
        video_id: v.video_id,
        title: v.title || "",
        kind: v.kind || null,
        stream_at_jst: toJstIso(v.stream_at_jst || v.stream_date_jst),
        duration_sec: v.duration_sec ?? null,
        categories: Array.isArray(v.categories) ? v.categories : [],
        url: safeYoutubeVideoUrl(v.video_id, v.url),
        has_transcript: Boolean(v.has_transcript),
        has_chapters: Boolean(v.has_chapters),
        has_minutes: Boolean(v.has_minutes),
      }));
      return mcpJsonResult({ total, returned: items.length, streams: items });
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
      annotations: readOnlyAnnotations,
    },
    async (args) => {
      const id = args.stream_id;
      const [videoRes, chaptersRes, minuteRows] = await Promise.all([
        client.fetchJson(`/api/video/${id}`),
        client.fetchJson(`/api/chapters/${id}`),
        dbAllAsync(
          db,
          "SELECT start_ms, end_ms, topic, summary FROM video_minutes WHERE video_id = ? ORDER BY start_ms ASC LIMIT 100",
          [id]
        ).catch(() => []),
      ]);

      if (!videoRes.ok && (!minuteRows || !minuteRows.length)) {
        return mcpJsonResult(
          {
            error: videoRes.status === 404 ? "not_found" : "upstream_unavailable",
            message: videoRes.status === 404 ? "指定された配信が見つかりませんでした。" : "配信情報の取得に失敗しました。",
          },
          true
        );
      }

      const v = (videoRes.ok && videoRes.body) || {};
      const chapters = chaptersRes.ok && chaptersRes.body ? chaptersRes.body : null;
      return mcpJsonResult({
        video_id: id,
        title: v.title || "",
        kind: v.kind || null,
        stream_at_jst: toJstIso(v.stream_at_jst || v.stream_date_jst),
        duration_sec: v.duration_sec ?? null,
        view_count: v.view_count ?? null,
        like_count: v.like_count ?? null,
        categories: Array.isArray(v.categories) ? v.categories : [],
        url: safeYoutubeVideoUrl(id, v.url),
        chapters,
        minutes_count: minuteRows.length,
        minutes: minuteRows.map((r) => ({
          start_ms: r.start_ms,
          end_ms: r.end_ms,
          topic: r.topic || "",
          summary: truncateExcerpt(r.summary || "", 200),
        })),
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
  const client = (opts && opts.client) || getArchiveClient();

  app.post("/api/mcp", async (req, res) => {
    const clientIp = extractClientIp(req);
    const server = createMcpServer({ db, client, clientIp });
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
};
