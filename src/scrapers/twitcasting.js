const { URL } = require('url');
const { getSharedBrowser, closeSharedBrowser } = require('../core/browser');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { signNotifyPayload } = require('../core/notify-sign');
const { httpsAgent } = require('../core/http-agent');
const PUPPETEER_EXECUTABLE_PATH = process.env.PUPPETEER_EXECUTABLE_PATH || null;

const SEEN_PATH = path.join(__dirname, '..', '..', 'twicas_seen.json');
const LOGS_DIR = path.join(__dirname, '..', '..', 'logs');

const API_BASE_URL = 'https://apiv2.twitcasting.tv';
const CLIENT_ID = process.env.TWITCASTING_CLIENT_ID;
const CLIENT_SECRET = process.env.TWITCASTING_CLIENT_SECRET;

const DISABLE_NOTIFICATIONS = process.env.DISABLE_NOTIFICATIONS === '1' || process.env.DISABLE_NOTIFICATIONS === 'true';
if (DISABLE_NOTIFICATIONS) console.log('TwitCasting: notifications disabled via DISABLE_NOTIFICATIONS');

const NOTIFY_ENDPOINT = process.env.NOTIFY_API_URL || 'http://localhost:8080/api/notify';
const NOTIFY_API_ORIGIN = (() => {
  try { return new URL(NOTIFY_ENDPOINT).origin; } catch { return 'http://localhost:8080'; }
})();
const SCHEDULE_ENDPOINT = process.env.SCHEDULE_ENDPOINT || `${NOTIFY_API_ORIGIN}/api/internal/events/create`;
const INTERNAL_TOKEN = process.env.INTERNAL_API_TOKEN || null;
const NOTIFY_TOKEN = process.env.NOTIFY_API_TOKEN || null;
const CHECK_INTERVAL_MS = 5000;
const MAX_AGE_HOURS = 24;

// プライベートライブおよび API 障害時の公開ライブつなぎ検知を行うブラウザチェックは
// 重い（フルChromeページ読込）うえ DS-Lite ポート消費を抑える必要があるため間引く。
// 既定60秒に1回。環境変数 TC_PRIVATE_CHECK_MS で調整可（0でAPI同期＝従来動作。失敗時バックオフは常に60秒以上）。
const parsedPrivateCheckMs = parseInt(process.env.TC_PRIVATE_CHECK_MS ?? '60000', 10);
const PRIVATE_CHECK_INTERVAL_MS = Number.isFinite(parsedPrivateCheckMs) && parsedPrivateCheckMs >= 0 ? parsedPrivateCheckMs : 60000;
const lastPrivateCheckAt = new Map();   // screenId -> timestamp(ms)
const lastPrivateResult  = new Map();   // screenId -> normalized browser check result

const lastLiveStatus = new Map();

// API エラー時の間引き（2026-12-30）: 認証エラー（401/403）が続くと 5 秒ごとに
// 叩き続けてログが数千件に膨らんだため、指数バックオフ＋ログ抑制を入れる。
// 成功したら通常間隔へ即復帰する。429 は最低60秒、5xx/接続エラーも上限付きで伸ばす。
const API_BACKOFF_MAX_MS = 10 * 60 * 1000;
const API_ERROR_LOG_INTERVAL_MS = 60 * 60 * 1000;
const apiErrorState = new Map(); // screenId -> noteApiResult が返すエラー状態

// ブラウザチェック失敗時の間引き（2026-12-31）:
// 失敗時は最低60秒以上（通常60秒→120→240→300秒上限）へ伸ばし、成功でリセットする。
// ログ・状態通知も API 側と同じく初回・原因変化時・1時間ごとのみ出す。
const BROWSER_CHECK_MIN_BACKOFF_MS = 60 * 1000;
const BROWSER_CHECK_BACKOFF_MAX_MS = 5 * 60 * 1000;
const BROWSER_ERROR_LOG_INTERVAL_MS = API_ERROR_LOG_INTERVAL_MS;
const BROWSER_TITLE_MAX_LEN = 120;
const browserErrorState = new Map(); // screenId -> noteBrowserCheckResult が返すエラー状態
const browserUnknownLogState = new Map(); // screenId -> unknown 判定警告の抑制状態

// apiErrorState の値:
//   failures         連続失敗回数
//   lastStatus       直近の HTTP ステータス（接続エラー・認証情報未設定は 0）
//   reason           status=0 のときの短い原因（それ以外は null）
//   lastLogAt        最後にログを出した時刻(ms)
//   suppressed       lastLogAt 以降に抑制したログ件数（ログを出すたび 0 に戻る）
//   suppressedForLog 今回のログに載せる抑制件数（ログを出さない回は 0）
//   delayMs          次回 API 呼び出しまでの待機(ms)
//   nextApiAt        次に API を呼んでよい時刻(ms)
//   shouldLog        今回ログ・状態通知を出すか

function apiBackoffDelayMs(status, consecutiveFailures, baseIntervalMs = CHECK_INTERVAL_MS) {
    const failures = Math.max(1, consecutiveFailures | 0);
    const exponential = baseIntervalMs * Math.pow(2, failures);
    if (status === 429) return Math.min(API_BACKOFF_MAX_MS, Math.max(60 * 1000, exponential));
    if (status === 401 || status === 403) return Math.min(API_BACKOFF_MAX_MS, exponential);
    // 5xx・接続エラー（status=0）・その他の異常ステータス
    return Math.min(5 * 60 * 1000, exponential);
}

// API 結果を記録し、次回までの待機とログ要否を返す。
// ログは初回・ステータス変化時・前回ログから1時間経過時のみ（継続中は suppressed に数える）。
function noteApiResult(screenId, status, now = Date.now(), stateMap = apiErrorState, reason = null) {
    const okStatus = status >= 200 && status < 300;
    const prev = stateMap.get(screenId);
    if (okStatus) {
        const recovered = !!(prev && prev.failures > 0);
        const suppressedForLog = prev ? prev.suppressed : 0;
        stateMap.delete(screenId);
        return { failures: 0, delayMs: CHECK_INTERVAL_MS, shouldLog: recovered, recovered, suppressedForLog };
    }
    const failures = (prev ? prev.failures : 0) + 1;
    const statusChanged = !prev || prev.lastStatus !== status;
    const logDue = !prev || statusChanged || (now - prev.lastLogAt >= API_ERROR_LOG_INTERVAL_MS);
    const delayMs = apiBackoffDelayMs(status, failures);
    const state = {
        failures,
        lastStatus: status,
        reason,
        lastLogAt: logDue ? now : prev.lastLogAt,
        suppressed: logDue ? 0 : (prev.suppressed + 1),
        suppressedForLog: logDue && prev ? prev.suppressed : 0,
        delayMs,
        nextApiAt: now + delayMs,
        shouldLog: logDue,
        recovered: false,
    };
    stateMap.set(screenId, state);
    return state;
}

