// platformFetch/twitch.js
// Twitch Helix API から配信中ストリームを取得する（週間スケジュール更新用）。
// - TWITCH_CLIENT_ID + TWITCH_CLIENT_SECRET が設定されていれば App Access Token を
//   OAuth2 client_credentials で自動取得し、401 受信時や期限切れ前に自動リフレッシュする。
// - 認証設定不備や外部障害が継続する場合は失敗時のみ指数バックオフ（最大60分）と
//   ログ抑制（初回・原因変化時・1時間ごと）を適用し、成功で通常間隔（5分）へ即復帰する。

const TWITCH_STREAMS_URL = 'https://api.twitch.tv/helix/streams';
const TWITCH_TOKEN_URL = 'https://id.twitch.tv/oauth2/token';
const REQUEST_TIMEOUT_MS = 10000;
const TOKEN_REFRESH_MARGIN_MS = 60 * 1000;
const BASE_INTERVAL_MS = 5 * 60 * 1000;
const BACKOFF_MAX_MS = 60 * 60 * 1000;
const ERROR_LOG_INTERVAL_MS = 60 * 60 * 1000;

let cachedToken = null;
let tokenExpiresAt = 0;
let envTokenInvalidated = false;
let errorState = null;

function backoffDelayMs(consecutiveFailures, baseMs = BASE_INTERVAL_MS, maxMs = BACKOFF_MAX_MS) {
    const failures = Math.max(0, consecutiveFailures | 0);
    if (failures === 0) return baseMs;
    return Math.min(Math.max(baseMs, maxMs), baseMs * Math.pow(2, failures));
}

function describeFetchError(e, label) {
    if (!e) return `${label}: unknown error`;
    if (e.name === 'AbortError' || e.name === 'TimeoutError') return `${label} timeout (${REQUEST_TIMEOUT_MS}ms)`;
    const cause = e.cause;
    const code = (cause && cause.code) || e.code || '';
    if (code) return `${label} network error (${code})`;
    const msg = String(e.message || e).split('\n')[0].slice(0, 180);
    return msg;
}

function noteResult(ok, errorKey, message, now = Date.now(), opts = {}) {
    const baseMs = opts.baseIntervalMs ?? BASE_INTERVAL_MS;
    const maxMs = opts.maxBackoffMs ?? BACKOFF_MAX_MS;
    const logIntervalMs = opts.logIntervalMs ?? ERROR_LOG_INTERVAL_MS;
    if (ok) {
        const prev = errorState;
        const recovered = !!(prev && prev.failures > 0);
        const prevFailures = prev ? prev.failures : 0;
        const suppressedForLog = prev ? prev.suppressed : 0;
        errorState = null;
        return { recovered, prevFailures, suppressedForLog, shouldLog: recovered };
    }
    const prev = errorState;
    const failures = (prev ? prev.failures : 0) + 1;
    const changed = !prev || prev.errorKey !== errorKey;
    const shouldLog = !prev || changed || (now - prev.lastLogAt >= logIntervalMs);
    const delayMs = backoffDelayMs(failures, baseMs, maxMs);
    const suppressedForLog = shouldLog && prev ? prev.suppressed : 0;
    errorState = {
        failures,
        errorKey,
        message,
        lastLogAt: shouldLog ? now : prev.lastLogAt,
        suppressed: shouldLog ? 0 : (prev.suppressed + 1),
        nextRetryAt: now + delayMs,
        delayMs,
    };
    return { recovered: false, failures, delayMs, shouldLog, suppressedForLog };
}

async function fetchAppAccessToken(clientId, clientSecret, fetchImpl = fetch, now = Date.now) {
    const body = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: 'client_credentials',
    });
    let res;
    try {
        res = await fetchImpl(TWITCH_TOKEN_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: body.toString(),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
    } catch (e) {
        const err = new Error(describeFetchError(e, 'Twitch OAuth token'));
        err.errorKey = `oauth_net:${(e && e.cause && e.cause.code) || (e && e.name) || 'err'}`;
        throw err;
    }
    if (!res.ok) {
        const err = new Error(`Twitch OAuth token endpoint returned ${res.status}`);
        err.status = res.status;
        err.errorKey = `oauth_http_${res.status}`;
        throw err;
    }
    const data = await res.json();
    if (!data || typeof data.access_token !== 'string' || !data.access_token) {
        const err = new Error('Twitch OAuth token response missing access_token');
        err.errorKey = 'oauth_missing_token';
        throw err;
    }
    const expiresInSec = Number(data.expires_in);
    const ttlMs = Number.isFinite(expiresInSec) && expiresInSec > 0
        ? Math.max(0, expiresInSec * 1000 - TOKEN_REFRESH_MARGIN_MS)
        : 60 * 60 * 1000;
    cachedToken = data.access_token;
    tokenExpiresAt = now() + ttlMs;
    return cachedToken;
}

