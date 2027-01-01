"use strict";

/**
 * YouTube アーカイブ上流 API（nassy: api.py 8766）向け共有クライアント
 *
 * - 単一プロセスの上流を守るため、LRU キャッシュ（stale フォールバック付き）・
 *   同時実行合流（inflight #182）・サーキットブレーカー（#178）を集約する。
 * - 全文検索（search）では次を実施してコールド応答を高速化する（#375）:
 *   1) kind=all（非 author）は上流で 4 種別が直列実行されて 14〜17s 掛かるため、
 *      title / comment / transcript / chat を並列取得して統合する（~8〜9.7s・partial フォールバック対応）。
 *   2) offset=0 かつ limit<=100 は正規化上限 limit=100 で種別ごとにキャッシュし、要求 limit へ切り出す。
 *      keyword / hybrid / UI / MCP / 各 kind フィルタで同一キャッシュを共有する。
 *   3) 検索キャッシュは 6 時間 TTL ＋ archive-snapshot コンテンツ指紋・更新トリガ連動の無効化で
 *      ディスク（data/archive-search-cache.json）へ永続化し、再起動や 5 分経過後のコールド化を防ぐ。
 *   4) 本番稼働時は代表頻出語・最新年流行語・直近よく検索された語を 1 種別ずつ低負荷で事前ウォームする。
 */

const ctx = require("./context");
const { writeJsonAtomic, readJsonSyncSafe } = require("./atomic-write");

const DEFAULT_BASE_URL = "http://192.168.1.70:8766";
const DEFAULT_JSON_TIMEOUT_MS = 12000;
const DEFAULT_SEARCH_TIMEOUT_MS = 25000;
const DEFAULT_SEARCH_SOFT_DEADLINE_MS = 7500;
const DEFAULT_SEARCH_EMPTY_GRACE_MS = 8800;
const DEFAULT_THUMB_TIMEOUT_MS = 15000;
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_CACHE_MAX_ENTRIES = 300;
const DEFAULT_HEALTH_TTL_MS = 15000;

const SEARCH_KINDS = Object.freeze(["title", "comment", "transcript", "chat"]);
const VALID_SEARCH_KINDS = new Set(["all", ...SEARCH_KINDS]);
const CANONICAL_SEARCH_LIMIT = 100;
const DEFAULT_SEARCH_LIMIT = 50;
const DEFAULT_SEARCH_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6h（更新イベントで即時無効化＋安全網 TTL）
const DEFAULT_SEARCH_CACHE_MAX_ENTRIES = 400; // 種別単位の LRU 上限（~100 クエリ分）
const DEFAULT_SEARCH_CACHE_MAX_BYTES = 12 * 1024 * 1024; // 永続化サイズ上限 12MB
const DEFAULT_PERSIST_DEBOUNCE_MS = 5000;
const DEFAULT_TRACKED_QUERIES_MAX = 100;
const DEFAULT_WARM_START_DELAY_MS = 45 * 1000;
const DEFAULT_WARM_STEP_DELAY_MS = 2000;
const DEFAULT_WARM_INTERVAL_MS = 5 * 60 * 60 * 1000;
const DEFAULT_WARM_REWARM_DEBOUNCE_MS = 30 * 1000;
const DEFAULT_WARM_QUERIES = Object.freeze([
  "おやすみ",
  "ありがとう",
  "歌枠",
  "おはよう",
  "かわいい",
  "配信",
  "ASMR",
  "ホラー",
  "雑談",
  "誕生日",
  "こんまい",
  "おつゆゆ",
]);

function isLoopbackBaseUrl(url) {
  try {
    const u = new URL(url);
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1" || u.hostname === "[::1]";
  } catch {
    return false;
  }
}

function clampSearchLimit(rawLimit) {
  if (rawLimit === undefined || rawLimit === null || rawLimit === "") return DEFAULT_SEARCH_LIMIT;
  const n = parseInt(rawLimit, 10);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_SEARCH_LIMIT;
  return Math.max(1, Math.min(CANONICAL_SEARCH_LIMIT, n));
}

function clampSearchOffset(rawOffset) {
  if (rawOffset === undefined || rawOffset === null || rawOffset === "") return 0;
  const n = parseInt(rawOffset, 10);
  if (!Number.isFinite(n) || n < 0) return 0;
  return n;
}

/** 単一種別レスポンスを要求 limit へ切り出し、参照される videos のみを残す */
function sliceKindBody(body, kind, requestedLimit) {
  if (!body || typeof body !== "object") return body;
  const list = body[kind];
  if (!Array.isArray(list) || list.length <= requestedLimit) return body;
  const sliced = list.slice(0, requestedLimit);
  const out = { ...body, [kind]: sliced };
  if (body.videos && typeof body.videos === "object" && !Array.isArray(body.videos)) {
    const kept = {};
    for (const item of sliced) {
      const vid = item && item.video_id;
      if (vid && body.videos[vid] && !kept[vid]) kept[vid] = body.videos[vid];
    }
    out.videos = kept;
  }
  return out;
}

