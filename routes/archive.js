/**
 * YouTube アーカイブ検索 API のリバースプロキシ
 *
 * 実体は別ホスト (192.168.1.70:8766) で動く api.py（SQLite FTS5 + ひらがな正規化）。
 * このホストからは到達できるが公開されていないため、ここで同一オリジンに中継する。
 * 上流通信・キャッシュ・同時実行合流・サーキットブレーカーは services/archive-client.js に集約。
 * 詳細: 恋乃夜まい_YT_Data/API_HANDOVER.md
 *
 *   GET /api/archive/videos?category=&limit=&offset=&sort=
 *   GET /api/archive/search?q=&kind=&category=&limit=&offset=
 *   GET /api/archive/video/:id
 *   GET /api/archive/stats
 *   GET /api/archive/thumbnail/:id
 *   GET /api/archive/buzzwords?year=&top=  →  GET /api/buzzwords?year=&top= (公開プロキシ)
 */

const crypto = require("crypto");
const ctx = require("../services/context");
const { getArchiveClient } = require("../services/archive-client");
const { getHybridSearch, VALID_MODES } = require("../services/hybrid-search");
const { sharedSearchLimiter, limitSearchWhen, MAX_SEARCH_QUERY_CHARS } = require("../lib/search-limit");
const {
  getArchiveSnapshot,
  querySnapshotVideos,
  refreshArchiveSnapshot,
} = require("../services/archive-snapshot");

const client = getArchiveClient();
const ARCHIVE_API_BASE = client.baseUrl;

/** 上流の JSON をキャッシュ付きで中継する */
async function proxyJson(res, pathWithQuery, opts) {
  const result = await client.fetchJson(pathWithQuery, opts);
  if (result.cacheStatus) res.set("X-Archive-Cache", result.cacheStatus);
  return res.status(result.status).json(result.body);
}

