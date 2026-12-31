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

// プライベートライブの Puppeteer チェックは重い（フルChromeページ読込）。
// API 監視は CHECK_INTERVAL_MS のまま、ブラウザを使う private チェックだけ間引く。
// 既定60秒に1回。環境変数 TC_PRIVATE_CHECK_MS で調整可（0でAPI同期＝従来動作）。
const PRIVATE_CHECK_INTERVAL_MS = parseInt(process.env.TC_PRIVATE_CHECK_MS || '60000', 10);
const lastPrivateCheckAt = new Map();   // screenId -> timestamp(ms)
const lastPrivateResult  = new Map();   // screenId -> boolean

const lastLiveStatus = new Map();

// API エラー時の間引き（2026-12-30）: 認証エラー（401/403）が続くと 5 秒ごとに
// 叩き続けてログが数千件に膨らんだため、指数バックオフ＋ログ抑制を入れる。
// 成功したら通常間隔へ即復帰する。429 は最低60秒、5xx/接続エラーも上限付きで伸ばす。
const API_BACKOFF_MAX_MS = 10 * 60 * 1000;
const API_ERROR_LOG_INTERVAL_MS = 60 * 60 * 1000;
const apiErrorState = new Map(); // screenId -> noteApiResult が返すエラー状態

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
        
        await retryAsync(async()=>{ 
            await page.goto(url, {waitUntil:'domcontentloaded', timeout:60000}); 
            await new Promise(r=>setTimeout(r,2000)); 
        }, 3, 500);
        
        const isPrivate = await page.$eval('.tw-empty-state-text', el=>el.textContent.includes('合言葉')).catch(()=>false);
        const isLiveBadge = await page.$eval('.tw-movie-thumbnail2-badge[data-status="live"]', ()=>true).catch(()=>false);
        
        return isPrivate && isLiveBadge;
    } catch(e) { 
        console.error(`[${screenId}] checkPrivateLive error:`, e.stack || e); 
        throw e; 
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

    let running = false;

    const loop = async () => {
        if (running) return;
        running = true;
        try {
            await checkLiveStatus(screenId);
            if (getApiErrorState(screenId)) {
                const apiMsg = dueApiErrorMessage();
                if (apiMsg) safeCall('onError', onError, apiMsg);
            } else {
                safeCall('onRecovery', onRecovery);
            }
        } catch (e) {
            const msg = e && (e.stack || e.message) ? (e.stack || e.message) : String(e);
            console.error(`[${screenId}] watcher error:`, msg);
            // 同じ回に API エラーの通知も予定されていれば、取りこぼさないよう1件にまとめる
            const apiMsg = dueApiErrorMessage();
            safeCall('onError', onError, apiMsg ? `${apiMsg}\n${msg}` : msg);
        } finally {
            running = false;
            // ループ自体は常に通常間隔（private チェックの60秒間引きを維持し、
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

    let currentLiveId = lastLiveStatus.get(screenId) || null;
    const prevLiveId = currentLiveId;
    let apiFailed = false; // API エラー中・バックオフ中（公開ライブの有無が不明）

    try{
        let movie = null;
        const existingApiState = getApiErrorState(screenId);
        if (existingApiState && Date.now() < existingApiState.nextApiAt) {
            // バックオフ中: API は呼ばず、private チェック（60秒間引き）だけ続ける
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
                // 接続エラー・認証情報未設定など。HTTP エラーと同じく間引き、private チェックは続ける。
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

            if (isLiveFlag && startedOk) {
                const observedTitle = movie.title || 'タイトル不明';
                console.log(
                  `[${screenId}] Polling Result: 🟢 Live (ID: ${movie.id}, Title: "${observedTitle}", status=${movie.status}, is_live=${movie.is_live})`
                );

                if (movie.id !== prevLiveId) {
                    currentLiveId = movie.id;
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
                        await sendNotify(screenId, currentLiveId, notifyTitle, notifyBody, thumbUrl, liveStartedAt);
                    } catch (e) {
                        console.error(`[${screenId}] sendNotify error:`, e && (e.stack || e.message) ? (e.stack || e.message) : e);
                    }
                    syncEventToSchedule(screenId, currentLiveId, observedTitle, thumbUrl)
                        .catch(e => console.error(`[${screenId}] syncEventToSchedule error:`, e.message));
                } else {
                    lastLiveStatus.set(screenId, movie.id);
                }
                return movie.id;
            } else {
                console.log(`[${screenId}] API returned movie but not confirmed live (status=${movie.status}, is_live=${movie.is_live}, started_ok=${startedOk})`);
            }
        } else if (!apiFailed) {
            console.log(`[${screenId}] API returned no movies`);
        }

        // ブラウザを使う private チェックは間引く（直近の結果を再利用）。
        let isPrivate;
        const now = Date.now();
        const sinceLast = now - (lastPrivateCheckAt.get(screenId) || 0);
        if (PRIVATE_CHECK_INTERVAL_MS <= 0 || sinceLast >= PRIVATE_CHECK_INTERVAL_MS) {
            try {
                isPrivate = await module.exports.checkPrivateLive(screenId); // テストで差し替えられるよう exports 経由
                lastPrivateResult.set(screenId, isPrivate);
            } finally {
                // 失敗時も間引きを効かせる。更新しないと障害時に 5 秒ループの
                // たびにブラウザチェックを再実行し、接続試行が増え続ける。
                lastPrivateCheckAt.set(screenId, Date.now());
            }
        } else {
            isPrivate = lastPrivateResult.get(screenId) || false;
        }
        if (isPrivate) {
            console.log(`[${screenId}] Polling Result: 🔒 Private Live detected (via Puppeteer)`);
            if (prevLiveId !== 'private') {
                currentLiveId = 'private';
                lastLiveStatus.set(screenId, 'private');
                console.log('🔒 プライベートライブ中！');

                const notifyTitle = '【ツイキャス】プライベートライブ';
                const notifyBody  = '(合言葉あり)';

                console.log(`[Notify Preview] screenId=${screenId}, movieId=private, title="${notifyTitle}", body="${notifyBody}"`);

                try {
                    await sendNotify(screenId, 'private', notifyTitle, notifyBody);
                } catch (e) {
                    console.error(`[${screenId}] sendNotify error:`, e && (e.stack || e.message) ? (e.stack || e.message) : e);
                }
                syncEventToSchedule(screenId, 'private', '(プライベートライブ)', null)
                    .catch(e => console.error(`[${screenId}] syncEventToSchedule error:`, e.message));
            }
            return 'private';
        }

        // API エラー中は公開ライブが終わったか分からないため ID を保持する
        // （消すと復旧後に同じ movie.id で重複通知する）。private の終了は上のチェックで確定できる。
        if (!apiFailed || prevLiveId === 'private') {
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

module.exports = { checkLiveStatus, startWatcher, sendNotify, checkPrivateLive, syncEventToSchedule, _test: { noteApiResult, apiBackoffDelayMs, getApiErrorState, API_BACKOFF_MAX_MS, API_ERROR_LOG_INTERVAL_MS } };


