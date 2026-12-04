"use strict";

/**
 * YouTube アーカイブ上流 API（nassy: api.py 8766）向け共有クライアント
 *
 * - 単一プロセスの上流を守るため、LRU キャッシュ（stale フォールバック付き）・
 *   同時実行合流（inflight #182）・サーキットブレーカー（#178）を集約する。
 * - routes/archive.js（HTTP プロキシ）と将来の routes/mcp.js（Phase 2b MCP サーバー）の
 *   双方から同一の上流保護インスタンスを共有できるよう、Express の res に依存しない形で提供する。
 */

const DEFAULT_BASE_URL = "http://192.168.1.70:8766";
const DEFAULT_JSON_TIMEOUT_MS = 12000;
const DEFAULT_SEARCH_TIMEOUT_MS = 25000;
const DEFAULT_THUMB_TIMEOUT_MS = 15000;
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_CACHE_MAX_ENTRIES = 300;
const DEFAULT_HEALTH_TTL_MS = 15000;

function createArchiveClient(options = {}) {
  const baseUrl = String(options.baseUrl || process.env.ARCHIVE_API_BASE || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const jsonTimeoutMs = Number(options.jsonTimeoutMs) || DEFAULT_JSON_TIMEOUT_MS;
  const searchTimeoutMs = Number(options.searchTimeoutMs) || Number(process.env.ARCHIVE_SEARCH_TIMEOUT_MS) || DEFAULT_SEARCH_TIMEOUT_MS;
  const thumbTimeoutMs = Number(options.thumbTimeoutMs) || DEFAULT_THUMB_TIMEOUT_MS;
  const cacheTtlMs = Number(options.cacheTtlMs) || DEFAULT_CACHE_TTL_MS;
  const cacheMaxEntries = Number(options.cacheMaxEntries) || DEFAULT_CACHE_MAX_ENTRIES;
  const healthTtlMs = Number(options.healthTtlMs) || DEFAULT_HEALTH_TTL_MS;

  const cache = new Map();
  const inflight = new Map();
  const upstreamState = { healthy: null, checkedAt: 0, lastError: null };
  let healthCheck = null;

  function cacheGet(key) {
    const hit = cache.get(key);
    if (!hit) return null;
    if (Date.now() > hit.expires) {
      cache.delete(key);
      return null;
    }
    // LRU: 参照したものを末尾に回す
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

  return {
    baseUrl,
    jsonTimeoutMs,
    searchTimeoutMs,
    thumbTimeoutMs,
    fetchUpstream,
    fetchJson,
    refreshHealth,
    isUpstreamDown,
    noteUpstreamFailure,
    getHealthState,
  };
}

const sharedClients = new Map();

/**
 * 現在の環境変数（ARCHIVE_API_BASE / ARCHIVE_SEARCH_TIMEOUT_MS）に対応する共有クライアントを返す。
 * 本番では同一プロセス内で同じインスタンス（LRU キャッシュ・inflight・サーキットブレーカー）を共有し、
 * 回帰テスト等で環境変数を差し替えて再読込した場合のみ別インスタンスに分離する。
 */
function getArchiveClient() {
  const baseUrl = (process.env.ARCHIVE_API_BASE || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const searchTimeoutMs = Number(process.env.ARCHIVE_SEARCH_TIMEOUT_MS) || DEFAULT_SEARCH_TIMEOUT_MS;
  const key = `${baseUrl}|${searchTimeoutMs}`;
  let client = sharedClients.get(key);
  if (!client) {
    client = createArchiveClient({ baseUrl, searchTimeoutMs });
    sharedClients.set(key, client);
  }
  return client;
}

module.exports = {
  createArchiveClient,
  getArchiveClient,
  DEFAULT_BASE_URL,
  DEFAULT_JSON_TIMEOUT_MS,
  DEFAULT_SEARCH_TIMEOUT_MS,
  DEFAULT_THUMB_TIMEOUT_MS,
};
