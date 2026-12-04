"use strict";

/**
 * 全文検索（nassy）× ベクトル検索（pi-vector / llama-embed）ハイブリッド検索サービス（Phase 4a）
 *
 * - RRF (Reciprocal Rank Fusion: score = Σ 1 / (k + rank), k=60) で両ソースを統合する。
 * - llama-embed / pi-vector 保護のため、LRU キャッシュ・inflight 合流・短タイムアウト・
 *   エラー/未設定時フォールバックを実装する。
 * - routes/archive.js（HTTP API）と routes/mcp.js（MCP search_archive）の双方から共有利用する。
 */

const { getArchiveClient } = require("./archive-client");
const defaultEmbeddings = require("./embeddings");
const defaultVectordb = require("./vectordb");
const { getArchiveSnapshot: defaultGetArchiveSnapshot } = require("./archive-snapshot");

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const VALID_MODES = new Set(["keyword", "semantic", "hybrid"]);
const DEFAULT_RRF_K = 60;
const DEFAULT_VECTOR_TIMEOUT_MS = Number(process.env.HYBRID_VECTOR_TIMEOUT_MS) || 2500;
const DEFAULT_CACHE_TTL_MS = 3 * 60 * 1000;
const DEFAULT_CACHE_MAX_ENTRIES = 200;
const DEFAULT_MIN_SEMANTIC_SCORE = 0.30;
const DEFAULT_VECTOR_COLLECTION = process.env.VECTOR_DB_COLLECTION || "mai";
const THUMBNAIL_BASE_URL = "https://koinoyamai.love/api/archive/thumbnail";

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

function thumbnailUrlFor(videoId) {
  return typeof videoId === "string" && VIDEO_ID_RE.test(videoId)
    ? `${THUMBNAIL_BASE_URL}/${videoId}`
    : null;
}

function normalizeStartMs(hit) {
  if (!hit || typeof hit !== "object") return null;
  if (typeof hit.start_ms === "number" && Number.isFinite(hit.start_ms)) return hit.start_ms;
  if (typeof hit.offset_sec === "number" && Number.isFinite(hit.offset_sec)) return hit.offset_sec * 1000;
  return null;
}

/** nassy /api/search の生レスポンスをフラットな検索ヒット配列へ正規化する */
function normalizeKeywordHits(rawBody) {
  if (!rawBody || typeof rawBody !== "object") {
    return { total: 0, videos: {}, hits: [] };
  }
  const videosMap = (rawBody.videos && !Array.isArray(rawBody.videos) && typeof rawBody.videos === "object")
    ? rawBody.videos
    : {};
  const hits = [];

  const pushHit = (hit, kind) => {
    if (!hit || typeof hit !== "object") return;
    const vid = typeof hit.video_id === "string" ? hit.video_id : "";
    const meta = (vid && videosMap[vid]) || {};
    const baseUrl = safeYoutubeVideoUrl(vid, hit.url || meta.url);
    const ms = normalizeStartMs(hit);

    let url = baseUrl;
    let timestampSec = null;
    if (kind === "transcript" && typeof ms === "number" && ms > 0 && VIDEO_ID_RE.test(vid)) {
      timestampSec = Math.floor(ms / 1000);
      url = `https://www.youtube.com/watch?v=${vid}&t=${timestampSec}s`;
    }

    const entry = {
      video_id: vid || null,
      title: hit.title || meta.title || "",
      kind,
      stream_date_jst: meta.stream_date_jst || hit.stream_date_jst || null,
      excerpt: truncateExcerpt(hit.snippet || hit.text || hit.title || "", 200),
      url,
      thumbnail_url: thumbnailUrlFor(vid),
      timestamp_sec: timestampSec,
      author: kind === "chat" && hit.author ? String(hit.author) : null,
      raw: hit,
    };
    hits.push(entry);
  };

  for (const h of Array.isArray(rawBody.title) ? rawBody.title : []) pushHit(h, "title");
  for (const kind of ["transcript", "comment", "chat"]) {
    for (const h of Array.isArray(rawBody[kind]) ? rawBody[kind] : []) pushHit(h, kind);
  }
  for (const h of Array.isArray(rawBody.results) ? rawBody.results : []) pushHit(h, h.kind || "unknown");
  for (const h of Array.isArray(rawBody.hits) ? rawBody.hits : []) pushHit(h, h.kind || "unknown");

  const total = typeof rawBody.total_hits === "number"
    ? rawBody.total_hits
    : (typeof rawBody.total === "number" ? rawBody.total : hits.length);

  return { total, videos: videosMap, hits };
}