function getApiErrorState(screenId) {
    return apiErrorState.get(screenId) || null;
}

function browserCheckBackoffDelayMs(consecutiveFailures, baseIntervalMs = PRIVATE_CHECK_INTERVAL_MS) {
    const failures = Math.max(1, consecutiveFailures | 0);
    const base = Math.max(
        BROWSER_CHECK_MIN_BACKOFF_MS,
        Number.isFinite(baseIntervalMs) && baseIntervalMs > 0 ? baseIntervalMs : BROWSER_CHECK_MIN_BACKOFF_MS
    );
    const maxMs = Math.max(base, BROWSER_CHECK_BACKOFF_MAX_MS);
    return Math.min(maxMs, base * Math.pow(2, failures));
}

// ブラウザチェックの結果を記録し、次回までの待機とログ要否を返す（API 側と同じ抑制方式）。
function noteBrowserCheckResult(screenId, ok, now = Date.now(), stateMap = browserErrorState, reason = null, baseIntervalMs = PRIVATE_CHECK_INTERVAL_MS) {
    const prev = stateMap.get(screenId);
    if (ok) {
        const recovered = !!(prev && prev.failures > 0);
        const suppressedForLog = prev ? prev.suppressed : 0;
        stateMap.delete(screenId);
        const normalDelay = Number.isFinite(baseIntervalMs) && baseIntervalMs > 0 ? baseIntervalMs : 0;
        return { failures: 0, delayMs: normalDelay, shouldLog: recovered, recovered, suppressedForLog };
    }
    const failures = (prev ? prev.failures : 0) + 1;
    const normalizedReason = reason || 'unknown error';
    const reasonChanged = !prev || prev.reason !== normalizedReason;
    const logDue = !prev || reasonChanged || (now - prev.lastLogAt >= BROWSER_ERROR_LOG_INTERVAL_MS);
    const delayMs = browserCheckBackoffDelayMs(failures, baseIntervalMs);
    const state = {
        failures,
        reason: normalizedReason,
        lastLogAt: logDue ? now : prev.lastLogAt,
        suppressed: logDue ? 0 : (prev.suppressed + 1),
        suppressedForLog: logDue && prev ? prev.suppressed : 0,
        delayMs,
        nextCheckAt: now + delayMs,
        shouldLog: logDue,
        recovered: false,
    };
    stateMap.set(screenId, state);
    return state;
}

function getBrowserErrorState(screenId) {
    return browserErrorState.get(screenId) || null;
}

// unknown 判定（ページ構造変化・限定配信の未確定・ID欠落等）の警告も 1 時間間隔で抑制する（NB4）
function noteBrowserUnknownLog(screenId, reason, now = Date.now(), stateMap = browserUnknownLogState) {
    if (!reason) {
        stateMap.delete(screenId);
        return { shouldLog: false, suppressedForLog: 0 };
    }
    const prev = stateMap.get(screenId);
    const reasonChanged = !prev || prev.reason !== reason;
    const logDue = !prev || reasonChanged || (now - prev.lastLogAt >= BROWSER_ERROR_LOG_INTERVAL_MS);
    const suppressedForLog = logDue && prev ? prev.suppressed : 0;
    stateMap.set(screenId, {
        reason,
        lastLogAt: logDue ? now : prev.lastLogAt,
        suppressed: logDue ? 0 : (prev.suppressed + 1),
    });
    return { shouldLog: logDue, suppressedForLog };
}

function isTwitcastingHost(hostname) {
    const h = String(hostname || '').toLowerCase();
    return h === 'twitcasting.tv' || h.endsWith('.twitcasting.tv');
}

function normalizeMovieId(id) {
    if (id === null || id === undefined) return null;
    const s = String(id).trim();
    return s || null;
}

function extractPositiveMovieId(raw) {
    const s = normalizeMovieId(raw);
    return s && /^[1-9]\d*$/.test(s) ? s : null;
}

function normalizeScreenId(id) {
    if (typeof id !== 'string') return null;
    const s = id.trim().replace(/^@/, '');
    return s ? s.toLowerCase() : null;
}

function screenIdMatches(actual, expected) {
    const a = normalizeScreenId(actual);
    const e = normalizeScreenId(expected);
    return Boolean(a && e && a === e);
}

function parseTwitcastingUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return null;
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.length > 2048) return null;
    try {
        if (trimmed.startsWith('/')) {
            if (trimmed.startsWith('//')) return null;
            return new URL(trimmed, 'https://twitcasting.tv');
        }
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
        if (!isTwitcastingHost(parsed.hostname)) return null;
        return parsed;
    } catch {
        return null;
    }
}

function extractScreenIdFromUrl(rawUrl) {
    const parsed = parseTwitcastingUrl(rawUrl);
    if (!parsed) return null;
    const m = /^\/([^/]+)(?:\/|$)/.exec(parsed.pathname);
    if (!m) return null;
    try {
        return decodeURIComponent(m[1]);
    } catch {
        return null;
    }
}

function extractMovieIdFromUrl(rawUrl, expectedScreenId = null) {
    const parsed = parseTwitcastingUrl(rawUrl);
    if (!parsed) return null;
    const m = /^\/([^/]+)\/movie\/([1-9]\d*)(?:\/|$)/.exec(parsed.pathname);
    if (!m) return null;
    let urlUser;
    try {
        urlUser = decodeURIComponent(m[1]);
    } catch {
        return null;
    }
    if (expectedScreenId && !screenIdMatches(urlUser, expectedScreenId)) {
        return null;
    }
    return m[2];
}

