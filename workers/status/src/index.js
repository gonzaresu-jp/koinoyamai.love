/**
 * まいちゃん通知 システム稼働状況 Worker（https://status.koinoyamai.love/）
 *
 * 責務:
 *   - GET https://status.koinoyamai.love/             -> ASSETS から index.html を配信
 *   - GET https://status.koinoyamai.love/*            -> style.css, app.js, icon.webp を ASSETS から配信
 *   - GET https://status.koinoyamai.love/api/summary  -> オリジン API のライブ状態 + KV 監視履歴を統合返却
 *                                                        （オリジン障害時は KV 内の直前正常スナップショットへフォールバック）
 *   - GET https://koinoyamai.love/status*             -> https://status.koinoyamai.love/ へ 301 リダイレクト
 *   - scheduled（Cron 5分ごと）-> オリジンを外部から定期死活監視し、KV (status:state) を更新
 */

export const CANONICAL_HOST = "status.koinoyamai.love";
export const CANONICAL_ORIGIN = `https://${CANONICAL_HOST}`;
export const KV_STATE_KEY = "status:state";
export const MAX_RECENT_ENTRIES = 288;
export const MAX_DAILY_DAYS = 30;
// /api/summary はオリジンへ4本のリクエストを飛ばすため、 isolate 内で短時間だけ共有キャッシュする（issue #283）
export const SUMMARY_CACHE_TTL_MS = 12 * 1000;
// Workers の env オブジェクト参照はリクエスト間で同一とは限らないため、origin URLをキーにする。
// 保持するのは解決済みのプレーンな payload のみ。Promise（I/O）はリクエストの I/O コンテキストに
// 紐づくため、リクエストを跨いで in-flight Promise を共有してはならない（workerd の制約）。
const summaryCacheByOrigin = new Map();

function normalizeOriginBaseUrl(env) {
  let baseUrl = String(env?.ORIGIN_BASE_URL || "https://koinoyamai.love");
  while (baseUrl.endsWith("/")) baseUrl = baseUrl.slice(0, -1);
  return baseUrl;
}

export function resetSummaryCacheForTest() {
  summaryCacheByOrigin.clear();
}
// 計画メンテナンス（事前告知＋実施中表示＋稼働率への不算入）
// 次回メンテ時に { start, end, message }（ISO8601 +09:00）を追加し、Worker を再デプロイする
export const MAINTENANCE_WINDOWS = Object.freeze([
  {
    start: "2026-12-28T06:00:00+09:00",
    end: "2026-12-28T13:00:00+09:00",
    message: "回線切り替えのため、サイト・通知・アーカイブ検索を含む全サービスを停止しています。",
  },
]);

export function maintenanceState(nowMs = Date.now(), windows = MAINTENANCE_WINDOWS) {
  for (const w of windows) {
    const startMs = Date.parse(w.start);
    const endMs = Date.parse(w.end);
    if (nowMs >= startMs && nowMs < endMs) {
      return { state: "active", start: w.start, end: w.end, message: w.message };
    }
    if (nowMs < startMs) {
      return { state: "scheduled", start: w.start, end: w.end, message: w.message };
    }
  }
  return null;
}

const LIVE_FETCH_TIMEOUT_MS = 4500;
const CRON_FETCH_TIMEOUT_MS = 8000;

const SECURITY_HEADERS = Object.freeze({
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "style-src-attr 'none'",
    "img-src 'self' https://koinoyamai.love",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'none'",
    "object-src 'none'",
  ].join("; "),
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "geolocation=(), camera=(), microphone=()",
});

function withSecurityHeaders(response, extraHeaders = {}) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    headers.set(k, v);
  }
  for (const [k, v] of Object.entries(extraHeaders)) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonResponse(payload, status = 200) {
  return withSecurityHeaders(
    new Response(JSON.stringify(payload), {
      status,
      headers: {
        "Content-Type": "application/json; charset=UTF-8",
        "Cache-Control": "no-store",
      },
    })
  );
}

export function toJstDateKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