/** pi-vector / qdrant の検索結果を配信セグメント配列へ正規化する */
function normalizeSemanticHits(vectorResults, { minScore = DEFAULT_MIN_SEMANTIC_SCORE, allowedVideoIds = null } = {}) {
  if (!Array.isArray(vectorResults)) return [];
  const out = [];
  for (const r of vectorResults) {
    if (!r || typeof r !== "object") continue;
    const score = typeof r.score === "number" && Number.isFinite(r.score) ? r.score : 0;
    if (score < minScore) continue;
    const p = r.payload && typeof r.payload === "object" ? r.payload : {};
    const vid = typeof p.video_id === "string" ? p.video_id : "";
    if (!VIDEO_ID_RE.test(vid)) continue;
    if (allowedVideoIds && !allowedVideoIds.has(vid)) continue;

    const startMs = typeof p.start_ms === "number" && Number.isFinite(p.start_ms) ? p.start_ms : 0;
    const timestampSec = startMs > 0 ? Math.floor(startMs / 1000) : null;
    const baseUrl = safeYoutubeVideoUrl(vid, p.url);
    const url = timestampSec !== null
      ? `https://www.youtube.com/watch?v=${vid}&t=${timestampSec}s`
      : baseUrl;
    const topic = typeof p.topic === "string" ? p.topic.trim() : "";
    const summary = typeof p.summary === "string" ? p.summary.trim() : "";
    const snippet = topic && summary ? `${topic}: ${summary}` : (topic || summary || p.title || "");

    out.push({
      video_id: vid,
      title: p.title || "",
      kind: "minutes",
      stream_date_jst: p.stream_date_jst || null,
      excerpt: truncateExcerpt(snippet, 200),
      snippet,
      topic: topic || null,
      start_ms: startMs,
      end_ms: typeof p.end_ms === "number" ? p.end_ms : null,
      timestamp_sec: timestampSec,
      url,
      thumbnail_url: thumbnailUrlFor(vid),
      semantic_score: Number(score.toFixed(4)),
      section: p.section || null,
    });
  }
  return out;
}

/**
 * Reciprocal Rank Fusion (RRF) で全文ヒット・意味ヒットを動画単位に統合・ランク付けする。
 * score(video_id) = Σ_{source} 1 / (rrfK + bestRank_source(video_id))
 */