function verifyTargetUser(snapshot = {}) {
    const expected = normalizeScreenId(snapshot.screenId);
    const pageUrl = typeof snapshot.pageUrl === 'string' ? snapshot.pageUrl.trim() : '';
    const canonicalUrl = typeof snapshot.canonicalUrl === 'string' ? snapshot.canonicalUrl.trim() : '';
    const broadcasterId = typeof snapshot.broadcasterId === 'string' ? snapshot.broadcasterId.trim() : '';

    if (pageUrl && !parseTwitcastingUrl(pageUrl)) {
        return false;
    }
    if (!expected) {
        return true;
    }
    const pageUser = pageUrl ? extractScreenIdFromUrl(pageUrl) : null;
    const canonicalUser = canonicalUrl ? extractScreenIdFromUrl(canonicalUrl) : null;

    // 取得できた識別子が対象ユーザーと矛盾する場合は拒否（別ユーザー・ログイン・メンテ画面の除外）
    if (broadcasterId && !screenIdMatches(broadcasterId, expected)) return false;
    if (pageUrl && !screenIdMatches(pageUser, expected)) return false;
    if (canonicalUrl && canonicalUser && !screenIdMatches(canonicalUser, expected)) return false;

    return (
        screenIdMatches(broadcasterId, expected) ||
        screenIdMatches(pageUser, expected) ||
        screenIdMatches(canonicalUser, expected)
    );
}

function sanitizeTitle(raw, maxLen = BROWSER_TITLE_MAX_LEN) {
    if (typeof raw !== 'string') return null;
    const cleaned = raw
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!cleaned) return null;
    const chars = Array.from(cleaned);
    return chars.length > maxLen ? chars.slice(0, maxLen).join('') : cleaned;
}

function stripTwitcastingTitleSuffix(raw) {
    if (typeof raw !== 'string') return null;
    const stripped = raw
        .replace(/\s*[-–|]\s*(?:ツイキャス|Twitcast(?:ing)?)\s*$/i, '')
        .trim();
    if (!stripped || /^(?:ツイキャス|Twitcast(?:ing)?)$/i.test(stripped)) return null;
    return stripped;
}

function extractBrowserTitle({ ogTitle, headingTitle, twitterTitle, docTitle } = {}) {
    const candidates = [
        ogTitle,
        headingTitle,
        twitterTitle,
        stripTwitcastingTitleSuffix(docTitle),
    ];
    for (const c of candidates) {
        const cleaned = sanitizeTitle(c);
        if (cleaned) return cleaned;
    }
    return 'タイトル不明';
}

function sanitizeThumbnailUrl(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 2048) return null;
    try {
        const u = new URL(trimmed);
        if (u.protocol !== 'https:') return null;
        if (u.username || u.password) return null;
        if (!isTwitcastingHost(u.hostname)) return null;
        return u.toString();
    } catch {
        return null;
    }
}

// ブラウザから取得した DOM 情報・URL を private / public / offline / unknown に分類する。
// - 合言葉判定（isPrivate && (isLiveBadge || isOnLive === true)）は公開判定に優先し、タイトル・ID・サムネイルを一切返さない。
// - offline は対象ユーザーのページで body[data-is-onlive="false"] かつ !isLiveBadge を積極的に確認できた場合のみ返す（B2）。
// - public は対象ユーザー確認 + body[data-is-onlive="true"] + 公開プレイヤー存在 + 非限定/非合言葉ゲート + 正の数字 movie ID の全てを満たす場合のみ返す（B1/NB1/NB5）。
// - 上記いずれにも確証が持てないページは fail-closed で unknown を返し、lastLiveStatus を消さず通知もしない。
function parseBrowserSnapshot(snapshot = {}) {
    const pageUrl = typeof snapshot.pageUrl === 'string' ? snapshot.pageUrl : null;
    if (!verifyTargetUser(snapshot)) {
        return {
            status: 'unknown',
            reason: 'unexpected_page_or_user',
            pageUrl,
        };
    }

    const isPrivate = Boolean(snapshot.isPrivate);
    const isLiveBadge = Boolean(snapshot.isLiveBadge);
    const isOnLive = snapshot.isOnLive === true ? true : (snapshot.isOnLive === false ? false : null);

    if (isPrivate && (isLiveBadge || isOnLive === true)) {
        return { status: 'private' };
    }

    if (isOnLive === false && !isLiveBadge) {
        return { status: 'offline' };
    }

    if (isOnLive === true || isLiveBadge) {
        const hasEmptyState = Boolean(snapshot.hasEmptyState);
        const hasPasswordGate = Boolean(snapshot.hasPasswordGate);
        const hasScopeRestriction = Boolean(typeof snapshot.scopeText === 'string' && snapshot.scopeText.trim());
        if (hasEmptyState || hasPasswordGate || hasScopeRestriction) {
            return {
                status: 'unknown',
                reason: 'restricted_or_private_live',
                pageUrl,
            };
        }

        const hasPublicPlayer = Boolean(snapshot.hasPublicPlayer);
        if (isOnLive !== true || !hasPublicPlayer) {
            return {
                status: 'unknown',
                reason: 'unconfirmed_public_player',
                pageUrl,
            };
        }

        const domMovieOwnerOk =
            !snapshot.domMovieOwnerId ||
            !snapshot.screenId ||
            screenIdMatches(snapshot.domMovieOwnerId, snapshot.screenId);
        const domMovieId = domMovieOwnerOk ? extractPositiveMovieId(snapshot.domMovieId) : null;
        const movieId =
            domMovieId ||
            extractMovieIdFromUrl(snapshot.pageUrl, snapshot.screenId) ||
            extractMovieIdFromUrl(snapshot.canonicalUrl, snapshot.screenId) ||
            extractMovieIdFromUrl(snapshot.ogUrl, snapshot.screenId);
        if (!movieId) {
            return {
                status: 'unknown',
                reason: 'missing_or_invalid_movie_id',
                pageUrl,
            };
        }
        return {
            status: 'public',
            movieId,
            title: extractBrowserTitle(snapshot),
            thumbnailUrl: sanitizeThumbnailUrl(snapshot.ogImage),
        };
    }

    return {
        status: 'unknown',
        reason: 'missing_onlive_state',
        pageUrl,
    };
}