/** 4 種別（title / comment / transcript / chat）の個別レスポンスを kind=all 形式へ統合する */
function mergeKindBodies(q, kindResults, requestedLimit) {
  const merged = {
    query: q,
    title: [],
    comment: [],
    transcript: [],
    chat: [],
    videos: {},
  };
  let truncated = false;
  let hasTruncatedField = false;
  let hasStandardKindArray = false;
  let fallbackBody = null;

  const pendingKinds = [];

  for (const kind of SEARCH_KINDS) {
    const res = kindResults[kind];
    if (!res || !res.ok || !res.body || typeof res.body !== "object") {
      truncated = true;
      hasTruncatedField = true;
      pendingKinds.push(kind);
      continue;
    }
    const b = res.body;
    if (!fallbackBody) fallbackBody = b;
    if (typeof b.query === "string" && b.query) merged.query = b.query;
    if (typeof b.truncated === "boolean") {
      hasTruncatedField = true;
      if (b.truncated) truncated = true;
    }
    if (Array.isArray(b[kind])) {
      hasStandardKindArray = true;
      const sliced = requestedLimit > 0 ? b[kind].slice(0, requestedLimit) : b[kind];
      merged[kind] = sliced;
      const vids = b.videos && typeof b.videos === "object" && !Array.isArray(b.videos) ? b.videos : null;
      if (vids) {
        for (const item of sliced) {
          const vid = item && item.video_id;
          if (vid && vids[vid] && !merged.videos[vid]) {
            merged.videos[vid] = vids[vid];
          }
        }
      }
    }
  }

  // テスト用モック等（title/comment/transcript/chat 配列を持たない応答）との後方互換
  if (!hasStandardKindArray && fallbackBody) {
    if (pendingKinds.length > 0) {
      return { ...fallbackBody, partial: true, pending_kinds: pendingKinds };
    }
    return fallbackBody;
  }
  if (hasTruncatedField) merged.truncated = truncated;
  if (pendingKinds.length > 0) {
    merged.partial = true;
    merged.pending_kinds = pendingKinds;
  }
  return merged;
}