function fuseRrf(keywordItems, semanticItems, { rrfK = DEFAULT_RRF_K, limit = 10, offset = 0 } = {}) {
  const k = Number(rrfK) > 0 ? Number(rrfK) : DEFAULT_RRF_K;
  const groups = new Map();

  const ensureGroup = (item) => {
    const key = item.video_id || `__noid_${groups.size}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        video_id: item.video_id || null,
        title: item.title || "",
        stream_date_jst: item.stream_date_jst || null,
        thumbnail_url: item.thumbnail_url || thumbnailUrlFor(item.video_id),
        kwRank: null,
        semRank: null,
        kwPrimary: null,
        semPrimary: null,
        rrfScore: 0,
      };
      groups.set(key, g);
    }
    if (!g.title && item.title) g.title = item.title;
    if (!g.stream_date_jst && item.stream_date_jst) g.stream_date_jst = item.stream_date_jst;
    return g;
  };

  (Array.isArray(keywordItems) ? keywordItems : []).forEach((item, idx) => {
    if (!item) return;
    const g = ensureGroup(item);
    const rank = idx + 1;
    if (g.kwRank === null) {
      g.kwRank = rank;
      g.kwPrimary = item;
      g.rrfScore += 1 / (k + rank);
    }
  });

  (Array.isArray(semanticItems) ? semanticItems : []).forEach((item, idx) => {
    if (!item) return;
    const g = ensureGroup(item);
    const rank = idx + 1;
    if (g.semRank === null) {
      g.semRank = rank;
      g.semPrimary = item;
      g.rrfScore += 1 / (k + rank);
    }
  });

  const ranked = Array.from(groups.values()).sort((a, b) => {
    if (Math.abs(b.rrfScore - a.rrfScore) > 1e-12) return b.rrfScore - a.rrfScore;
    const aMin = Math.min(a.kwRank ?? Infinity, a.semRank ?? Infinity);
    const bMin = Math.min(b.kwRank ?? Infinity, b.semRank ?? Infinity);
    return aMin - bMin;
  });

  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 10));
  const safeOffset = Math.max(0, Number(offset) || 0);
  const sliced = ranked.slice(safeOffset, safeOffset + safeLimit).map((g) => {
    const primary = g.kwPrimary || g.semPrimary;
    const sources = [];
    if (g.kwPrimary) sources.push("keyword");
    if (g.semPrimary) sources.push("semantic");

    const entry = {
      video_id: g.video_id,
      title: g.title,
      kind: primary.kind,
      stream_date_jst: g.stream_date_jst,
      excerpt: (g.kwPrimary && g.kwPrimary.excerpt) || (g.semPrimary && g.semPrimary.excerpt) || "",
      url: (g.kwPrimary && g.kwPrimary.timestamp_sec !== null ? g.kwPrimary.url : null)
        || (g.semPrimary && g.semPrimary.url)
        || primary.url,
      thumbnail_url: g.thumbnail_url,
      sources,
      rrf_score: Number(g.rrfScore.toFixed(6)),
    };
    const ts = (g.kwPrimary && g.kwPrimary.timestamp_sec !== null)
      ? g.kwPrimary.timestamp_sec
      : (g.semPrimary && g.semPrimary.timestamp_sec !== null ? g.semPrimary.timestamp_sec : null);
    if (ts !== null) entry.timestamp_sec = ts;
    if (g.semPrimary && g.semPrimary.topic) entry.topic = g.semPrimary.topic;
    if (g.kwPrimary && g.kwPrimary.author) entry.author = g.kwPrimary.author;
    return entry;
  });

  return { total: ranked.length, returned: sliced.length, hits: sliced };
}

function buildSemanticMetaVideos(semHits, existingVideos) {
  const out = { ...(existingVideos || {}) };
  for (const h of semHits) {
    if (!h.video_id || out[h.video_id]) continue;
    out[h.video_id] = {
      video_id: h.video_id,
      title: h.title || "",
      stream_date_jst: h.stream_date_jst || null,
      url: safeYoutubeVideoUrl(h.video_id),
    };
  }
  return out;
}

function createHybridSearch(options = {}) {
  const archiveClient = options.archiveClient || getArchiveClient();
  const embeddings = options.embeddings || defaultEmbeddings;
  const vectordb = options.vectordb || defaultVectordb;
  const getArchiveSnapshot = options.getArchiveSnapshot || defaultGetArchiveSnapshot;
  const vectorTimeoutMs = Number(options.vectorTimeoutMs) || DEFAULT_VECTOR_TIMEOUT_MS;
  const cacheTtlMs = Number(options.cacheTtlMs) || DEFAULT_CACHE_TTL_MS;
  const cacheMaxEntries = Number(options.cacheMaxEntries) || DEFAULT_CACHE_MAX_ENTRIES;
  const minSemanticScore = options.minSemanticScore !== undefined
    ? Number(options.minSemanticScore)
    : DEFAULT_MIN_SEMANTIC_SCORE;
  const rrfK = Number(options.rrfK) || DEFAULT_RRF_K;
  const semanticTopK = Number(options.semanticTopK) || 30;

  const cache = new Map();
  const inflight = new Map();

  function cacheGet(key) {
    const hit = cache.get(key);
    if (!hit) return null;
    if (Date.now() > hit.expires) {
      cache.delete(key);
      return null;
    }
    cache.delete(key);
    cache.set(key, hit);
    return hit.value;
  }

  function cacheSet(key, value) {
    if (cache.size >= cacheMaxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, { value, expires: Date.now() + cacheTtlMs });
  }

  function getCategoryVideoIdSet(category) {
    if (!category) return null;
    const snap = typeof getArchiveSnapshot === "function" ? getArchiveSnapshot() : null;
    if (!snap || !Array.isArray(snap.videos)) return null;
    const set = new Set();
    for (const v of snap.videos) {
      if (v && v.video_id && Array.isArray(v.categories) && v.categories.includes(category)) {
        set.add(v.video_id);
      }
    }
    return set;
  }

  async function runSemanticRaw(q) {
    const vec = await embeddings.embedQuery(q);
    if (!Array.isArray(vec) || vec.length === 0) {
      throw new Error("empty embedding vector");
    }
    const filter = { must: [{ key: "source", match: { value: "minutes" } }] };
    return vectordb.search(vec, semanticTopK, filter);
  }

  async function fetchSemanticCached(q, category) {
    if (!embeddings || !vectordb || !embeddings.isEnabled() || !vectordb.isEnabled()) {
      return { status: "disabled", hits: [] };
    }
    const allowedIds = getCategoryVideoIdSet(category);
    if (category && allowedIds === null) {
      return { status: "skipped", hits: [] };
    }
    const normKey = `${q.toLowerCase().trim()}\u0000${semanticTopK}`;
    const cached = cacheGet(normKey);
    if (cached) {
      return {
        status: "ok",
        cacheStatus: "HIT",
        hits: normalizeSemanticHits(cached, { minScore: minSemanticScore, allowedVideoIds: allowedIds }),
      };
    }

    let pending = inflight.get(normKey);
    if (!pending) {
      pending = runSemanticRaw(q).then((raw) => {
        cacheSet(normKey, Array.isArray(raw) ? raw : []);
        return Array.isArray(raw) ? raw : [];
      });
      inflight.set(normKey, pending);
      pending.finally(() => inflight.delete(normKey)).catch(() => {});
    }

    let timer = null;
    const timeoutMarker = Symbol("vector-timeout");
    try {
      const result = await Promise.race([
        pending,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(timeoutMarker), vectorTimeoutMs);
          if (timer.unref) timer.unref();
        }),
      ]);
      if (result === timeoutMarker) {
        return { status: "timeout", hits: [] };
      }
      return {
        status: "ok",
        cacheStatus: "MISS",
        hits: normalizeSemanticHits(result, { minScore: minSemanticScore, allowedVideoIds: allowedIds }),
      };
    } catch {
      return { status: "unavailable", hits: [] };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function fetchKeyword({ q, author, kind, category, limit, offset }) {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (author) params.set("author", author);
    if (kind && kind !== "all") params.set("kind", kind);
    if (category) params.set("category", category);
    params.set("limit", String(limit));
    params.set("offset", String(offset));
    return archiveClient.fetchJson(`/api/search?${params.toString()}`, {
      timeoutMs: archiveClient.searchTimeoutMs,
    });
  }

  /**
   * 統合検索エントリポイント
   * @returns {Promise<{ok:boolean, status:number, ...}>}
   */
  async function search({
    q = "",
    author = "",
    kind = "all",
    category = "",
    limit = 10,
    offset = 0,
    mode = "hybrid",
  } = {}) {
    const trimmedQ = typeof q === "string" ? q.trim() : "";
    const trimmedAuthor = typeof author === "string" ? author.trim() : "";
    const safeMode = String(mode || "hybrid").toLowerCase();
    if (!VALID_MODES.has(safeMode)) {
      return { ok: false, status: 400, error: "invalid_mode", body: { error: "無効な検索モードです (keyword / semantic / hybrid)" } };
    }
    if (!trimmedQ && !trimmedAuthor) {
      return { ok: false, status: 400, error: "invalid_arguments", body: { error: "検索キーワード (q) がありません (author でも可)" } };
    }

    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 10));
    const safeOffset = Math.max(0, Number(offset) || 0);

    // semantic 単体モード
    if (safeMode === "semantic") {
      if (!trimmedQ) {
        return { ok: false, status: 400, error: "invalid_arguments", body: { error: "意味検索にはキーワード (q) が必要です" } };
      }
      const semRes = await fetchSemanticCached(trimmedQ, category);
      if (semRes.status !== "ok") {
        return {
          ok: false,
          status: 503,
          error: "semantic_unavailable",
          semantic_status: semRes.status,
          body: { error: "意味検索が現在利用できません", semantic_status: semRes.status },
        };
      }
      const sliced = semRes.hits.slice(safeOffset, safeOffset + safeLimit);
      const hits = sliced.map((h, idx) => ({
        video_id: h.video_id,
        title: h.title,
        kind: h.kind,
        stream_date_jst: h.stream_date_jst,
        excerpt: h.excerpt,
        url: h.url,
        thumbnail_url: h.thumbnail_url,
        ...(h.timestamp_sec !== null ? { timestamp_sec: h.timestamp_sec } : {}),
        ...(h.topic ? { topic: h.topic } : {}),
        sources: ["semantic"],
        rrf_score: Number((1 / (rrfK + safeOffset + idx + 1)).toFixed(6)),
      }));
      const semanticPayload = sliced.map((h) => ({
        video_id: h.video_id,
        title: h.title,
        kind: "minutes",
        start_ms: h.start_ms,
        end_ms: h.end_ms,
        topic: h.topic,
        snippet: h.snippet,
        url: h.url,
        score: h.semantic_score,
        stream_date_jst: h.stream_date_jst,
      }));
      const videos = buildSemanticMetaVideos(sliced, {});
      return {
        ok: true,
        status: 200,
        mode: "semantic",
        effective_mode: "semantic",
        fallback: false,
        semantic_status: "ok",
        rrf_k: rrfK,
        total: semRes.hits.length,
        returned: hits.length,
        hits,
        body: {
          mode: "semantic",
          effective_mode: "semantic",
          fallback: false,
          semantic_status: "ok",
          rrf_k: rrfK,
          total_hits: semRes.hits.length,
          total: semRes.hits.length,
          returned: hits.length,
          videos,
          title: [],
          transcript: [],
          comment: [],
          chat: [],
          semantic: semanticPayload,
          hits,
        },
      };
    }

    // keyword のみ、または hybrid だが構造上キーワード検索のみへバイパスすべきケース
    const bypassSemantic = safeMode === "keyword"
      || Boolean(trimmedAuthor)
      || !trimmedQ
      || kind === "comment"
      || kind === "chat";

    if (bypassSemantic) {
      const kwRes = await fetchKeyword({ q: trimmedQ, author: trimmedAuthor, kind, category, limit: safeLimit, offset: safeOffset });
      if (!kwRes.ok) {
        return {
          ok: false,
          status: kwRes.status || 502,
          circuitOpen: Boolean(kwRes.circuitOpen),
          aborted: Boolean(kwRes.aborted),
          error: kwRes.circuitOpen ? "upstream_unavailable" : kwRes.aborted ? "upstream_timeout" : "upstream_error",
          body: kwRes.body,
        };
      }
      const norm = normalizeKeywordHits(kwRes.body);
      const fused = fuseRrf(norm.hits, [], { rrfK, limit: safeLimit, offset: 0 });
      const semStatus = safeMode === "keyword" ? "disabled" : "skipped";
      return {
        ok: true,
        status: 200,
        mode: safeMode,
        effective_mode: "keyword",
        fallback: false,
        semantic_status: semStatus,
        rrf_k: rrfK,
        total: norm.total,
        returned: fused.returned,
        hits: fused.hits,
        body: {
          ...kwRes.body,
          mode: safeMode,
          effective_mode: "keyword",
          fallback: false,
          semantic_status: semStatus,
          rrf_k: rrfK,
          semantic: [],
          hits: fused.hits,
        },
      };
    }

    // hybrid: nassy 全文検索と pi-vector 意味検索を並列実行
    const [kwRes, semRes] = await Promise.all([
      fetchKeyword({ q: trimmedQ, author: trimmedAuthor, kind, category, limit: safeLimit, offset: safeOffset }),
      fetchSemanticCached(trimmedQ, category),
    ]);

    if (!kwRes.ok && semRes.status !== "ok") {
      return {
        ok: false,
        status: kwRes.status || 502,
        circuitOpen: Boolean(kwRes.circuitOpen),
        aborted: Boolean(kwRes.aborted),
        error: kwRes.circuitOpen ? "upstream_unavailable" : kwRes.aborted ? "upstream_timeout" : "upstream_error",
        semantic_status: semRes.status,
        body: kwRes.body,
      };
    }

    if (!kwRes.ok && semRes.status === "ok") {
      const sliced = semRes.hits.slice(safeOffset, safeOffset + safeLimit);
      const fused = fuseRrf([], sliced, { rrfK, limit: safeLimit, offset: 0 });
      const videos = buildSemanticMetaVideos(sliced, {});
      const semanticPayload = sliced.map((h) => ({
        video_id: h.video_id,
        title: h.title,
        kind: "minutes",
        start_ms: h.start_ms,
        end_ms: h.end_ms,
        topic: h.topic,
        snippet: h.snippet,
        url: h.url,
        score: h.semantic_score,
        stream_date_jst: h.stream_date_jst,
      }));
      return {
        ok: true,
        status: 200,
        mode: "hybrid",
        effective_mode: "semantic",
        fallback: true,
        semantic_status: "ok",
        rrf_k: rrfK,
        total: semRes.hits.length,
        returned: fused.returned,
        hits: fused.hits,
        body: {
          mode: "hybrid",
          effective_mode: "semantic",
          fallback: true,
          semantic_status: "ok",
          rrf_k: rrfK,
          total_hits: semRes.hits.length,
          total: semRes.hits.length,
          returned: fused.returned,
          videos,
          title: [],
          transcript: [],
          comment: [],
          chat: [],
          semantic: semanticPayload,
          hits: fused.hits,
        },
      };
    }

    const kwNorm = normalizeKeywordHits(kwRes.body);
    if (semRes.status !== "ok") {
      const fused = fuseRrf(kwNorm.hits, [], { rrfK, limit: safeLimit, offset: 0 });
      return {
        ok: true,
        status: 200,
        mode: "hybrid",
        effective_mode: "keyword",
        fallback: true,
        semantic_status: semRes.status,
        rrf_k: rrfK,
        total: kwNorm.total,
        returned: fused.returned,
        hits: fused.hits,
        body: {
          ...kwRes.body,
          mode: "hybrid",
          effective_mode: "keyword",
          fallback: true,
          semantic_status: semRes.status,
          rrf_k: rrfK,
          semantic: [],
          hits: fused.hits,
        },
      };
    }

    // 両方成功: RRF で統合（2 ページ目以降はページ範囲分の semantic ヒットを切り出して補足）
    const semWindow = semRes.hits.slice(safeOffset, safeOffset + safeLimit * 2);
    const fused = fuseRrf(kwNorm.hits, semWindow, { rrfK, limit: safeLimit, offset: 0 });
    const semanticPayload = semRes.hits.slice(safeOffset, safeOffset + safeLimit).map((h) => ({
      video_id: h.video_id,
      title: h.title,
      kind: "minutes",
      start_ms: h.start_ms,
      end_ms: h.end_ms,
      topic: h.topic,
      snippet: h.snippet,
      url: h.url,
      score: h.semantic_score,
      stream_date_jst: h.stream_date_jst,
    }));
    const mergedVideos = buildSemanticMetaVideos(semRes.hits.slice(safeOffset, safeOffset + safeLimit), kwNorm.videos);
    const totalEstimate = Math.max(kwNorm.total, fused.total);

    return {
      ok: true,
      status: 200,
      mode: "hybrid",
      effective_mode: "hybrid",
      fallback: false,
      semantic_status: "ok",
      rrf_k: rrfK,
      total: totalEstimate,
      returned: fused.returned,
      hits: fused.hits,
      body: {
        ...kwRes.body,
        mode: "hybrid",
        effective_mode: "hybrid",
        fallback: false,
        semantic_status: "ok",
        rrf_k: rrfK,
        videos: mergedVideos,
        semantic: semanticPayload,
        hits: fused.hits,
      },
    };
  }

  return {
    search,
    fetchSemanticCached,
    rrfK,
    vectorTimeoutMs,
  };
}

let defaultInstance = null;
function getHybridSearch() {
  if (!defaultInstance) defaultInstance = createHybridSearch();
  return defaultInstance;
}

module.exports = {
  createHybridSearch,
  getHybridSearch,
  fuseRrf,
  normalizeKeywordHits,
  normalizeSemanticHits,
  truncateExcerpt,
  VALID_MODES,
  DEFAULT_RRF_K,
};