// checkPrivateLive の返り値（構造化オブジェクト／後方互換の boolean）を正規化する。
// 旧 boolean false は「合言葉ライブではない」のみを示すため not_private とし、
// 配信終了を積極確認した offline とは区別する。
function normalizeBrowserCheckResult(raw) {
    if (raw === true) return { status: 'private' };
    if (raw === false) return { status: 'not_private' };
    if (!raw || typeof raw !== 'object' || typeof raw.status !== 'string') return null;
    if (raw.status === 'private') return { status: 'private' };
    if (raw.status === 'offline') return { status: 'offline' };
    if (raw.status === 'not_private') return { status: 'not_private' };
    if (raw.status === 'public') {
        const movieId = extractPositiveMovieId(raw.movieId);
        if (!movieId) {
            return {
                status: 'unknown',
                reason: 'missing_or_invalid_movie_id',
                pageUrl: typeof raw.pageUrl === 'string' ? raw.pageUrl : null,
            };
        }
        return {
            status: 'public',
            movieId,
            title: sanitizeTitle(raw.title) || 'タイトル不明',
            thumbnailUrl: sanitizeThumbnailUrl(raw.thumbnailUrl),
        };
    }
    if (raw.status === 'unknown') {
        return {
            status: 'unknown',
            reason: raw.reason || 'unknown',
            pageUrl: typeof raw.pageUrl === 'string' ? raw.pageUrl : null,
        };
    }
    return null;
}

// 接続エラー等（HTTP 応答なし）の短い原因。エラーコードがあればそれだけを使う。
function shortErrorReason(e) {
    const raw = (e && (e.code || e.message)) || String(e);
    return String(raw).split('\n')[0].slice(0, 120);
}

function describeApiError(state) {
    const reason = state.reason ? `: ${state.reason}` : '';
    const suppressed = state.suppressedForLog ? `, suppressed ${state.suppressedForLog} logs` : '';
    return `TwitCasting API returned status ${state.lastStatus}${reason} (consecutive ${state.failures}, next retry in ${Math.round(state.delayMs / 1000)}s${suppressed})`;
}

function describeBrowserError(state) {
    const reason = state.reason ? `: ${state.reason}` : '';
    const suppressed = state.suppressedForLog ? `, suppressed ${state.suppressedForLog} logs` : '';
    return `TwitCasting browser check failed${reason} (consecutive ${state.failures}, next retry in ${Math.round(state.delayMs / 1000)}s${suppressed})`;
}

function loadSeen() {
    try { return JSON.parse(fs.readFileSync(SEEN_PATH, 'utf8')); } catch { return {}; }
}
function saveSeen(state) {
    try { fs.writeFileSync(SEEN_PATH, JSON.stringify(state, null, 2)); } catch(e){ console.error('seen.json write error:', e); }
}

async function retryAsync(fn, retries=3, baseDelay=300) {
    for(let i=0;i<retries;i++){
        try{ return await fn(); } catch(err){
            const m = (err && (err.message || String(err))) || '';
            // 標準 fetch は接続エラーを "fetch failed" とし、ECONNREFUSED 等は err.cause にある（node-fetch はメッセージに含めていた）。
            // keep-alive の接続が相手に閉じられていた場合は undici 独自の UND_ERR_SOCKET（other side closed）になる
            const causeInfo = err && err.cause ? ` ${err.cause.code || ''} ${err.cause.message || ''}` : '';
            const transient = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENETUNREACH|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|other side closed|ERR_NETWORK_CHANGED/i.test(m + causeInfo);
            if(i === retries-1 || !transient) throw err;
            const delay = baseDelay * Math.pow(2,i);
            console.warn(`retryAsync transient error (${m}), retry ${i+1}/${retries} after ${delay}ms in ${fn.name || 'anonymous function'}`);
            await new Promise(r=>setTimeout(r,delay));
        }
    }
}

// sourceAt: 配信開始の時刻（通知遅延の計測用。docs/EVALUATION-CRITERIA.md 3.1）。不明なら null
async function sendNotify(screenId, movieId, title = '【ツイキャス】ライブ配信', body = '', image = null, sourceAt = null) {
    if (DISABLE_NOTIFICATIONS) {
        console.log(`[${screenId}] notify suppressed (DISABLE_NOTIFICATIONS) - movie ${movieId}`);
        return;
    }
    
    if (!NOTIFY_TOKEN || !NOTIFY_ENDPOINT) {
        console.log(`[${screenId}] notify skipped (missing token or endpoint) - movie ${movieId}`);
        return;
    }

    const payload = {
        data: {
            title: title,
            body: body,
            url: `https://twitcasting.tv/${screenId}/movie/${movieId}`,
            icon: 'https://twitcasting.tv/favicon.ico',
            image: image || null
        },
        type: 'twitcasting',
        // settingKey は購読者の通知ON/OFF設定・履歴のplatform列・カスタムリンク変換の
        // キーになる。screenId を入れると settings['c:koinoya_mai'] を見に行ってしまい
        // ツイキャスのOFF設定が一切効かなくなるため、固定キーを渡す。
        settingKey: 'twitcasting',
        ...(sourceAt ? { sourceAt, sourceKind: 'live' } : {})
    };


    try {
        const bodyString = JSON.stringify(payload);
        const sig = signNotifyPayload(process.env.NOTIFY_HMAC_SECRET || null, bodyString);
        const res = await retryAsync(() => fetch(NOTIFY_ENDPOINT, {
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json', 
                'X-Notify-Token': NOTIFY_TOKEN,
                ...(sig ? { 'X-Notify-Hmac': sig.hmac, 'X-Notify-Timestamp': sig.timestamp } : {})
            },
            body: bodyString,
            signal: AbortSignal.timeout(15000)
        }), 3, 300);
        
        if (!res.ok) {
            const text = await res.text().catch(() => '<no body>');
            console.error(`[${screenId}] notify failed:`, res.status, text);
        } else {
            console.log(`[${screenId}] notify sent for movie ${movieId}`);
        }
    } catch(e) { 
        console.error(`[${screenId}] notify error:`, e.stack || e); 
    }
}

// スケジュール同期は即時には失敗しうる。特に 409(duplicate) は相手側イベントの
// status が次第で数時間後に解消するため、1回だけで諦めると二度と取り込まれない
// （＝配信が始まったのにスケジュールに入らない事故の元）。4xx で 409 以外は
// 再試行しても無駄なので打ち切る。
const SYNC_RETRY_DELAYS_MS = [60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000];