export function normalizeState(raw) {
  let obj = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      obj = null;
    }
  }
  if (!obj || typeof obj !== "object") {
    return {
      recent: [],
      daily: {},
      lastSnapshot: null,
      updatedAt: null,
    };
  }
  return {
    recent: Array.isArray(obj.recent) ? obj.recent : [],
    daily: obj.daily && typeof obj.daily === "object" && !Array.isArray(obj.daily) ? obj.daily : {},
    lastSnapshot:
      obj.lastSnapshot && typeof obj.lastSnapshot === "object" ? obj.lastSnapshot : null,
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : null,
  };
}

async function readKvState(env) {
  if (!env?.STATUS_KV || typeof env.STATUS_KV.get !== "function") {
    return normalizeState(null);
  }
  try {
    const raw = await env.STATUS_KV.get(KV_STATE_KEY);
    return normalizeState(raw);
  } catch (err) {
    console.warn(JSON.stringify({ event: "kv_read_failed", error: String(err?.message || err) }));
    return normalizeState(null);
  }
}

export function hasScraperIssue(scraperStatus, nowMs = Date.now()) {
  const items = Array.isArray(scraperStatus?.items) ? scraperStatus.items : [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const lastRunMs = item.last_run ? new Date(item.last_run).getTime() : 0;
    const staleSec = lastRunMs > 0 ? (nowMs - lastRunMs) / 1000 : 0;
    const effective = item.status === "running" && staleSec > 180 ? "success" : item.status;
    if (effective === "error" || effective === "degraded") {
      return true;
    }
  }
  return false;
}

export function computeOverallStatus({
  healthOk,
  healthData,
  subFailures = 0,
  scraperStatus = null,
  nowMs = Date.now(),
}) {
  if (!healthOk || healthData?.status !== "ok") {
    return "outage";
  }
  if (subFailures > 0 || hasScraperIssue(scraperStatus, nowMs)) {
    return "degraded";
  }
  return "operational";
}

async function fetchJsonEndpoint(url, fetchImpl, timeoutMs) {
  const startedAt = Date.now();
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": "koinoyamai-status-worker/1.0",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const elapsedMs = Date.now() - startedAt;
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        ms: elapsedMs,
        data: null,
        error: `HTTP ${res.status}`,
      };
    }
    const data = await res.json();
    return {
      ok: true,
      status: res.status,
      ms: elapsedMs,
      data,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      status: null,
      ms: Date.now() - startedAt,
      data: null,
      error: err?.name === "TimeoutError" ? "timeout" : String(err?.message || "network_error"),
    };
  }
}

export async function fetchOriginBundle(env, fetchImpl = globalThis.fetch, timeoutMs = LIVE_FETCH_TIMEOUT_MS, nowMs = Date.now()) {
  const baseUrl = normalizeOriginBaseUrl(env);
  const [healthRes, sysRes, scraperRes, aiRes] = await Promise.all([
    fetchJsonEndpoint(`${baseUrl}/api/health`, fetchImpl, timeoutMs),
    fetchJsonEndpoint(`${baseUrl}/api/system-info`, fetchImpl, timeoutMs),
    fetchJsonEndpoint(`${baseUrl}/api/scraper-status`, fetchImpl, timeoutMs),
    fetchJsonEndpoint(`${baseUrl}/api/ai-usage`, fetchImpl, timeoutMs),
  ]);

  const healthValid = Boolean(healthRes.ok && healthRes.data?.status === "ok");
  const subFailures = [sysRes.ok, scraperRes.ok, aiRes.ok].filter((v) => !v).length;
  const overallStatus = computeOverallStatus({
    healthOk: healthValid,
    healthData: healthRes.data,
    subFailures,
    scraperStatus: scraperRes.ok ? scraperRes.data : null,
    nowMs,
  });

  return {
    overallStatus,
    healthOk: healthValid,
    healthStatusCode: healthRes.status,
    latencyMs: healthRes.ms,
    originError: healthValid
      ? subFailures > 0
        ? "一部の監視データ取得に失敗しました"
        : null
      : healthRes.error || "origin_unreachable",
    health: healthRes.ok ? healthRes.data : null,
    systemInfoOk: sysRes.ok,
    systemInfo: sysRes.ok ? sysRes.data : null,
    scraperStatusOk: scraperRes.ok,
    scraperStatus: scraperRes.ok ? scraperRes.data : null,
    aiUsageOk: aiRes.ok,
    aiUsage: aiRes.ok ? aiRes.data : null,
  };
}