/** クエリから許可したキーだけを取り出して上流へ渡す */
function pickQuery(req, keys) {
  const params = new URLSearchParams();
  for (const key of keys) {
    const value = req.query[key];
    if (value === undefined || value === null || value === "") continue;
    params.set(key, String(Array.isArray(value) ? value[0] : value));
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

function register(app, opts = {}) {
  app.get("/api/archive/health", async (req, res) => {
    await client.refreshHealth();
    const state = client.getHealthState();
    const body = { status: state.healthy ? "ok" : "down", upstream: state.healthy ? "ok" : "down", checkedAt: state.checkedAt };
    const status = state.healthy ? 200 : 503;
    res.set("Access-Control-Allow-Origin", "*");
    return res.status(status).json(body);
  });

  const statsExtrasCache = new WeakMap();
  app.get("/api/archive/stats", async (req, res) => {
    const snap = getArchiveSnapshot();
    if (snap && snap.stats) {
      res.set("X-Archive-Cache", "SNAPSHOT");
      let extras = statsExtrasCache.get(snap);
      if (!extras) {
        const videos = Array.isArray(snap.videos) ? snap.videos : [];
        let totalDurationSec = 0;
        for (const v of videos) {
          const sec = Number(v && v.duration_sec);
          if (Number.isFinite(sec) && sec > 0) totalDurationSec += sec;
        }
        extras = {
          total_videos: videos.length,
          total_duration_sec: Math.round(totalDurationSec),
          generated_at: snap.generatedAt || null,
        };
        statsExtrasCache.set(snap, extras);
      }
      return res.json({ ...snap.stats, ...extras });
    }
    await proxyJson(res, "/api/stats");
  });

  app.get("/api/archive/videos", async (req, res) => {
    const snap = getArchiveSnapshot();
    if (snap && Array.isArray(snap.videos)) {
      res.set("X-Archive-Cache", "SNAPSHOT");
      return res.json(querySnapshotVideos(snap, {
        category: req.query.category,
        sort: req.query.sort,
        limit: req.query.limit,
        offset: req.query.offset,
      }));
    }
    await proxyJson(res, "/api/videos" + pickQuery(req, ["category", "limit", "offset", "sort"]));
  });

  // 内部トリガ: nassy 側の配信後処理・日次バッチ完了時にスナップショットを即時再生成する
  // 認証は x-notify-token（NOTIFY_API_TOKEN、timingSafeEqual・fail-closed）
  app.post("/api/internal/archive/refresh", async (req, res) => {
    if (!ctx.NOTIFY_API_TOKEN) return res.status(503).json({ error: "Notification API is not configured" });
    const providedBuf = Buffer.from(String(req.headers["x-notify-token"] || ""), "utf8");
    const expectedBuf = Buffer.from(String(ctx.NOTIFY_API_TOKEN), "utf8");
    const valid = providedBuf.length === expectedBuf.length && crypto.timingSafeEqual(providedBuf, expectedBuf);
    if (!valid) return res.status(401).json({ error: "Unauthorized" });
    const snap = await refreshArchiveSnapshot({ includeBuzzwords: req.query.buzzwords !== "0" });
    client.invalidateSearchCache("internal-refresh");
    return res.json({
      ok: !!snap,
      generatedAt: snap ? snap.generatedAt : null,
      videos: snap && Array.isArray(snap.videos) ? snap.videos.length : 0,
    });
  });

  // semantic / hybrid は埋め込み計算＋ベクトル検索を伴うため、公開検索共通のレート制限を掛ける。
  // keyword は上流 FTS＋キャッシュ・サーキットブレーカー経由なので既存の archiveLimiter のみ（issue #283）。
  const searchLimiter = (opts && opts.searchLimiter) || sharedSearchLimiter();
  const isCostlySearchMode = (req) => {
    const m = typeof req.query.mode === "string" ? req.query.mode.trim().toLowerCase() : "";
    return m !== "" && m !== "keyword";
  };
  app.get("/api/archive/search", limitSearchWhen(isCostlySearchMode, searchLimiter), async (req, res) => {
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const author = typeof req.query.author === "string" ? req.query.author.trim() : "";
    const rawMode = typeof req.query.mode === "string" ? req.query.mode.trim().toLowerCase() : "";
    if (!q && !author) return res.status(400).json({ error: "検索キーワード (q) がありません (author でも可)" });
    if (q.length > MAX_SEARCH_QUERY_CHARS) return res.status(400).json({ error: "検索キーワードが長すぎます" });
    if (author.length > 200) return res.status(400).json({ error: "ユーザー名が長すぎます" });
    if (rawMode && !VALID_MODES.has(rawMode)) {
      return res.status(400).json({ error: "無効な検索モードです (keyword / semantic / hybrid)" });
    }
    if (!rawMode || rawMode === "keyword") {
      const result = await client.search({
        q,
        author,
        kind: typeof req.query.kind === "string" ? req.query.kind : "all",
        category: typeof req.query.category === "string" ? req.query.category : "",
        limit: req.query.limit,
        offset: req.query.offset,
        timeoutMs: client.searchTimeoutMs,
      });
      if (result.cacheStatus) res.set("X-Archive-Cache", result.cacheStatus);
      return res.status(result.status).json(result.body);
    }

    const hs = (opts && opts.hybridSearch) || getHybridSearch();
    const result = await hs.search({
      q,
      author,
      kind: typeof req.query.kind === "string" ? req.query.kind : "all",
      category: typeof req.query.category === "string" ? req.query.category : "",
      limit: req.query.limit,
      offset: req.query.offset,
      mode: rawMode,
    });
    if (!result.ok) {
      return res.status(result.status).json(result.body);
    }
    if (result.cacheStatus) res.set("X-Archive-Cache", result.cacheStatus);
    return res.json(result.body);
  });

  app.get("/api/archive/authors", async (req, res) => {
    const prefix = typeof req.query.q === "string" ? req.query.q.trim() : "";
    if (prefix.length > 100) return res.status(400).json({ error: "ユーザー名が長すぎます" });
    await proxyJson(res, "/api/authors" + pickQuery(req, ["q", "limit"]));
  });

  app.get("/api/archive/video/:id", async (req, res) => {
    const id = req.params.id;
    if (!VIDEO_ID_RE.test(id)) return res.status(400).json({ error: "invalid video_id" });
    await proxyJson(res, `/api/video/${id}`);
  });

  // 字幕の有無と出自を判定（バッジ表示用）。上流が 404 を返したら {has_transcript:false} を返す。
  // 一覧の各カードで表示対象だけをチェックするため、ビデオ単体の有無判定に特化する。
  // source は「その動画で実際に使われている字幕」（whisper 優先、なければ youtube_auto）。
  // フルの字幕は1本400KB超あるため from_ms/to_ms で meta のみを取りに行く（約500B）。
  // 字幕の有無と出自は動画ごとに不変なので、上流への問い合わせをキャッシュする
  // （ページ送りのたびに N 本分のリクエストが飛ぶのを防ぐ）
  const TRANSCRIPT_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24h
  // キーは形式が正しければ存在しない動画 ID でも作られる（上流 404 もキャッシュする）ため、
  // 上限なしだと無制限に肥大する。Map の挿入順を使った LRU で打ち切る（#284 SEC-16）。
  const TRANSCRIPT_CACHE_MAX = Math.max(1, Number(opts.transcriptCacheMax) || 2000);
  const transcriptCache = new Map();
  const transcriptCacheSet = (key, entry) => {
    transcriptCache.delete(key);
    transcriptCache.set(key, entry);
    while (transcriptCache.size > TRANSCRIPT_CACHE_MAX) {
      transcriptCache.delete(transcriptCache.keys().next().value);
    }
  };
  app.get("/api/archive/transcript/:id", async (req, res) => {
    const id = req.params.id;
    if (!VIDEO_ID_RE.test(id)) return res.status(400).json({ error: "invalid video_id" });

    const cacheKey = `/api/archive/transcript/${id}`;
    const cached = transcriptCache.get(cacheKey);
    if (cached && Date.now() < cached.expires) {
      // 参照されたものを末尾へ（LRU）
      transcriptCacheSet(cacheKey, cached);
      res.set("X-Archive-Cache", "HIT");
      return res.json(cached.value);
    }
    if (cached) transcriptCache.delete(cacheKey);

    let upstream;
    try {
      upstream = await client.fetchUpstream(`/api/transcript/${id}?from_ms=1&to_ms=2`, client.jsonTimeoutMs);
    } catch (err) {
      client.noteUpstreamFailure(err);
      return res.status(504).json({ error: "アーカイブAPIに接続できません", has_transcript: null, source: null });
    }
    let value;
    if (upstream.status !== 200) {
      value = { video_id: id, has_transcript: false, source: null };
    } else {
      let body = null;
      try { body = await upstream.json(); } catch { body = null; }
      const source = (body && body.meta && body.meta.source) || null;
      value = { video_id: id, has_transcript: true, source };
    }
    transcriptCacheSet(cacheKey, { value, expires: Date.now() + TRANSCRIPT_CACHE_TTL_MS });
    res.set("X-Archive-Cache", "MISS");
    return res.json(value);
  });

  // チャプター（タイムスタンプ txt）を取得する。上流が 404 ならそのまま 404 を返す。
  // チャプターの有無判定は /api/archive/videos 等では行わず、カードごとにこのエンドポイントを叩く。
  app.get("/api/archive/chapters/:id", async (req, res) => {
    const id = req.params.id;
    if (!VIDEO_ID_RE.test(id)) return res.status(400).json({ error: "invalid video_id" });
    await proxyJson(res, `/api/chapters/${id}`);
  });

  // 要約の有無を、与えられた video_ids から判定して返す（バッジ表示用）
  // data: { flags: { <video_id>: { has_minutes: true } , ... } }
  // ids は重複を除いて先頭 MINUTES_IDS_MAX 件まで。件数無制限だと IN (?, ?, …) が巨大になり
  // SQLite の変数上限や DB 負荷に直結する（#284 SEC-16）。画面は 1 ページ分（≤100）しか送らない。
  const MINUTES_IDS_MAX = 100;
  app.get("/api/archive/minutes", async (req, res) => {
    const rawIds = String(req.query.ids || "");
    const ids = [...new Set(rawIds
      .split(",")
      .map((s) => String(s).trim())
      .filter((s) => VIDEO_ID_RE.test(s)))]
      .slice(0, MINUTES_IDS_MAX);
    const flags = {};
    if (!ids.length) return res.json({ flags });
    if (!ctx.db) return res.json({ flags });
    ctx.db.all(
      `SELECT DISTINCT video_id FROM video_minutes WHERE video_id IN (${ids.map(() => "?").join(",")})`,
      ids,
      (err, rows) => {
        if (err) return res.json({ flags });
        (rows || []).forEach((r) => { flags[r.video_id] = { has_minutes: true }; });
        return res.json({ flags });
      }
    );
  });

  // 1本の配信の要約（5分チャンクの topic/summary/facts）を時系列で返す
  app.get("/api/archive/minutes/:id", async (req, res) => {
    const id = req.params.id;
    if (!VIDEO_ID_RE.test(id)) return res.status(400).json({ error: "invalid video_id" });
    if (!ctx.db) return res.status(503).json({ error: "db unavailable" });
    ctx.db.all(
      `SELECT start_ms, end_ms, topic, summary, facts, title, stream_date_jst, url, section
       FROM video_minutes WHERE video_id=? ORDER BY start_ms ASC LIMIT 800`,
      [id],
      (err, rows) => {
        if (err) return res.status(500).json({ error: "db error" });
        if (!rows || !rows.length) return res.status(404).json({ error: "minutes not found" });
        const segments = rows.map((r) => {
          let facts = [];
          try { facts = JSON.parse(r.facts || "[]"); } catch { facts = []; }
          if (!Array.isArray(facts)) facts = [];
          return {
            start_ms: r.start_ms, end_ms: r.end_ms,
            topic: r.topic || "", summary: r.summary || "",
            section: r.section || "",
            facts, url: r.url || "",
          };
        });
        return res.json({
          video_id: id,
          title: rows[0].title || "",
          stream_date_jst: rows[0].stream_date_jst || "",
          count: segments.length,
          segments,
        });
      }
    );
  });

  function serveBuzzwordsFromSnapshot(req, res) {
    const snap = getArchiveSnapshot();
    if (!snap || !snap.buzzwords || typeof snap.buzzwords !== "object") return false;
    const yearParam = req.query.year != null && req.query.year !== "" ? String(req.query.year) : "";
    const topParam = parseInt(req.query.top, 10);
    const top = Number.isFinite(topParam) && topParam > 0 ? topParam : 100;
    if (top > 100) return false; // スナップショットは上位100件を保持
    if (yearParam) {
      const hit = snap.buzzwords[yearParam];
      if (!hit) return false;
      res.set("X-Archive-Cache", "SNAPSHOT");
      if (Array.isArray(hit.buzzwords) && top < hit.buzzwords.length) {
        return res.json({ ...hit, buzzwords: hit.buzzwords.slice(0, top) });
      }
      return res.json(hit);
    }
    const years = Object.keys(snap.buzzwords).sort((a, b) => Number(b) - Number(a));
    if (!years.length) return false;
    const by_year = {};
    const total_videos_by_year = {};
    let updated_at = null;
    for (const y of years) {
      const entry = snap.buzzwords[y];
      by_year[y] = Array.isArray(entry.buzzwords) ? entry.buzzwords.slice(0, top) : [];
      total_videos_by_year[y] = entry.total_videos || 0;
      if (!updated_at && entry.updated_at) updated_at = entry.updated_at;
    }
    res.set("X-Archive-Cache", "SNAPSHOT");
    return res.json({ available_years: years.map(Number), by_year, total_videos_by_year, updated_at });
  }

  app.get("/api/archive/buzzwords", async (req, res) => {
    if (serveBuzzwordsFromSnapshot(req, res)) return;
    await proxyJson(res, "/api/buzzwords" + pickQuery(req, ["year", "top"]), {
      timeoutMs: 90000,
    });
  });

  // 公開エイリアス: /api/buzzwords は /api/archive/buzzwords と同じ
  app.get("/api/buzzwords", async (req, res) => {
    if (serveBuzzwordsFromSnapshot(req, res)) return;
    await proxyJson(res, "/api/buzzwords" + pickQuery(req, ["year", "top"]), {
      timeoutMs: 90000,
    });
  });

  app.get("/api/archive/thumbnail/:id", async (req, res) => {
    const id = String(req.params.id || "").replace(/\.(jpg|jpeg|webp|png)$/i, "");
    if (!VIDEO_ID_RE.test(id)) return res.status(400).json({ error: "invalid video_id" });

    let upstream;
    try {
      upstream = await client.fetchUpstream(`/api/thumbnail/${id}`, client.thumbTimeoutMs);
    } catch {
      return res.status(502).end();
    }
    if (!upstream.ok) return res.status(upstream.status).end();

    let buf;
    try {
      buf = Buffer.from(await upstream.arrayBuffer());
    } catch {
      return res.status(502).end();
    }

    res.set("Content-Type", upstream.headers.get("content-type") || "image/jpeg");
    // nginx の /api/ ロケーションが no-store を付けるため実際には効かないが、
    // 直叩き・将来的な location 追加に備えて上流の意図を保持しておく
    res.set("Cache-Control", "public, max-age=31536000, immutable");
    const etag = upstream.headers.get("etag");
    if (etag) res.set("ETag", etag);
    return res.send(buf);
  });
}

module.exports = {
  register,
  ARCHIVE_API_BASE,
  refreshHealth: () => client.refreshHealth(),
  isUpstreamDown: () => client.isUpstreamDown(),
};