function retryDelay(ms) {
    return new Promise(resolve => {
        const t = setTimeout(resolve, ms);
        if (t && typeof t.unref === 'function') t.unref();
    });
}

async function syncEventToSchedule(screenId, movieId, title, thumbnailUrl, attempt = 0) {
    if (!SCHEDULE_ENDPOINT || !INTERNAL_TOKEN) return;
    const tag = attempt === 0 ? '' : ` (retry ${attempt}/${SYNC_RETRY_DELAYS_MS.length})`;
    try {
        const payload = {
            title: title || 'ツイキャス配信',
            scheduled_at: new Date().toISOString(),
            url: `https://twitcasting.tv/${screenId}/movie/${movieId}`,
            thumbnail_url: thumbnailUrl || null,
            platform: 'twitcasting',
            external_id: `twitcasting_${movieId}`
        };
        const res = await fetch(SCHEDULE_ENDPOINT, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Notify-Token': INTERNAL_TOKEN
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(10000)
        });
        if (res.ok) {
            const result = await res.json().catch(() => ({}));
            console.log(`[${screenId}] schedule event created (id: ${result.id}) for movie ${movieId}${tag}`);
            return;
        }
        const status = res.status;
        const retryable = status === 409 || status >= 500;
        if (!retryable || attempt >= SYNC_RETRY_DELAYS_MS.length) {
            console.warn(`[${screenId}] schedule event creation failed: ${status}${tag}`);
            return;
        }
        const waitMs = SYNC_RETRY_DELAYS_MS[attempt];
        console.warn(`[${screenId}] schedule event creation failed: ${status}${tag} → retry in ${waitMs / 1000}s`);
        await retryDelay(waitMs);
        return syncEventToSchedule(screenId, movieId, title, thumbnailUrl, attempt + 1);
    } catch (e) {
        if (attempt >= SYNC_RETRY_DELAYS_MS.length) {
            console.error(`[${screenId}] schedule event error:`, e.message, tag);
            return;
        }
        const waitMs = SYNC_RETRY_DELAYS_MS[attempt];
        console.warn(`[${screenId}] schedule event error: ${e.message}${tag} → retry in ${waitMs / 1000}s`);
        await retryDelay(waitMs);
        return syncEventToSchedule(screenId, movieId, title, thumbnailUrl, attempt + 1);
    }
}

// 🔧 修正: ブラウザを再利用し、新しいページを開いて使い回す
// 合言葉ライブ判定に加え、API 障害時の公開ライブつなぎ検知用に
// liveバッジ・movie ID・タイトル・サムネイルを1回のページ取得でまとめて取得する。
async function checkPrivateLive(screenId){
    const url = `https://twitcasting.tv/${screenId}/movie/latest`;
    let page;
    let requestHandler;
    try{
const browser = await getSharedBrowser({
      userDataDir: process.platform === 'linux'
        ? '/dev/shm/puppeteer-profile-shared'
        : path.join(__dirname, '..', '..', 'tmp', 'puppeteer-shared'),
      ephemeral: true
    });
        page = await browser.newPage();
        
        // 🔧 ディスク書き込みを最小限に抑える設定
        await page.setCacheEnabled(false);
        
        // リクエストをフィルタリング（不要なリソースをブロック）
        await page.setRequestInterception(true);
        requestHandler = (req) => {
            const resourceType = req.resourceType();
            // 画像、CSS、フォント、メディアをブロック（HTMLとJSのみ許可）
            if (['image', 'stylesheet', 'font', 'media'].includes(resourceType)) {
                req.abort();
            } else {
                req.continue();
            }
        };
        page.on('request', requestHandler);
        
        // 高速リトライは DS-Lite ポート消費・接続試行増加の原因になるため行わない。
        // 失敗時の再試行間隔は checkLiveStatus 側のバックオフ（60秒以上〜300秒上限）で制御する。
        const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        if (!response) {
            throw new Error('TwitCasting browser check received no HTTP response');
        }
        const httpStatus = typeof response.status === 'function' ? response.status() : null;
        if (httpStatus !== null && (httpStatus < 200 || httpStatus >= 300)) {
            const err = new Error(`TwitCasting browser check HTTP ${httpStatus}`);
            err.status = httpStatus;
            throw err;
        }
        await new Promise(r => setTimeout(r, 2000));

        const dom = await page.evaluate(() => {
            const emptyTexts = Array.from(document.querySelectorAll('.tw-empty-state-text'))
                .map(el => (el.textContent || '').trim())
                .filter(Boolean);
            const isPrivate = emptyTexts.some(t => t.includes('合言葉'));
            const hasEmptyState = emptyTexts.length > 0;
            // .tw-movie-thumbnail-badge は配信中でないページにも他配信の live バッジが出るため広げない
            const isLiveBadge = Boolean(document.querySelector('.tw-movie-thumbnail2-badge[data-status="live"]'));
            const rawOnLive = document.body ? document.body.getAttribute('data-is-onlive') : null;
            const isOnLive = rawOnLive === 'true' ? true : (rawOnLive === 'false' ? false : null);

            const readAttr = (selector, attr) => {
                const el = document.querySelector(selector);
                return el ? el.getAttribute(attr) : null;
            };

            const movieCandidates = Array.from(document.querySelectorAll(
                '#player [data-movie-id], .tw-player-wrapper [data-movie-id], .tw-player [data-movie-id], #comment-list-app[data-movie-id]'
            ));
            const playerMovieEl =
                movieCandidates.find(el => /^[1-9]\d*$/.test((el.getAttribute('data-movie-id') || '').trim())) ||
                movieCandidates[0] ||
                null;
            const commentApp = document.querySelector('#comment-list-app');
            const domMovieId = playerMovieEl ? playerMovieEl.getAttribute('data-movie-id') : null;
            const domMovieOwnerId = playerMovieEl
                ? (playerMovieEl.getAttribute('data-broadcaster-id') || playerMovieEl.getAttribute('data-user-id') || null)
                : null;
            const broadcasterId =
                (commentApp && (commentApp.getAttribute('data-broadcaster-id') || commentApp.getAttribute('data-broadcaster-screen-name'))) ||
                domMovieOwnerId ||
                readAttr('meta[name="twitter:creator"]', 'content') ||
                null;

            const hasPublicPlayer = Boolean(
                document.querySelector('.tw-player-wrapper #player, .tw-player__body #player, .tw-player video, #player video')
            );
            const hasPasswordGate = Boolean(
                document.querySelector('input[type="password"], input[name="password"], input[name="passcode"]')
            ) || Boolean(commentApp && (commentApp.getAttribute('data-passcode') || '').trim());
            const scopeEl = document.querySelector('#tw-player-page-title-scope');
            const scopeText = scopeEl && scopeEl.textContent ? scopeEl.textContent.trim() : '';

            const headingSelectors = [
                '#player-title',
                '.tw-player-page-title-title h2',
                'h2[data-is-userpage="true"][data-is-bordered="true"]',
                '.tw-movie-view-title',
            ];
            let headingTitle = null;
            for (const sel of headingSelectors) {
                const el = document.querySelector(sel);
                const txt = el && el.textContent ? el.textContent.trim() : '';
                if (txt) {
                    headingTitle = txt;
                    break;
                }
            }
            return {
                isPrivate,
                hasEmptyState,
                isLiveBadge,
                isOnLive,
                domMovieId,
                domMovieOwnerId,
                broadcasterId,
                hasPublicPlayer,
                hasPasswordGate,
                scopeText,
                canonicalUrl: readAttr('link[rel="canonical"]', 'href'),
                ogUrl: readAttr('meta[property="og:url"]', 'content'),
                ogTitle: readAttr('meta[property="og:title"]', 'content'),
                twitterTitle: readAttr('meta[name="twitter:title"]', 'content'),
                headingTitle,
                docTitle: document.title || null,
                ogImage:
                    readAttr('meta[property="og:image"]', 'content') ||
                    readAttr('meta[name="twitter:image"]', 'content'),
            };
        });

        return parseBrowserSnapshot({ ...dom, pageUrl: page.url(), screenId });
    } finally { 
        // ブラウザは閉じず、ページだけ閉じる
        if (page) {
            try {
                if (typeof requestHandler === 'function') {
                    page.off('request', requestHandler);
                }
                await page.close();
            } catch (e) {
                console.warn(`[${screenId}] Failed to close page:`, e.message);
            }
        }
    }
}