export async function runHealthCheck(env, fetchImpl = globalThis.fetch, now = new Date(), options = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const maintenanceWindows = Array.isArray(options?.maintenanceWindows)
    ? options.maintenanceWindows
    : MAINTENANCE_WINDOWS;
  const prevState = await readKvState(env);
  const bundle = await fetchOriginBundle(env, fetchImpl, CRON_FETCH_TIMEOUT_MS, nowMs);
  const maintenance = maintenanceState(nowMs, maintenanceWindows);
  const recordStatus = maintenance?.state === "active" ? "maintenance" : bundle.overallStatus;

  const nextRecent = [
    ...prevState.recent,
    {
      t: nowDate.toISOString(),
      status: recordStatus,
      ms: bundle.latencyMs,
      code: bundle.healthStatusCode,
    },
  ].slice(-MAX_RECENT_ENTRIES);

  const dayKey = toJstDateKey(nowDate);
  const nextDaily = { ...prevState.daily };
  const prevDay = nextDaily[dayKey] && typeof nextDaily[dayKey] === "object"
    ? nextDaily[dayKey]
    : { total: 0, ok: 0, degraded: 0, outage: 0, latencySum: 0, latencyCount: 0 };

  const updatedDay = {
    total: (Number(prevDay.total) || 0) + 1,
    ok: (Number(prevDay.ok) || 0) + (recordStatus === "operational" ? 1 : 0),
    degraded: (Number(prevDay.degraded) || 0) + (recordStatus === "degraded" ? 1 : 0),
    outage: (Number(prevDay.outage) || 0) + (recordStatus === "outage" ? 1 : 0),
    maintenance: (Number(prevDay.maintenance) || 0) + (recordStatus === "maintenance" ? 1 : 0),
    latencySum:
      (Number(prevDay.latencySum) || 0) +
      (recordStatus !== "maintenance" && bundle.healthOk && Number.isFinite(bundle.latencyMs)
        ? bundle.latencyMs
        : 0),
    latencyCount:
      (Number(prevDay.latencyCount) || 0) +
      (recordStatus !== "maintenance" && bundle.healthOk && Number.isFinite(bundle.latencyMs) ? 1 : 0),
  };
  nextDaily[dayKey] = updatedDay;

  const sortedDays = Object.keys(nextDaily).sort();
  if (sortedDays.length > MAX_DAILY_DAYS) {
    const keepDays = new Set(sortedDays.slice(-MAX_DAILY_DAYS));
    for (const k of sortedDays) {
      if (!keepDays.has(k)) delete nextDaily[k];
    }
  }

  const prevSnap = prevState.lastSnapshot || {};
  const nextSnapshot = {
    at: bundle.healthOk ? nowDate.toISOString() : prevSnap.at || null,
    health: bundle.healthOk ? bundle.health : prevSnap.health || null,
    systemInfo: bundle.systemInfoOk ? bundle.systemInfo : prevSnap.systemInfo || null,
    scraperStatus: bundle.scraperStatusOk ? bundle.scraperStatus : prevSnap.scraperStatus || null,
    aiUsage: bundle.aiUsageOk ? bundle.aiUsage : prevSnap.aiUsage || null,
  };

  const nextState = {
    recent: nextRecent,
    daily: nextDaily,
    lastSnapshot: nextSnapshot,
    updatedAt: nowDate.toISOString(),
  };

  if (env?.STATUS_KV && typeof env.STATUS_KV.put === "function") {
    await env.STATUS_KV.put(KV_STATE_KEY, JSON.stringify(nextState));
  }

  console.log(
    JSON.stringify({
      event: "status_cron_check",
      status: recordStatus,
      latencyMs: bundle.latencyMs,
      healthStatusCode: bundle.healthStatusCode,
      dayKey,
    })
  );

  return nextState;
}