async function resolveToken(clientId, clientSecret, envToken, fetchImpl, now) {
    if (cachedToken && now() < tokenExpiresAt) return cachedToken;
    if (envToken && !envTokenInvalidated && !cachedToken) return envToken;
    if (clientSecret) return fetchAppAccessToken(clientId, clientSecret, fetchImpl, now);
    return envToken || null;
}

async function callStreamsApi(login, clientId, token, fetchImpl) {
    try {
        return await fetchImpl(`${TWITCH_STREAMS_URL}?user_login=${encodeURIComponent(login)}`, {
            headers: {
                'Client-ID': clientId,
                'Authorization': `Bearer ${token}`,
            },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
    } catch (e) {
        const err = new Error(describeFetchError(e, 'Twitch Helix streams'));
        err.errorKey = `helix_net:${(e && e.cause && e.cause.code) || (e && e.name) || 'err'}`;
        throw err;
    }
}

async function fetchLatest(opts = {}) {
    const env = opts.env || process.env;
    const fetchImpl = opts.fetchImpl || fetch;
    const now = typeof opts.now === 'function' ? opts.now : Date.now;
    const log = opts.log || console.log;
    const logError = opts.logError || console.error;
    const login = opts.login || 'koinoya_mai';

    const currentNow = now();
    if (errorState && currentNow < errorState.nextRetryAt) {
        return [];
    }

    const clientId = env.TWITCH_CLIENT_ID || '';
    const clientSecret = env.TWITCH_CLIENT_SECRET || '';
    const envToken = env.TWITCH_APP_ACCESS_TOKEN || env.TWITCH_TOKEN || '';

    if (!clientId || (!clientSecret && !envToken)) {
        const msg = 'Twitch credentials missing (TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET or TWITCH_APP_ACCESS_TOKEN required)';
        const r = noteResult(false, 'missing_credentials', msg, currentNow, opts);
        if (r.shouldLog) {
            const sup = r.suppressedForLog ? `, suppressed ${r.suppressedForLog} logs` : '';
            logError(`[Schedule Update] Twitch error: ${msg} (consecutive ${r.failures}, next retry in ${Math.round(r.delayMs / 1000)}s${sup})`);
        }
        return [];
    }

    try {
        let token = await resolveToken(clientId, clientSecret, envToken, fetchImpl, now);
        let res = await callStreamsApi(login, clientId, token, fetchImpl);

        if (res.status === 401 && clientSecret) {
            // 静的トークン失効またはトークン期限切れ時は OAuth2 client_credentials で再取得して1回リトライ
            cachedToken = null;
            tokenExpiresAt = 0;
            if (token === envToken) envTokenInvalidated = true;
            token = await fetchAppAccessToken(clientId, clientSecret, fetchImpl, now);
            res = await callStreamsApi(login, clientId, token, fetchImpl);
        }

        if (!res.ok) {
            const suffix = res.status === 401 && !clientSecret ? ' (TWITCH_CLIENT_SECRET 未設定のため自動再取得不可)' : '';
            const err = new Error(`Twitch API returned ${res.status}${suffix}`);
            err.status = res.status;
            err.errorKey = `helix_http_${res.status}`;
            throw err;
        }

        const data = await res.json();
        const r = noteResult(true, null, null, now(), opts);
        if (r.recovered) {
            const sup = r.suppressedForLog ? `, suppressed ${r.suppressedForLog} logs` : '';
            log(`[Schedule Update] Twitch recovered after ${r.prevFailures} failures${sup}`);
        }

        if (!data.data || !data.data.length) return [];

        const ev = data.data[0];
        return [{
            title: ev.title,
            start_time: ev.started_at,
            url: `https://www.twitch.tv/${login}`,
            thumbnail_url: ev.thumbnail_url ? ev.thumbnail_url.replace('{width}', '320').replace('{height}', '180') : null,
            platform: 'twitch',
            event_type: 'live',
            description: '',
            status: 'live',
            external_id: ev.id
        }];
    } catch (e) {
        const msg = String(e && e.message ? e.message : e).split('\n')[0].slice(0, 240);
        const key = (e && e.errorKey) || msg;
        const r = noteResult(false, key, msg, now(), opts);
        if (r.shouldLog) {
            const sup = r.suppressedForLog ? `, suppressed ${r.suppressedForLog} logs` : '';
            logError(`[Schedule Update] Twitch error: ${msg} (consecutive ${r.failures}, next retry in ${Math.round(r.delayMs / 1000)}s${sup})`);
        }
        return [];
    }
}

function resetStateForTest() {
    cachedToken = null;
    tokenExpiresAt = 0;
    envTokenInvalidated = false;
    errorState = null;
}

function getStateForTest() {
    return {
        hasCachedToken: !!cachedToken,
        tokenExpiresAt,
        envTokenInvalidated,
        errorState: errorState ? { ...errorState } : null,
    };
}

module.exports = {
    fetchLatest,
    _test: { backoffDelayMs, fetchAppAccessToken, resetStateForTest, getStateForTest, BASE_INTERVAL_MS, BACKOFF_MAX_MS, ERROR_LOG_INTERVAL_MS },
};