function startWatcher(screenId, intervalMs=CHECK_INTERVAL_MS, onError = null, onRecovery = null){
    if (!screenId) {
        console.warn('[TwitCasting] startWatcher called with empty screenId — skipping');
        return;
    }

    console.log(`[TwitCasting] ${screenId} の監視開始 (間隔: ${intervalMs/1000}秒)`);

    // コールバックの失敗（同期 throw・async reject）で監視ループを止めない
    const safeCall = (name, fn, ...args) => {
        if (typeof fn !== 'function') return;
        const report = (e) => console.error(`[${screenId}] ${name} callback error:`, e && (e.stack || e.message) || String(e));
        try {
            Promise.resolve(fn(...args)).catch(report);
        } catch (e) {
            report(e);
        }
    };

    // 状態通知もログと同じ間引き（初回・変化時・1時間ごと）で送る
    const dueApiErrorMessage = () => {
        const apiState = getApiErrorState(screenId);
        return apiState && apiState.shouldLog ? describeApiError(apiState) : null;
    };
    const dueBrowserErrorMessage = () => {
        const browserState = getBrowserErrorState(screenId);
        return browserState && browserState.shouldLog ? describeBrowserError(browserState) : null;
    };

    let running = false;

    const loop = async () => {
        if (running) return;
        running = true;
        try {
            const liveId = await checkLiveStatus(screenId);
            const errMsgs = [dueApiErrorMessage(), dueBrowserErrorMessage()].filter(Boolean);
            if (errMsgs.length > 0) {
                safeCall('onError', onError, errMsgs.join('\n'));
            } else if (!getApiErrorState(screenId) && (!getBrowserErrorState(screenId) || liveId !== null)) {
                // NB2: API 正常で公開ライブを追跡中はブラウザチェックを走らせないため、
                // 古いブラウザエラー状態だけで監視表示が error 固定にならないよう復旧扱いにする
                // （browserErrorState のバックオフ時刻自体は消さずに維持する）。
                safeCall('onRecovery', onRecovery);
            }
        } catch (e) {
            const msg = e && (e.stack || e.message) ? (e.stack || e.message) : String(e);
            console.error(`[${screenId}] watcher error:`, msg);
            // 同じ回に API / ブラウザエラーの通知も予定されていれば、取りこぼさないよう1件にまとめる
            const errMsgs = [dueApiErrorMessage(), dueBrowserErrorMessage(), msg].filter(Boolean);
            safeCall('onError', onError, errMsgs.join('\n'));
        } finally {
            running = false;
            // ループ自体は常に通常間隔（ブラウザチェックの60秒間引き・失敗時バックオフを維持し、
            // API 呼び出しだけ checkLiveStatus が nextApiAt までスキップする）。
            const t = setTimeout(loop, intervalMs);
            if (t && typeof t.unref === 'function') t.unref();
        }
    };

    loop();
}