export function buildHistorySummary(state) {
  const recent = Array.isArray(state?.recent) ? state.recent : [];
  let operationalCount = 0;
  let degradedCount = 0;
  let outageCount = 0;
  let latencySum = 0;
  let latencyCount = 0;

  for (const entry of recent) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.status === "operational") operationalCount++;
    else if (entry.status === "degraded") degradedCount++;
    else if (entry.status === "outage") outageCount++;

    if (entry.status !== "outage" && entry.status !== "maintenance" && Number.isFinite(entry.ms)) {
      latencySum += entry.ms;
      latencyCount++;
    }
  }

  const checks = operationalCount + degradedCount + outageCount;
  const uptimePct =
    checks > 0 ? Math.round(((operationalCount + degradedCount) / checks) * 1000) / 10 : null;
  const avgLatencyMs = latencyCount > 0 ? Math.round(latencySum / latencyCount) : null;

  const dailyObj = state?.daily && typeof state.daily === "object" ? state.daily : {};
  const daily = Object.keys(dailyObj)
    .sort()
    .slice(-MAX_DAILY_DAYS)
    .map((date) => {
      const b = dailyObj[date] || {};
      // 旧データでは total にメンテナンス回も含まれるため、表示上の分母から除外する。
      const total = Math.max(0, (Number(b.total) || 0) - (Number(b.maintenance) || 0));
      const ok = Number(b.ok) || 0;
      const degraded = Number(b.degraded) || 0;
      const outage = Number(b.outage) || 0;
      const maintenance = Number(b.maintenance) || 0;
      const dayUptime = total > 0 ? Math.round(((ok + degraded) / total) * 1000) / 10 : null;
      const dayLat =
        (Number(b.latencyCount) || 0) > 0
          ? Math.round((Number(b.latencySum) || 0) / Number(b.latencyCount))
          : null;
      return {
        date,
        total,
        ok,
        degraded,
        outage,
        maintenance,
        uptimePct: dayUptime,
        avgLatencyMs: dayLat,
      };
    });

  return {
    checks,
    operationalCount,
    degradedCount,
    outageCount,
    uptimePct,
    avgLatencyMs,
    recent: recent.slice(-48),
    daily,
  };
}

async function serveAsset(assetPath, request, env, extraHeaders = {}) {
  if (!env?.ASSETS || typeof env.ASSETS.fetch !== "function") {
    return withSecurityHeaders(new Response("Not Found", { status: 404 }));
  }
  const url = new URL(assetPath, new URL(request.url).origin);
  const res = await env.ASSETS.fetch(new Request(url.toString(), { method: "GET" }));
  return withSecurityHeaders(res, extraHeaders);
}