function createArchiveClient(options = {}) {
  const baseUrl = String(options.baseUrl || process.env.ARCHIVE_API_BASE || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const jsonTimeoutMs = Number(options.jsonTimeoutMs) || DEFAULT_JSON_TIMEOUT_MS;
  const searchTimeoutMs = Number(options.searchTimeoutMs) || Number(process.env.ARCHIVE_SEARCH_TIMEOUT_MS) || DEFAULT_SEARCH_TIMEOUT_MS;
  const searchSoftDeadlineMs = options.searchSoftDeadlineMs !== undefined
    ? Math.max(0, Number(options.searchSoftDeadlineMs))
    : (Number(process.env.ARCHIVE_SEARCH_SOFT_DEADLINE_MS) || DEFAULT_SEARCH_SOFT_DEADLINE_MS);
  const searchEmptyGraceMs = options.searchEmptyGraceMs !== undefined
    ? Math.max(searchSoftDeadlineMs, Number(options.searchEmptyGraceMs))
    : Math.max(searchSoftDeadlineMs, Number(process.env.ARCHIVE_SEARCH_EMPTY_GRACE_MS) || DEFAULT_SEARCH_EMPTY_GRACE_MS);
  const thumbTimeoutMs = Number(options.thumbTimeoutMs) || DEFAULT_THUMB_TIMEOUT_MS;
  const cacheTtlMs = Number(options.cacheTtlMs) || DEFAULT_CACHE_TTL_MS;
  const cacheMaxEntries = Number(options.cacheMaxEntries) || DEFAULT_CACHE_MAX_ENTRIES;
  const healthTtlMs = Number(options.healthTtlMs) || DEFAULT_HEALTH_TTL_MS;

  const searchCacheTtlMs = Number(options.searchCacheTtlMs)
    || Number(process.env.ARCHIVE_SEARCH_CACHE_TTL_MS)
    || DEFAULT_SEARCH_CACHE_TTL_MS;
  const searchCacheMaxEntries = Math.max(4, Number(options.searchCacheMaxEntries) || DEFAULT_SEARCH_CACHE_MAX_ENTRIES);
  const searchCacheMaxBytes = Math.max(64 * 1024, Number(options.searchCacheMaxBytes) || DEFAULT_SEARCH_CACHE_MAX_BYTES);
  const cacheFilePath = options.cacheFilePath !== undefined ? options.cacheFilePath : null;
  const persistDebounceMs = options.persistDebounceMs !== undefined
    ? Math.max(0, Number(options.persistDebounceMs))
    : DEFAULT_PERSIST_DEBOUNCE_MS;
  const parallelAllKinds = options.parallelAllKinds !== false;

  const cache = new Map();
  const inflight = new Map();
  const searchCache = new Map();
  const searchInflight = new Map();
  const allSearchInflight = new Map();
  const queryStats = new Map(); // normalized q -> { count, lastAt }
  const upstreamState = { healthy: null, checkedAt: 0, lastError: null };
  let healthCheck = null;

  let baseContentVersion = "initial";
  let manualRevision = 0;
  let searchCacheBytes = 0;
  let persistTimer = null;
  let persistInFlight = null;
  let persistDirty = false;

  // ウォーマー状態
  let warmerConfig = null;
  let warmerStartTimer = null;
  let warmerIntervalTimer = null;
  let warmerRewarmTimer = null;
  let warmerRunning = false;
  let warmerRerunRequested = false;
  let warmerStopped = false;

  function effectiveContentVersion() {
    return manualRevision > 0 ? `${baseContentVersion}#${manualRevision}` : baseContentVersion;
  }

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

  /** 期限切れでも古い値を返す（上流ダウン時のフォールバック用） */
  function cacheGetStale(key) {
    const hit = cache.get(key);
    if (!hit) return null;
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

  // --- 専用検索キャッシュ（永続化・コンテンツバージョン連動・TTL・LRU） ---

  function estimateBytes(value) {
    try {
      return Buffer.byteLength(JSON.stringify(value), "utf8");
    } catch {
      return 1024;
    }
  }

  function searchCacheDelete(key) {
    const prev = searchCache.get(key);
    if (!prev) return;
    searchCacheBytes = Math.max(0, searchCacheBytes - (prev.approxBytes || 0));
    searchCache.delete(key);
  }

  function searchCacheEvictIfNeeded() {
    while (searchCache.size > searchCacheMaxEntries || (searchCache.size > 1 && searchCacheBytes > searchCacheMaxBytes)) {
      const oldest = searchCache.keys().next().value;
      if (oldest === undefined) break;
      searchCacheDelete(oldest);
    }
  }

  function searchCacheSet(key, value, { persist = true, version = effectiveContentVersion(), expires = Date.now() + searchCacheTtlMs } = {}) {
    searchCacheDelete(key);
    const approxBytes = estimateBytes(value);
    if (approxBytes > searchCacheMaxBytes) return;
    searchCache.set(key, {
      value,
      expires,
      version,
      savedAt: Date.now(),
      approxBytes,
    });
    searchCacheBytes += approxBytes;
    searchCacheEvictIfNeeded();
    if (persist) schedulePersistSearchCache();
  }

  /** TTL 内かつ現在のコンテンツバージョンに一致するエントリのみ新鮮な HIT として返す */
  function searchCacheGetFresh(key) {
    const hit = searchCache.get(key);
    if (!hit) return null;
    if (Date.now() > hit.expires || hit.version !== effectiveContentVersion()) {
      return null;
    }
    searchCache.delete(key);
    searchCache.set(key, hit);
    return hit.value;
  }

  /**
   * ウォーマー向け判定: 未格納・旧版・期限切れ、または残り TTL が refreshAheadMs 以下なら再取得対象。
   * 周期 5h / TTL 6h の組み合わせで 5h 回がスキップされて 4h のコールド空白が生じるのを防ぐ（#380 NB2）。
   */
  function searchCacheNeedsWarm(key, refreshAheadMs) {
    const hit = searchCache.get(key);
    if (!hit) return true;
    if (hit.version !== effectiveContentVersion()) return true;
    const remaining = hit.expires - Date.now();
    return remaining <= Math.max(0, Number(refreshAheadMs) || 0);
  }

  /** 期限切れ・旧バージョンでも上流ダウン時の STALE フォールバックとして返す */
  function searchCacheGetStale(key) {
    const hit = searchCache.get(key);
    if (!hit) return null;
    searchCache.delete(key);
    searchCache.set(key, hit);
    return hit.value;
  }

  function recordQueryStat(q) {
    const norm = String(q || "").trim();
    if (!norm || norm.length > 40) return;
    const prev = queryStats.get(norm);
    const next = { count: (prev ? prev.count : 0) + 1, lastAt: Date.now() };
    queryStats.delete(norm);
    queryStats.set(norm, next);
    while (queryStats.size > DEFAULT_TRACKED_QUERIES_MAX) {
      const oldest = queryStats.keys().next().value;
      if (oldest === undefined) break;
      queryStats.delete(oldest);
    }
  }

  function buildPersistPayload() {
    const now = Date.now();
    const curVer = effectiveContentVersion();
    const entries = [];
    for (const [key, entry] of searchCache.entries()) {
      if (!entry || entry.version !== curVer || now > entry.expires) continue;
      entries.push([key, {
        value: entry.value,
        expires: entry.expires,
        version: entry.version,
        savedAt: entry.savedAt,
      }]);
    }
    const queries = Array.from(queryStats.entries());
    return {
      schemaVersion: 1,
      baseContentVersion,
      manualRevision,
      savedAt: now,
      entries,
      queries,
    };
  }

  /**
   * ディスク書き出しを直列化する（#380 r2 NB3）。
   * 書き出し中に invalidateSearchCache() 等が走った場合、並走させて古い大きなペイロードが
   * 後勝ち上書きするのを防ぐため、進行中の書き出し完了後に最新状態で 1 回だけ追従書き出しする。
   */
  async function flushSearchCache() {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    if (!cacheFilePath) return false;
    persistDirty = true;
    if (persistInFlight) return persistInFlight;

    persistInFlight = (async () => {
      let okAll = true;
      try {
        while (persistDirty) {
          persistDirty = false;
          try {
            await writeJsonAtomic(cacheFilePath, buildPersistPayload(), { gzip: false });
          } catch (err) {
            okAll = false;
            console.warn("[archive-client] search cache persist failed:", err && err.message ? err.message : err);
          }
        }
        return okAll;
      } finally {
        persistInFlight = null;
      }
    })();
    return persistInFlight;
  }

  function schedulePersistSearchCache() {
    if (!cacheFilePath) return;
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      flushSearchCache().catch(() => {});
    }, persistDebounceMs);
    if (typeof persistTimer.unref === "function") persistTimer.unref();
  }

  function loadPersistedSearchCache() {
    if (!cacheFilePath) return;
    const disk = readJsonSyncSafe(cacheFilePath);
    if (!disk || disk.schemaVersion !== 1 || !Array.isArray(disk.entries)) return;
    if (typeof disk.baseContentVersion === "string" && disk.baseContentVersion) {
      baseContentVersion = disk.baseContentVersion;
    }
    if (Number.isInteger(disk.manualRevision) && disk.manualRevision >= 0) {
      manualRevision = disk.manualRevision;
    }
    const now = Date.now();
    const curVer = effectiveContentVersion();
    for (const pair of disk.entries) {
      if (!Array.isArray(pair) || pair.length !== 2) continue;
      const [key, item] = pair;
      if (typeof key !== "string" || !item || typeof item !== "object") continue;
      if (item.version !== curVer) continue;
      if (typeof item.expires !== "number" || now > item.expires) continue;
      if (!item.value || typeof item.value !== "object" || item.value.status !== 200) continue;
      searchCacheSet(key, item.value, { persist: false, version: item.version, expires: item.expires });
    }
    if (Array.isArray(disk.queries)) {
      for (const pair of disk.queries) {
        if (!Array.isArray(pair) || pair.length !== 2) continue;
        const [q, stat] = pair;
        if (typeof q === "string" && q && stat && typeof stat.count === "number") {
          queryStats.set(q, { count: stat.count, lastAt: Number(stat.lastAt) || now });
        }
      }
    }
  }

  /**
   * archive-snapshot のコンテンツ指紋と同期する。
   * 起動直後に永続キャッシュと同じ指紋が来た場合は維持し、動画数・字幕数・最新配信が変化したときだけ
   * 既存エントリを新鮮 HIT 対象から外して再ウォームをスケジュールする。
   */
  function syncContentVersion(fingerprint) {
    const fp = typeof fingerprint === "string" ? fingerprint.trim() : "";
    if (!fp) return false;
    if (baseContentVersion === fp) return false;
    const wasInitial = baseContentVersion === "initial" && searchCache.size === 0;
    baseContentVersion = fp;
    if (!wasInitial) {
      schedulePersistSearchCache();
      scheduleRewarm();
    }
    return true;
  }

  /** 管理画面の編集や内部 refresh 通知時に即時無効化し、再起動時の旧版復活を防ぐため即時永続化する（#380 NB6） */
  function invalidateSearchCache(reason = "manual") {
    manualRevision += 1;
    flushSearchCache().catch(() => {});
    scheduleRewarm();
    return { reason, contentVersion: effectiveContentVersion() };
  }

  function getSearchCacheStats() {
    const now = Date.now();
    const curVer = effectiveContentVersion();
    let freshEntries = 0;
    for (const entry of searchCache.values()) {
      if (entry && entry.version === curVer && now <= entry.expires) freshEntries += 1;
    }
    return {
      entries: searchCache.size,
      freshEntries,
      approxBytes: searchCacheBytes,
      contentVersion: curVer,
      ttlMs: searchCacheTtlMs,
      trackedQueries: queryStats.size,
    };
  }

  /** 上流が「直近にダウンと判定された」状態か（cooldown 中なら true） */
  function isUpstreamDown() {
    return upstreamState.healthy === false && Date.now() - upstreamState.checkedAt < healthTtlMs;
  }

  function markUpstream(healthy, err) {
    upstreamState.healthy = healthy;
    upstreamState.checkedAt = Date.now();
    if (!healthy) upstreamState.lastError = String((err && err.message) || err);
  }

  function getHealthState() {
    return { ...upstreamState };
  }

  async function fetchUpstream(pathWithQuery, timeoutMs = jsonTimeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(baseUrl + pathWithQuery, { signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  /** 上流の /api/health を短タイムアウトで確認し状態を更新する（同時に走るのは 1 本だけ） */
  function refreshHealth() {
    if (!healthCheck) {
      healthCheck = (async () => {
        try {
          const res = await fetchUpstream("/api/health", 3000);
          markUpstream(res.ok, res.ok ? null : new Error(`HTTP ${res.status}`));
        } catch (err) {
          markUpstream(false, err);
        }
      })().finally(() => { healthCheck = null; });
    }
    return healthCheck;
  }

  /**
   * 上流への問い合わせが失敗したときの記録。
   * - 接続できない（ECONNREFUSED 等）: ダウンとみなし、cooldown（healthTtlMs）に入る
   * - タイムアウト: 重い検索 1 件で全体をダウン扱いにしない。/api/health で生死を確かめ、
   *   応答がなければそこでダウンになる（#178）
   */
  function noteUpstreamFailure(err) {
    if (err && err.name === "AbortError") {
      refreshHealth().catch(() => {});
      return;
    }
    markUpstream(false, err);
  }

  /** 上流から JSON を取る。結果は { status, ok, body } / { error } / { parseError } */
  async function fetchJsonOnce(pathWithQuery, timeoutMs) {
    let upstream;
    try {
      upstream = await fetchUpstream(pathWithQuery, timeoutMs);
    } catch (err) {
      noteUpstreamFailure(err);
      return { error: err };
    }
    markUpstream(true, null);
    try {
      return { status: upstream.status, ok: upstream.ok, body: await upstream.json() };
    } catch {
      return { parseError: true };
    }
  }

  /** 上流 JSON をキャッシュ・同時実行合流・stale フォールバック付きで取得する */
  async function fetchJson(pathWithQuery, { timeoutMs = jsonTimeoutMs, useCache = true } = {}) {
    if (useCache) {
      const cached = cacheGet(pathWithQuery);
      if (cached) {
        return {
          ok: cached.status >= 200 && cached.status < 300,
          status: cached.status,
          body: cached.body,
          cacheStatus: "HIT",
        };
      }
    }

    if (useCache && isUpstreamDown()) {
      const stale = cacheGetStale(pathWithQuery);
      if (stale) {
        return {
          ok: stale.status >= 200 && stale.status < 300,
          status: stale.status,
          body: stale.body,
          cacheStatus: "STALE",
        };
      }
      return {
        ok: false,
        status: 503,
        circuitOpen: true,
        cacheStatus: null,
        body: { error: "アーカイブAPIが現在利用できません（前回の接続失敗から復旧待ち）" },
      };
    }

    let pending = useCache ? inflight.get(pathWithQuery) : null;
    const shared = Boolean(pending);
    if (!pending) {
      pending = fetchJsonOnce(pathWithQuery, timeoutMs);
      if (useCache) {
        inflight.set(pathWithQuery, pending);
        pending.finally(() => inflight.delete(pathWithQuery)).catch(() => {});
      }
    }
    const result = await pending;

    if (result.error) {
      const err = result.error;
      const aborted = Boolean(err && err.name === "AbortError");
      const stale = useCache ? cacheGetStale(pathWithQuery) : null;
      if (stale) {
        return {
          ok: stale.status >= 200 && stale.status < 300,
          status: stale.status,
          body: stale.body,
          cacheStatus: "STALE",
        };
      }
      return {
        ok: false,
        status: aborted ? 504 : 502,
        error: err,
        aborted,
        cacheStatus: null,
        body: {
          error: aborted ? "アーカイブAPIがタイムアウトしました" : "アーカイブAPIに接続できません",
          detail: String((err && err.message) || err),
        },
      };
    }

    if (result.parseError) {
      return {
        ok: false,
        status: 502,
        parseError: true,
        cacheStatus: null,
        body: { error: "アーカイブAPIの応答を解釈できません" },
      };
    }

    if (useCache && result.ok && !shared) {
      cacheSet(pathWithQuery, { status: result.status, body: result.body });
    }
    return {
      ok: result.ok,
      status: result.status,
      body: result.body,
      cacheStatus: shared ? "SHARED" : "MISS",
    };
  }

  // --- 正規化・並列種別取得・キャッシュ共有付きのアーカイブ検索 ---

  function buildSearchCacheKey({ q, kind, category, limit, offset }) {
    return `${kind}\u0000${q}\u0000${category}\u0000${limit}\u0000${offset}`;
  }

  function buildUpstreamSearchPath({ q, author, kind, category, limit, offset }) {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (author) params.set("author", author);
    if (kind) params.set("kind", kind);
    if (category) params.set("category", category);
    if (limit !== undefined && limit !== null) params.set("limit", String(limit));
    if (offset !== undefined && offset !== null && offset > 0) params.set("offset", String(offset));
    return `/api/search?${params.toString()}`;
  }

  /** 単一種別（title / comment / transcript / chat / all）の正規化キャッシュ付き取得 */
  async function fetchSearchKind({ q, kind, category, requestedLimit, offset, timeoutMs, useCache }) {
    // offset=0 は上限 100 で 1 回取得してキャッシュし、limit=10/24/50/100 すべてで共有する
    const fetchLimit = offset === 0 ? CANONICAL_SEARCH_LIMIT : requestedLimit;
    const key = buildSearchCacheKey({ q, kind, category, limit: fetchLimit, offset });

    if (useCache) {
      const cached = searchCacheGetFresh(key);
      if (cached) {
        return {
          ok: cached.status >= 200 && cached.status < 300,
          status: cached.status,
          body: sliceKindBody(cached.body, kind, requestedLimit),
          cacheStatus: "HIT",
        };
      }
    }

    if (useCache && isUpstreamDown()) {
      const stale = searchCacheGetStale(key);
      if (stale) {
        return {
          ok: stale.status >= 200 && stale.status < 300,
          status: stale.status,
          body: sliceKindBody(stale.body, kind, requestedLimit),
          cacheStatus: "STALE",
        };
      }
      return {
        ok: false,
        status: 503,
        circuitOpen: true,
        cacheStatus: null,
        body: { error: "アーカイブAPIが現在利用できません（前回の接続失敗から復旧待ち）" },
      };
    }

    const upstreamPath = buildUpstreamSearchPath({ q, kind, category, limit: fetchLimit, offset });
    let pending = useCache ? searchInflight.get(key) : null;
    const shared = Boolean(pending);
    if (!pending) {
      const versionAtStart = effectiveContentVersion();
      pending = fetchJsonOnce(upstreamPath, timeoutMs).then((res) => ({ res, versionAtStart }));
      if (useCache) {
        searchInflight.set(key, pending);
        pending.finally(() => searchInflight.delete(key)).catch(() => {});
      }
    }
    const { res: result, versionAtStart } = await pending;

    if (result.error) {
      const err = result.error;
      const aborted = Boolean(err && err.name === "AbortError");
      const stale = useCache ? searchCacheGetStale(key) : null;
      if (stale) {
        return {
          ok: stale.status >= 200 && stale.status < 300,
          status: stale.status,
          body: sliceKindBody(stale.body, kind, requestedLimit),
          cacheStatus: "STALE",
        };
      }
      return {
        ok: false,
        status: aborted ? 504 : 502,
        error: err,
        aborted,
        cacheStatus: null,
        body: {
          error: aborted ? "アーカイブAPIがタイムアウトしました" : "アーカイブAPIに接続できません",
          detail: String((err && err.message) || err),
        },
      };
    }

    if (result.parseError) {
      return {
        ok: false,
        status: 502,
        parseError: true,
        cacheStatus: null,
        body: { error: "アーカイブAPIの応答を解釈できません" },
      };
    }

    if (useCache && result.ok && !shared && versionAtStart === effectiveContentVersion()) {
      searchCacheSet(key, { status: result.status, body: result.body }, { version: versionAtStart });
    }
    return {
      ok: result.ok,
      status: result.status,
      body: result.ok ? sliceKindBody(result.body, kind, requestedLimit) : result.body,
      cacheStatus: shared ? "SHARED" : "MISS",
    };
  }

  /**
   * 統合アーカイブ検索（routes/archive.js / services/hybrid-search.js 共用）
   */
  async function search({
    q = "",
    author = "",
    kind = "all",
    category = "",
    limit,
    offset = 0,
    timeoutMs = searchTimeoutMs,
    useCache = true,
    recordStats = true,
  } = {}) {
    const trimmedQ = typeof q === "string" ? q.trim() : "";
    const trimmedAuthor = typeof author === "string" ? author.trim() : "";
    const trimmedCat = typeof category === "string" ? category.trim() : "";
    const rawKind = typeof kind === "string" && kind.trim() ? kind.trim().toLowerCase() : "all";
    const safeKind = VALID_SEARCH_KINDS.has(rawKind) ? rawKind : rawKind;
    const requestedLimit = clampSearchLimit(limit);
    const safeOffset = clampSearchOffset(offset);

    // author 検索・未知の kind はそのまま単一上流リクエストで中継する
    if (trimmedAuthor || !trimmedQ || !VALID_SEARCH_KINDS.has(safeKind)) {
      const upstreamPath = buildUpstreamSearchPath({
        q: trimmedQ,
        author: trimmedAuthor,
        kind: rawKind !== "all" || trimmedAuthor ? rawKind : undefined,
        category: trimmedCat,
        limit: limit !== undefined && limit !== null && limit !== "" ? requestedLimit : undefined,
        offset: safeOffset > 0 ? safeOffset : undefined,
      });
      return fetchJson(upstreamPath, { timeoutMs, useCache });
    }

    if (recordStats && !trimmedCat && safeOffset === 0) {
      recordQueryStat(trimmedQ);
    }

    // 単一種別指定（title / comment / transcript / chat）または並列分割無効時
    if (safeKind !== "all" || !parallelAllKinds) {
      return fetchSearchKind({
        q: trimmedQ,
        kind: safeKind,
        category: trimmedCat,
        requestedLimit,
        offset: safeOffset,
        timeoutMs,
        useCache,
      });
    }

    // kind=all: まず全 4 種別がキャッシュにあるか確認（あれば即 HIT）
    const fetchLimit = safeOffset === 0 ? CANONICAL_SEARCH_LIMIT : requestedLimit;
    if (useCache) {
      const allCached = {};
      let allHit = true;
      for (const k of SEARCH_KINDS) {
        const key = buildSearchCacheKey({ q: trimmedQ, kind: k, category: trimmedCat, limit: fetchLimit, offset: safeOffset });
        const hit = searchCacheGetFresh(key);
        if (!hit) { allHit = false; break; }
        allCached[k] = { ok: true, status: hit.status, body: hit.body, cacheStatus: "HIT" };
      }
      if (allHit) {
        return {
          ok: true,
          status: 200,
          body: mergeKindBodies(trimmedQ, allCached, requestedLimit),
          cacheStatus: "HIT",
        };
      }
    }

    // kind=all の同時実行合流（同一クエリの同時到達で 4 本にまとめる）
    // ソフトデッドライン（既定 7.5s / ヒット 0 件時は 8.8s まで猶予）を超えた種別があっても、
    // 上流リクエスト自体は中断せず裏で完了させてキャッシュへ格納しつつ、
    // すでに揃った種別を 200 PARTIAL + truncated:true で即返却して 10 秒超えを防ぐ（#375）。
    const allKey = buildSearchCacheKey({ q: trimmedQ, kind: "all", category: trimmedCat, limit: fetchLimit, offset: safeOffset });
    const useSoftDeadline = searchSoftDeadlineMs > 0 && searchSoftDeadlineMs < timeoutMs;

    function countHitsInResults(map) {
      let n = 0;
      for (const k of SEARCH_KINDS) {
        const r = map[k];
        if (r && r.ok && r.body && Array.isArray(r.body[k])) n += r.body[k].length;
      }
      return n;
    }

    let pendingAll = useCache ? allSearchInflight.get(allKey) : null;
    const sharedAll = Boolean(pendingAll);
    if (!pendingAll) {
      const state = { results: {}, doneCount: 0, waiters: [] };
      const notify = () => {
        for (const fn of state.waiters.splice(0)) fn();
      };
      const allDone = Promise.all(
        SEARCH_KINDS.map((k) =>
          fetchSearchKind({
            q: trimmedQ,
            kind: k,
            category: trimmedCat,
            requestedLimit: fetchLimit,
            offset: safeOffset,
            timeoutMs,
            useCache,
          }).then((res) => {
            state.results[k] = res;
            state.doneCount += 1;
            notify();
            return [k, res];
          })
        )
      ).then(() => state.results);
      pendingAll = { state, allDone };
      if (useCache) {
        allSearchInflight.set(allKey, pendingAll);
        allDone.finally(() => allSearchInflight.delete(allKey)).catch(() => {});
      }
    }

    let kindResults;
    if (!useSoftDeadline) {
      kindResults = await pendingAll.allDone;
    } else {
      kindResults = await new Promise((resolve) => {
        const { state, allDone } = pendingAll;
        let finished = false;
        let softTimer = null;
        let graceTimer = null;
        let pastSoft = false;
        let pastGrace = false;

        const finish = (snapshot) => {
          if (finished) return;
          finished = true;
          if (softTimer) clearTimeout(softTimer);
          if (graceTimer) clearTimeout(graceTimer);
          resolve(snapshot);
        };

        const checkProgress = () => {
          if (finished) return;
          if (state.doneCount >= SEARCH_KINDS.length) {
            return finish({ ...state.results });
          }
          const okSoFar = Object.values(state.results).some((r) => r && r.ok);
          if (pastGrace && okSoFar) {
            // 猶予超過後に最初の成功が到着したら残りの遅い種別を待たず即返却する（#380 NB4）
            return finish({ ...state.results });
          }
          if (pastSoft && okSoFar && countHitsInResults(state.results) > 0) {
            return finish({ ...state.results });
          }
          state.waiters.push(checkProgress);
        };

        allDone.then((full) => finish(full)).catch(() => finish({ ...state.results }));

        softTimer = setTimeout(() => {
          pastSoft = true;
          const okSoFar = Object.values(state.results).some((r) => r && r.ok);
          if (okSoFar && countHitsInResults(state.results) > 0) {
            finish({ ...state.results });
          } else {
            state.waiters.push(checkProgress);
          }
        }, searchSoftDeadlineMs);
        if (typeof softTimer.unref === "function") softTimer.unref();

        graceTimer = setTimeout(() => {
          pastGrace = true;
          const okSoFar = Object.values(state.results).some((r) => r && r.ok);
          if (okSoFar) {
            finish({ ...state.results });
          } else {
            state.waiters.push(checkProgress);
          }
        }, searchEmptyGraceMs);
        if (typeof graceTimer.unref === "function") graceTimer.unref();
      });
    }

    const values = SEARCH_KINDS.map((k) => kindResults[k]).filter(Boolean);
    const okCount = values.filter((r) => r && r.ok).length;

    if (okCount === 0) {
      // 全種別失敗: 優先してサーキットオープン → タイムアウト → 502 を返す
      const firstCircuit = values.find((r) => r && r.circuitOpen);
      if (firstCircuit) return firstCircuit;
      const firstAbort = values.find((r) => r && r.aborted);
      if (firstAbort) return firstAbort;
      return values[0] || { ok: false, status: 502, cacheStatus: null, body: { error: "アーカイブAPIに接続できません" } };
    }

    let cacheStatus;
    if (okCount < SEARCH_KINDS.length) {
      cacheStatus = "PARTIAL";
    } else if (sharedAll) {
      cacheStatus = "SHARED";
    } else if (values.every((r) => r.cacheStatus === "HIT")) {
      cacheStatus = "HIT";
    } else if (values.some((r) => r.cacheStatus === "STALE")) {
      cacheStatus = "STALE";
    } else if (values.every((r) => r.cacheStatus === "HIT" || r.cacheStatus === "SHARED")) {
      cacheStatus = "SHARED";
    } else {
      cacheStatus = "MISS";
    }

    return {
      ok: true,
      status: 200,
      body: mergeKindBodies(trimmedQ, kindResults, requestedLimit),
      cacheStatus,
    };
  }

  // --- 低負荷バックグラウンド事前ウォーム（1 種別ずつ直列・間隔付き） ---

  function collectWarmQueries() {
    const out = [];
    const seen = new Set();
    const push = (q) => {
      const s = typeof q === "string" ? q.trim() : "";
      if (!s || s.length > 40 || seen.has(s)) return;
      seen.add(s);
      out.push(s);
    };
    const baseList = (warmerConfig && Array.isArray(warmerConfig.queries)) ? warmerConfig.queries : DEFAULT_WARM_QUERIES;
    for (const q of baseList) push(q);

    // 最新年の流行語上位 8 件
    if (warmerConfig && typeof warmerConfig.getSnapshot === "function") {
      try {
        const snap = warmerConfig.getSnapshot();
        const bw = snap && snap.buzzwords && typeof snap.buzzwords === "object" ? snap.buzzwords : null;
        if (bw) {
          const years = Object.keys(bw).sort((a, b) => Number(b) - Number(a));
          const latest = years.length ? bw[years[0]] : null;
          const list = latest && Array.isArray(latest.buzzwords) ? latest.buzzwords : [];
          for (const item of list.slice(0, 8)) {
            push(typeof item === "string" ? item : item && item.word);
          }
        }
      } catch (_) {}
    }

    // 直近よく検索されたユーザー検索語上位 10 件
    const popular = Array.from(queryStats.entries())
      .sort((a, b) => (b[1].count - a[1].count) || (b[1].lastAt - a[1].lastAt))
      .slice(0, 10);
    for (const [q] of popular) push(q);

    return out.slice(0, 30);
  }

  async function warmOnce() {
    if (warmerStopped) return { skipped: true };
    if (warmerRunning) {
      warmerRerunRequested = true;
      return { skipped: true, queued: true };
    }
    if (isUpstreamDown()) return { skipped: true, reason: "upstream-down" };
    warmerRunning = true;
    warmerRerunRequested = false;
    const stepDelayMs = warmerConfig ? warmerConfig.stepDelayMs : DEFAULT_WARM_STEP_DELAY_MS;
    const defaultRefreshAheadMs = Math.min(Math.floor(searchCacheTtlMs / 3), 90 * 60 * 1000);
    const refreshAheadMs = (warmerConfig && warmerConfig.refreshAheadMs !== undefined)
      ? warmerConfig.refreshAheadMs
      : defaultRefreshAheadMs;
    let warmedKinds = 0;
    let skippedKinds = 0;
    try {
      const queries = collectWarmQueries();
      for (const q of queries) {
        if (warmerStopped || isUpstreamDown()) break;
        for (const kind of SEARCH_KINDS) {
          if (warmerStopped || isUpstreamDown()) break;
          const key = buildSearchCacheKey({ q, kind, category: "", limit: CANONICAL_SEARCH_LIMIT, offset: 0 });
          if (!searchCacheNeedsWarm(key, refreshAheadMs)) {
            skippedKinds += 1;
            continue;
          }
          // 失効前リフレッシュ（NB2）でも強制的に最新を取得する（取得中に版が変わった場合は保存しない）
          const versionAtStart = effectiveContentVersion();
          const res = await fetchSearchKind({
            q,
            kind,
            category: "",
            requestedLimit: CANONICAL_SEARCH_LIMIT,
            offset: 0,
            timeoutMs: searchTimeoutMs,
            useCache: false,
          });
          if (res.ok && versionAtStart === effectiveContentVersion()) {
            searchCacheSet(key, { status: res.status, body: res.body }, { persist: false, version: versionAtStart });
            warmedKinds += 1;
          }
          if (stepDelayMs > 0 && !warmerStopped) {
            await new Promise((r) => {
              const t = setTimeout(r, stepDelayMs);
              if (typeof t.unref === "function") t.unref();
            });
          }
        }
      }
      if (warmedKinds > 0) {
        await flushSearchCache();
      }
      return { warmedKinds, skippedKinds };
    } finally {
      warmerRunning = false;
      if (warmerRerunRequested && !warmerStopped) {
        warmerRerunRequested = false;
        scheduleRewarm();
      }
    }
  }

  function scheduleRewarm() {
    if (!warmerConfig || warmerStopped) return;
    if (warmerRunning) {
      warmerRerunRequested = true;
      return;
    }
    if (warmerRewarmTimer) clearTimeout(warmerRewarmTimer);
    warmerRewarmTimer = setTimeout(() => {
      warmerRewarmTimer = null;
      warmOnce().catch(() => {});
    }, warmerConfig.rewarmDebounceMs);
    if (typeof warmerRewarmTimer.unref === "function") warmerRewarmTimer.unref();
  }

  function startSearchWarmer(opts = {}) {
    stopSearchWarmer();
    warmerStopped = false;
    warmerRerunRequested = false;
    warmerConfig = {
      getSnapshot: opts.getSnapshot || null,
      queries: opts.queries || null,
      startDelayMs: opts.startDelayMs !== undefined ? Number(opts.startDelayMs) : DEFAULT_WARM_START_DELAY_MS,
      stepDelayMs: opts.stepDelayMs !== undefined ? Number(opts.stepDelayMs) : DEFAULT_WARM_STEP_DELAY_MS,
      intervalMs: opts.intervalMs !== undefined ? Number(opts.intervalMs) : DEFAULT_WARM_INTERVAL_MS,
      rewarmDebounceMs: opts.rewarmDebounceMs !== undefined ? Number(opts.rewarmDebounceMs) : DEFAULT_WARM_REWARM_DEBOUNCE_MS,
      refreshAheadMs: opts.refreshAheadMs !== undefined ? Number(opts.refreshAheadMs) : undefined,
    };
    warmerStartTimer = setTimeout(() => {
      warmerStartTimer = null;
      warmOnce().catch(() => {});
    }, warmerConfig.startDelayMs);
    if (typeof warmerStartTimer.unref === "function") warmerStartTimer.unref();

    if (warmerConfig.intervalMs > 0) {
      warmerIntervalTimer = setInterval(() => {
        warmOnce().catch(() => {});
      }, warmerConfig.intervalMs);
      if (typeof warmerIntervalTimer.unref === "function") warmerIntervalTimer.unref();
    }
  }

  function stopSearchWarmer() {
    warmerStopped = true;
    if (warmerStartTimer) { clearTimeout(warmerStartTimer); warmerStartTimer = null; }
    if (warmerIntervalTimer) { clearInterval(warmerIntervalTimer); warmerIntervalTimer = null; }
    if (warmerRewarmTimer) { clearTimeout(warmerRewarmTimer); warmerRewarmTimer = null; }
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  }

  loadPersistedSearchCache();

  return {
    baseUrl,
    jsonTimeoutMs,
    searchTimeoutMs,
    thumbTimeoutMs,
    fetchUpstream,
    fetchJson,
    search,
    syncContentVersion,
    invalidateSearchCache,
    flushSearchCache,
    getSearchCacheStats,
    startSearchWarmer,
    stopSearchWarmer,
    warmOnce,
    refreshHealth,
    isUpstreamDown,
    noteUpstreamFailure,
    getHealthState,
  };
}

const sharedClients = new Map();

/**
 * 現在の環境変数（ARCHIVE_API_BASE / ARCHIVE_SEARCH_TIMEOUT_MS）に対応する共有クライアントを返す。
 * 本番では同一プロセス内で同じインスタンス（LRU キャッシュ・inflight・サーキットブレーカー・永続検索キャッシュ）を共有し、
 * 回帰テスト等で環境変数を差し替えて再読込した場合のみ別インスタンスに分離する。
 */
function getArchiveClient() {
  const baseUrl = (process.env.ARCHIVE_API_BASE || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const searchTimeoutMs = Number(process.env.ARCHIVE_SEARCH_TIMEOUT_MS) || DEFAULT_SEARCH_TIMEOUT_MS;
  const cacheFilePath = process.env.ARCHIVE_SEARCH_CACHE_PATH
    || (isLoopbackBaseUrl(baseUrl) ? null : ctx.ARCHIVE_SEARCH_CACHE_PATH);
  const key = `${baseUrl}|${searchTimeoutMs}|${cacheFilePath || ""}`;
  let client = sharedClients.get(key);
  if (!client) {
    client = createArchiveClient({ baseUrl, searchTimeoutMs, cacheFilePath });
    sharedClients.set(key, client);
  }
  return client;
}

module.exports = {
  createArchiveClient,
  getArchiveClient,
  sliceKindBody,
  mergeKindBodies,
  SEARCH_KINDS,
  CANONICAL_SEARCH_LIMIT,
  DEFAULT_SEARCH_LIMIT,
  DEFAULT_BASE_URL,
  DEFAULT_JSON_TIMEOUT_MS,
  DEFAULT_SEARCH_TIMEOUT_MS,
  DEFAULT_SEARCH_SOFT_DEADLINE_MS,
  DEFAULT_SEARCH_EMPTY_GRACE_MS,
  DEFAULT_THUMB_TIMEOUT_MS,
  DEFAULT_SEARCH_CACHE_TTL_MS,
  DEFAULT_WARM_QUERIES,
};