async function checkLiveStatus(screenId){
    if (!screenId) {
        console.warn('[checkLiveStatus] empty screenId provided');
        return null;
    }

    let currentLiveId = normalizeMovieId(lastLiveStatus.get(screenId));
    const prevLiveId = currentLiveId;
    let apiFailed = false; // API エラー中・バックオフ中（ブラウザの公開ライブつなぎ判定を有効化）

    // 前回のログ発火フラグが早期 return 経路（API ライブ中）で残らないよう毎回リセットする
    const initialBrowserState = getBrowserErrorState(screenId);
    if (initialBrowserState) initialBrowserState.shouldLog = false;

    try{
        let movie = null;
        const existingApiState = getApiErrorState(screenId);
        if (existingApiState && Date.now() < existingApiState.nextApiAt) {
            // バックオフ中: API は呼ばず、ブラウザチェック（60秒間引き）だけ続ける
            apiFailed = true;
            existingApiState.shouldLog = false;
        } else {
            let status = 0;
            let reason = null;
            let data = null;
            try {
                if(!CLIENT_ID || !CLIENT_SECRET) throw new Error('TWITCASTING_CLIENT_ID / TWITCASTING_CLIENT_SECRET 未設定 (環境変数で設定してください)');

                const basicAuth = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
                const res = await axios.get(`${API_BASE_URL}/users/${screenId}/movies?limit=1&status=live`, {
                    httpsAgent,
                    headers: { 'Authorization': `Basic ${basicAuth}`, 'X-Api-Version':'2.0' },
                    validateStatus:()=>true,
                    timeout: 15000
                });
                status = res.status;
                data = res.data;
            } catch (e) {
                // 接続エラー・認証情報未設定など。HTTP エラーと同じく間引き、ブラウザチェックは続ける。
                reason = shortErrorReason(e);
            }

            const apiState = noteApiResult(screenId, status, Date.now(), apiErrorState, reason);
            apiFailed = apiState.failures > 0;
            if (apiFailed) {
                if (apiState.shouldLog) console.warn(`[${screenId}] ${describeApiError(apiState)}`);
            } else {
                if (apiState.recovered) {
                    console.log(`[${screenId}] TwitCasting API recovered (status ${status}${apiState.suppressedForLog ? `, suppressed ${apiState.suppressedForLog} logs` : ''})`);
                }
                movie = Array.isArray(data?.movies) ? data.movies[0] : null;
            }
        }

        if (movie) {
            const isLiveFlag = movie.status === 'live' || movie.is_live === true;
            const movieId = normalizeMovieId(movie.id);
            let startedOk = true;
            if (movie.started_at) {
                const started = new Date(movie.started_at).getTime();
                const now = Date.now();
                const ageMs = now - started;
                const maxAcceptMs = (MAX_AGE_HOURS || 24) * 60 * 60 * 1000;
                if (isNaN(started) || ageMs > maxAcceptMs) {
                    startedOk = false;
                    console.warn(`[${screenId}] movie.started_at too old or invalid: ${movie.started_at}`);
                }
            }

            if (isLiveFlag && startedOk && movieId) {
                // API 経路が公開ライブを確定した時点で、古いブラウザキャッシュ（例: 以前の private）を破棄する
                lastPrivateResult.delete(screenId);
                const observedTitle = movie.title || 'タイトル不明';
                console.log(
                  `[${screenId}] Polling Result: 🟢 Live (ID: ${movieId}, Title: "${observedTitle}", status=${movie.status}, is_live=${movie.is_live})`
                );

                if (movieId !== prevLiveId) {
                    currentLiveId = movieId;
                    lastLiveStatus.set(screenId, currentLiveId);
                    console.log(`🔴 Live started! movie_id: ${currentLiveId}`);

                    const notifyTitle = '【ツイキャス】ライブ開始';
                    const notifyBody  = observedTitle;

                    console.log(`[Notify Preview] screenId=${screenId}, movieId=${currentLiveId}, title="${notifyTitle}", body="${notifyBody}"`);

                    // ツイキャスのサムネは http 配信だが、CSP(img-src) は https のみ許可する。
                    // imagegw*.twitcasting.tv は https 対応済みのため、保存前に正規化する。
                    let thumbUrl = movie.large_thumbnail || movie.thumbnail || null;
                    if (thumbUrl && /^http:\/\/(?:[\w-]+\.)*twitcasting\.tv\//i.test(thumbUrl)) {
                        thumbUrl = 'https://' + thumbUrl.slice(7);
                    }
                    try {
                        // API v2 の movie.created は配信開始の UNIX 秒
                        const liveStartedAt = movie.created ? Number(movie.created) * 1000 : (movie.started_at || null);
                        await module.exports.sendNotify(screenId, currentLiveId, notifyTitle, notifyBody, thumbUrl, liveStartedAt);
                    } catch (e) {
                        console.error(`[${screenId}] sendNotify error:`, e && (e.stack || e.message) ? (e.stack || e.message) : e);
                    }
                    module.exports.syncEventToSchedule(screenId, currentLiveId, observedTitle, thumbUrl)
                        .catch(e => console.error(`[${screenId}] syncEventToSchedule error:`, e.message));
                } else {
                    lastLiveStatus.set(screenId, movieId);
                }
                return movieId;
            } else {
                console.log(`[${screenId}] API returned movie but not confirmed live (status=${movie.status}, is_live=${movie.is_live}, started_ok=${startedOk})`);
            }
        } else if (!apiFailed) {
            console.log(`[${screenId}] API returned no movies`);
        }

        // ブラウザチェック（private 判定＋API 失敗中の公開ライブつなぎ判定）は 60 秒間引き。
        // 失敗時は最低60秒〜300秒上限のバックオフに入り、失敗・バックオフ中はキャッシュを流用しない。
        let browserResult = null;
        let browserRan = false;
        let browserFailed = false;
        const now = Date.now();
        const existingBrowserState = getBrowserErrorState(screenId);
        const lastCheckAt = lastPrivateCheckAt.get(screenId);
        const checkDue = PRIVATE_CHECK_INTERVAL_MS <= 0 || lastCheckAt === undefined || (now - lastCheckAt) >= PRIVATE_CHECK_INTERVAL_MS;
        if (existingBrowserState && now < existingBrowserState.nextCheckAt) {
            browserFailed = true;
            existingBrowserState.shouldLog = false;
        } else if (checkDue) {
            try {
                const rawResult = await module.exports.checkPrivateLive(screenId); // テストで差し替えられるよう exports 経由
                browserResult = normalizeBrowserCheckResult(rawResult);
                browserRan = true;
                lastPrivateResult.set(screenId, browserResult);
                const bState = noteBrowserCheckResult(screenId, true, Date.now(), browserErrorState);
                if (bState.recovered) {
                    console.log(`[${screenId}] TwitCasting browser check recovered${bState.suppressedForLog ? ` (suppressed ${bState.suppressedForLog} logs)` : ''}`);
                }
            } catch (e) {
                browserFailed = true;
                const bState = noteBrowserCheckResult(screenId, false, Date.now(), browserErrorState, shortErrorReason(e));
                if (bState.shouldLog) {
                    console.warn(`[${screenId}] ${describeBrowserError(bState)}`);
                }
            } finally {
                // 失敗時も間引きを効かせる。更新しないと障害時に 5 秒ループの
                // たびにブラウザチェックを再実行し、接続試行が増え続ける。
                lastPrivateCheckAt.set(screenId, Date.now());
            }
        } else {
            browserResult = normalizeBrowserCheckResult(lastPrivateResult.get(screenId));
        }

        if (browserResult && browserResult.status === 'private') {
            console.log(`[${screenId}] Polling Result: 🔒 Private Live detected (via Puppeteer)`);
            if (prevLiveId !== 'private') {
                currentLiveId = 'private';
                lastLiveStatus.set(screenId, 'private');
                console.log('🔒 プライベートライブ中！');

                const notifyTitle = '【ツイキャス】プライベートライブ';
                const notifyBody  = '(合言葉あり)';

                console.log(`[Notify Preview] screenId=${screenId}, movieId=private, title="${notifyTitle}", body="${notifyBody}"`);

                try {
                    await module.exports.sendNotify(screenId, 'private', notifyTitle, notifyBody);
                } catch (e) {
                    console.error(`[${screenId}] sendNotify error:`, e && (e.stack || e.message) ? (e.stack || e.message) : e);
                }
                module.exports.syncEventToSchedule(screenId, 'private', '(プライベートライブ)', null)
                    .catch(e => console.error(`[${screenId}] syncEventToSchedule error:`, e.message));
            }
            return 'private';
        }

        // 公開ライブのブラウザ検知は API 失敗中（当該サイクル失敗・バックオフ中）のみ使う。
        // API 正常時は API 経路が正のためブラウザ側で通知しない（競合回避）。
        if (apiFailed && browserResult && browserResult.status === 'public') {
            const movieId = browserResult.movieId;
            const observedTitle = browserResult.title || 'タイトル不明';
            const thumbUrl = browserResult.thumbnailUrl || null;
            if (movieId === prevLiveId) {
                lastLiveStatus.set(screenId, movieId);
                return movieId;
            }
            if (browserRan) {
                console.log(`[${screenId}] Polling Result: 🟢 Live (ID: ${movieId}, Title: "${observedTitle}", via Puppeteer fallback)`);
                currentLiveId = movieId;
                lastLiveStatus.set(screenId, currentLiveId);
                console.log(`🔴 Live started (fallback)! movie_id: ${currentLiveId}`);

                const notifyTitle = '【ツイキャス】ライブ開始';
                const notifyBody  = observedTitle;

                console.log(`[Notify Preview] screenId=${screenId}, movieId=${currentLiveId}, title="${notifyTitle}", body="${notifyBody}"`);

                try {
                    await module.exports.sendNotify(screenId, currentLiveId, notifyTitle, notifyBody, thumbUrl, null);
                } catch (e) {
                    console.error(`[${screenId}] sendNotify error:`, e && (e.stack || e.message) ? (e.stack || e.message) : e);
                }
                module.exports.syncEventToSchedule(screenId, currentLiveId, observedTitle, thumbUrl)
                    .catch(e => console.error(`[${screenId}] syncEventToSchedule error:`, e.message));
                return currentLiveId;
            }
            return prevLiveId;
        }

        if (browserRan) {
            if (browserResult && browserResult.status === 'unknown') {
                const reason = browserResult.reason || 'unknown';
                const uLog = noteBrowserUnknownLog(screenId, reason, Date.now());
                if (uLog.shouldLog) {
                    const suppressed = uLog.suppressedForLog ? `, suppressed ${uLog.suppressedForLog} logs` : '';
                    console.warn(`[${screenId}] TwitCasting browser check returned unknown (${reason}, url=${browserResult.pageUrl || 'unknown'}${suppressed}) — skipping public fallback notification and preserving state`);
                }
            } else {
                noteBrowserUnknownLog(screenId, null);
            }
        }

        // 終了判定:
        // - API 正常時は API が公開ライブなしを確定済み（private 終了はブラウザ失敗時を除き確定）。
        // - API 失敗中は、新規ブラウザ実行で live バッジなし（offline）を確定した場合のみ状態をクリアする。
        //   間引きキャッシュ再利用・チェック失敗・ID 不明（live バッジあり）ではクリアしない（復旧後二重通知防止）。
        const canClearOffline =
            (!apiFailed && (prevLiveId !== 'private' || !browserFailed)) ||
            (apiFailed && browserRan && (
                (browserResult && browserResult.status === 'offline') ||
                (browserResult && browserResult.status === 'not_private' && prevLiveId === 'private')
            ));

        if (canClearOffline) {
            if (prevLiveId !== null) {
                console.log(`[${screenId}] Polling Result: ⚪ Offline (No public or private live detected). previous=${prevLiveId}`);
            } else {
                console.log(`[${screenId}] Polling Result: ⚪ Offline (No public or private live detected)`);
            }
            lastLiveStatus.set(screenId, null);
        }
        return null;

    } catch (e) {
        const msg = e && (e.message || e.stack) || String(e);
        console.error(`[${screenId}] checkLiveStatus error:`, msg);
        console.log(`[${screenId}] Polling Result: ⚠️ Error occurred`);
        throw e;
    }
}

module.exports = {
    checkLiveStatus,
    startWatcher,
    sendNotify,
    checkPrivateLive,
    syncEventToSchedule,
    _test: {
        noteApiResult,
        apiBackoffDelayMs,
        getApiErrorState,
        API_BACKOFF_MAX_MS,
        API_ERROR_LOG_INTERVAL_MS,
        noteBrowserCheckResult,
        noteBrowserUnknownLog,
        browserCheckBackoffDelayMs,
        getBrowserErrorState,
        BROWSER_CHECK_MIN_BACKOFF_MS,
        BROWSER_CHECK_BACKOFF_MAX_MS,
        BROWSER_ERROR_LOG_INTERVAL_MS,
        BROWSER_TITLE_MAX_LEN,
        parseBrowserSnapshot,
        normalizeBrowserCheckResult,
        normalizeMovieId,
        extractPositiveMovieId,
        extractScreenIdFromUrl,
        extractMovieIdFromUrl,
        verifyTargetUser,
        sanitizeTitle,
        sanitizeThumbnailUrl,
        getLastLiveStatus: (screenId) => lastLiveStatus.get(screenId) ?? null,
    },
};