export async function handleRequest(request, env, _ctx, deps = {}) {
  const fetchImpl = deps.fetch || globalThis.fetch;
  const nowDate = deps.now ? new Date(deps.now) : new Date();
  const url = new URL(request.url);
  const { pathname } = url;

  // 旧パス (koinoyamai.love/status*) からはサブドメインへ 301 リダイレクト
  if (url.hostname !== CANONICAL_HOST) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
    }
    if (pathname === "/status" || pathname === "/status/") {
      const target = new URL("/", CANONICAL_ORIGIN);
      target.search = url.search;
      return withSecurityHeaders(Response.redirect(target.toString(), 301));
    }
    if (pathname.startsWith("/status/")) {
      const subPath = pathname.slice("/status".length) || "/";
      // 🔒 #282 SEC-12: new URL(subPath, origin) だと "/status//evil.example" の subPath "//evil.example" が
      //  プロトコル相対 URL として解決され、外部ドメインへ 301 していた（Open Redirect）。
      //  pathname に代入してホストを固定し、念のため解決後のオリジンも確認する。
      const target = new URL(CANONICAL_ORIGIN);
      target.pathname = subPath.replace(/^\/+/, "/");
      target.search = url.search;
      if (target.origin !== CANONICAL_ORIGIN) {
        return withSecurityHeaders(new Response("Not Found", { status: 404 }));
      }
      return withSecurityHeaders(Response.redirect(target.toString(), 301));
    }
    return withSecurityHeaders(new Response("Not Found", { status: 404 }));
  }

  if (pathname === "/status" || pathname === "/status/") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
    }
    const target = new URL("/", CANONICAL_ORIGIN);
    target.search = url.search;
    return withSecurityHeaders(Response.redirect(target.toString(), 301));
  }

  if (pathname === "/") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
    }
    if (!env?.ASSETS || typeof env.ASSETS.fetch !== "function") {
      return withSecurityHeaders(new Response("Service Unavailable", { status: 503 }));
    }
    const indexUrl = new URL("/index.html", url.origin);
    const assetRes = await env.ASSETS.fetch(new Request(indexUrl.toString(), { method: "GET" }));
    if (!assetRes.ok) {
      return withSecurityHeaders(assetRes);
    }
    const html = await assetRes.text();
    return withSecurityHeaders(
      new Response(request.method === "HEAD" ? null : html, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=UTF-8",
          "Cache-Control": "no-store",
        },
      })
    );
  }

  const staticAssetMap = {
    "/style.css": { file: "/style.css", contentType: "text/css; charset=UTF-8", cache: "public, max-age=300" },
    "/app.js": { file: "/app.js", contentType: "application/javascript; charset=UTF-8", cache: "public, max-age=300" },
    "/icon.webp": { file: "/icon.webp", contentType: "image/webp", cache: "public, max-age=86400" },
  };
  if (Object.prototype.hasOwnProperty.call(staticAssetMap, pathname)) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
    }
    const entry = staticAssetMap[pathname];
    return serveAsset(entry.file, request, env, {
      "Content-Type": entry.contentType,
      "Cache-Control": entry.cache,
    });
  }

  if (pathname === "/api/summary") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
    }
    // 同一 isolate・同一オリジンの短時間の応答を使い回し、オリジンへの4本の fetch を抑える（issue #283）。
    // 時刻は deps.now（テスト注入）も使うので、テストが異なる now でキャッシュを汚すことはない。
    const nowMs = nowDate.getTime();
    const cacheKey = normalizeOriginBaseUrl(env);
    const cached = summaryCacheByOrigin.get(cacheKey);
    if (cached && nowMs >= cached.at && nowMs - cached.at < SUMMARY_CACHE_TTL_MS) {
      return summaryResponse(request, cached.payload);
    }
    // キャッシュ未ヒット時は各リクエストが自身の I/O コンテキスト内で取得する（同時ミス時の重複取得は許容）。
    const [state, bundle] = await Promise.all([
      readKvState(env),
      fetchOriginBundle(env, fetchImpl, LIVE_FETCH_TIMEOUT_MS, nowMs),
    ]);
    const snap = state.lastSnapshot || {};
    const usingSnapshot = {
      systemInfo: !bundle.systemInfoOk && Boolean(snap.systemInfo),
      scraperStatus: !bundle.scraperStatusOk && Boolean(snap.scraperStatus),
      aiUsage: !bundle.aiUsageOk && Boolean(snap.aiUsage),
    };

    const payload = {
      ok: true,
      live: bundle.healthOk,
      overallStatus: bundle.overallStatus,
      maintenance: maintenanceState(nowDate.getTime()),
      checkedAt: nowDate.toISOString(),
      latencyMs: bundle.latencyMs,
      originError: bundle.originError,
      snapshotAt:
        (!bundle.healthOk || usingSnapshot.systemInfo || usingSnapshot.scraperStatus || usingSnapshot.aiUsage)
          ? snap.at || null
          : null,
      usingSnapshot,
      data: {
        health: bundle.healthOk ? bundle.health : snap.health || null,
        systemInfo: bundle.systemInfoOk ? bundle.systemInfo : snap.systemInfo || null,
        scraperStatus: bundle.scraperStatusOk ? bundle.scraperStatus : snap.scraperStatus || null,
        aiUsage: bundle.aiUsageOk ? bundle.aiUsage : snap.aiUsage || null,
      },
      history: buildHistorySummary(state),
    };
    summaryCacheByOrigin.set(cacheKey, { at: nowMs, payload });
    return summaryResponse(request, payload);
  }

  return withSecurityHeaders(new Response("Not Found", { status: 404 }));
}

function summaryResponse(request, payload) {
  if (request.method === "HEAD") {
    return withSecurityHeaders(
      new Response(null, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=UTF-8",
          "Cache-Control": "no-store",
        },
      })
    );
  }
  return jsonResponse(payload, 200);
}

export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  },
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(runHealthCheck(env));
  },
};
