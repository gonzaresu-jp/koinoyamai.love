const { LiveWS } = require('bilibili-live-ws');
const axios = require('axios');
const { httpsAgent } = require('../core/http-agent');
const wbi = require('./bilibili-wbi');

let started = false;
let isLive = false;

// 再接続バックオフ（ポート数に上限のある NAT 環境への配慮）
//
// 以前は KeepLiveWS を使っていたが、切断のたびに 100ms 間隔で再接続を
// 繰り返す実装で、接続が即座に失敗する状況では毎分約 2,000 回の
// TCP 試行になり、NAT のポート割り当てを枯渇させてしまう。
//
// LiveWS ＋ 自前ラッパーで、失敗が続くほど再試行間隔を伸ばす。
// 接続できている間の検知（LIVE イベント）は従来どおり即時で、
// 再接続時には fetchLiveStatus で現在の配信状態を確認するので、
// 切断中に始まった配信も取りこぼさない。
const RECONNECT_DELAYS_MS = [5, 15, 30, 60, 120, 240, 300].map((s) => s * 1000);

// KeepLiveWS が持っていた heartbeat 監視（45 秒無応答で切断扱い）を再現する。
// これが無いと、半開きの接続に気づけず検知が止まったままになる。
const HEARTBEAT_TIMEOUT_MS = 45 * 1000;

// WS が切断中のフォールバックポーリング間隔。WS 接続中はポーリングしない
// （LIVE イベントで即時検知できるため）。切断中でも最大この間隔で
// 配信開始を検知できる。エラー時は上限付きで間隔を伸ばす。
const FALLBACK_POLL_INTERVAL_MS = 60 * 1000;
const FALLBACK_POLL_MAX_MS = 5 * 60 * 1000;
// 起動直後は WS 接続を待つため、最初のポーリングだけ短くする。
// WS が繋がっていればその回はスキップされる。
const FALLBACK_POLL_FIRST_MS = 10 * 1000;

// failures は連続失敗回数（1 から）。上限は RECONNECT_DELAYS_MS の最後の値。
function reconnectDelayMs(failures) {
  const n = Math.max(1, failures | 0);
  return RECONNECT_DELAYS_MS[Math.min(n - 1, RECONNECT_DELAYS_MS.length - 1)];
}

// フォールバックポーリングの次回間隔。成功時は通常間隔、
// 連続失敗で倍々に伸ばし上限で頭打ちにする。
function fallbackPollDelayMs(consecutiveFailures) {
  const n = Math.max(0, consecutiveFailures | 0);
  if (n === 0) return FALLBACK_POLL_INTERVAL_MS;
  return Math.min(FALLBACK_POLL_INTERVAL_MS * Math.pow(2, n - 1), FALLBACK_POLL_MAX_MS);
}

// Bilibili API 用の共通ヘッダ。弾幕 WS の認証情報取得（getDanmuInfo）は
// WBI 署名が無いと風控（code=-352）で弾かれる（2026-12-31 実測）。
// 認証なしの WS 接続も、welcome を返さず即切断される。
function apiHeaders(roomId) {
  return {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    Referer: `https://live.bilibili.com/${roomId}`,
    Origin: 'https://live.bilibili.com',
  };
}

// bilibili-wbi が期待する client 形式（client.get(url, {params})）に合わせる。
// keep-alive エージェントで接続を使い回し、新規ポート消費を抑える。
function apiClient(roomId) {
  return {
    get: (url, opts = {}) => axios.get(url, {
      ...opts,
      timeout: 10000,
      httpsAgent,
      headers: { ...apiHeaders(roomId), ...(opts.headers || {}) },
    }),
  };
}

// 風控・レート制限時は HTTP 200 のまま code が非 0（data は null）で返る。
// これを「オフライン」と扱うと、配信中に状態が反転して次の正常応答で
// 重複通知になるため、状態不明として例外にする。
async function fetchLiveStatus(roomId) {
  const url = `https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo?room_id=${roomId}`;
  const res = await axios.get(url, { timeout: 10000, httpsAgent, headers: apiHeaders(roomId) });
  const body = res?.data;
  const liveStatus = body?.data?.live_status;
  if (body?.code !== 0 || liveStatus === undefined || liveStatus === null) {
    throw new Error(`getRoomPlayInfo rejected code=${body?.code}`);
  }
  return Number(liveStatus) === 1;
}

// host_list の要素が接続先として使えるか（欠落要素から不正な URL を作らない）。
function isValidDanmuHost(h) {
  return typeof h?.host === 'string' && h.host.trim() !== ''
    && Number.isInteger(h.wss_port) && h.wss_port > 0;
}

// 弾幕 WS の接続先と認証トークンを取得する。
// hostIndex で host_list を回し、特定ホストの障害を避ける。
// token / buvid の値はログに出さない。
async function fetchDanmuInfo(roomId, hostIndex = 0) {
  const client = apiClient(roomId);
  const res = await wbi.wbiSignedGet(
    client,
    'https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo',
    { id: roomId, type: 0 },
  );
  const body = res.data || {};
  const hostList = body.data?.host_list;
  // 一部の要素だけが壊れている場合は、残りの正常な host で接続を続ける
  const hosts = Array.isArray(hostList) ? hostList.filter(isValidDanmuHost) : [];
  const token = body.data?.token;
  if (body.code !== 0 || !token) {
    throw new Error(`getDanmuInfo rejected code=${body.code}`);
  }
  if (hosts.length === 0) {
    throw new Error('getDanmuInfo returned no valid host');
  }
  const host = hosts[Math.abs(hostIndex | 0) % hosts.length];
  let buvid = null;
  try {
    buvid = await wbi.fetchBuvid3(client);
  } catch (e) {
    console.warn('[bilibili] buvid3 取得失敗、buvid なしで接続します:', e?.message || e);
  }
  return {
    address: `wss://${host.host}:${host.wss_port}/sub`,
    key: token,
    buvid: buvid || undefined,
  };
}

function startBilibiliWatcher({ roomId, onLiveStart, onError, onRecovery }) {
  if (started) {
    console.log('[bilibili] already started');
    return;
  }
  started = true;

  roomId = Number(roomId);

  console.log('[bilibili] watching room:', roomId);

  let failures = 0;
  let errorNotified = false;
  // 初回同期が済んだかどうか。初回接続時は既に配信中でも通知しない
  // （再起動時の重複通知防止）。2 回目以降の再接続で配信中になっていたら、
  // 切断中に始まった配信として onLiveStart を呼ぶ。
  let initialized = false;
  // 接続世代。fetchLiveStatus の await 中に切断・再接続が起きた場合、
  // 古い世代の非同期結果で新しい状態を上書きしないための印。
  let generation = 0;
  // WS が welcome 受信済みで接続を維持しているか。
  // フォールバックポーリングは未接続の間だけ実行する。
  let wsConnected = false;
  // WS は繋がったが配信状態の同期に失敗したか。true の間は接続中でも
  // フォールバックポーリングで同期をやり直す。放置すると、切断中に始まった
  // 配信を通知できず、切断中に終わった配信が isLive のまま残って
  // 次の LIVE イベントも無視してしまう。
  let needsSync = false;

  // 配信状態の同期を1か所に集約する（WS再接続時とフォールバック共通）。
  // 初回同期では通知せず、以降にオフライン→配信中へ変わったら通知する。
  const applyLiveStatus = (nowLive, source) => {
    if (initialized && !isLive && nowLive) {
      isLive = true;
      console.log(`livestart (detected via ${source})`);
      if (onLiveStart) onLiveStart();
    } else {
      const wasLive = isLive;
      isLive = nowLive;
      if (!initialized || wasLive !== nowLive) {
        console.log(nowLive ? 'livestart (already live)' : 'offline');
      }
    }
    initialized = true;
  };

  const notifyErrorOnce = (msg) => {
    // 失敗が続く間、状態通知は初回だけ送る（再試行のたびに送らない）
    if (!errorNotified && typeof onError === 'function') {
      errorNotified = true;
      onError(msg);
    }
  };

  const connect = async () => {
    const gen = ++generation;
    let reconnectScheduled = false;
    let watchdog = null;
    // この接続で heartbeat を受け取ったか。接続直後に即切断する
    // フラッピングでは failures をリセットせず、バックオフを伸ばす。
    let heartbeatSeen = false;

    const scheduleReconnect = () => {
      if (reconnectScheduled) return;
      reconnectScheduled = true;
      wsConnected = false;
      needsSync = false;
      failures += 1;
      const delayMs = reconnectDelayMs(failures);
      console.log(`[bilibili] disconnected, reconnecting in ${Math.round(delayMs / 1000)}s (consecutive failures: ${failures})`);
      const timer = setTimeout(connect, delayMs);
      // worker 本体では他のハンドルがプロセスを保持する。単体実行時
      // （require.main）は再接続待ちで終了しないよう unref しない。
      if (require.main !== module && timer && typeof timer.unref === 'function') timer.unref();
    };

    let danmu;
    try {
      danmu = await fetchDanmuInfo(roomId, failures);
    } catch (e) {
      if (gen !== generation) return;
      const msg = e?.message || String(e);
      console.error('[bilibili] failed to fetch danmu info:', msg);
      notifyErrorOnce(msg);
      scheduleReconnect();
      return;
    }
    if (gen !== generation) return; // 待っている間に新しい接続が始まっていたら捨てる

    // 不正な URL などで同期例外が出ると、connect() は async なので
    // unhandledRejection となり worker 全体が落ちる。必ず再接続へ戻す。
    let live;
    try {
      live = new LiveWS(roomId, {
        address: danmu.address,
        key: danmu.key,
        buvid: danmu.buvid,
        protover: 3,
      });
    } catch (e) {
      const msg = e?.message || String(e);
      console.error('[bilibili] failed to create websocket:', msg);
      notifyErrorOnce(msg);
      scheduleReconnect();
      return;
    }

    const armWatchdog = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        console.error('[bilibili] heartbeat timeout, closing connection');
        try { live.close(); } catch (_) { /* close イベント側で再接続する */ }
      }, HEARTBEAT_TIMEOUT_MS);
      if (watchdog && typeof watchdog.unref === 'function') watchdog.unref();
    };
    armWatchdog();

    // "live" here means websocket join success, not stream live start.
    live.on('live', async () => {
      wsConnected = true;
      try {
        const nowLive = await fetchLiveStatus(roomId);
        if (gen !== generation) return; // 古い接続の結果は捨てる
        needsSync = false;
        applyLiveStatus(nowLive, 'reconnect');
        if (typeof onRecovery === 'function') onRecovery();
      } catch (e) {
        console.error('[bilibili] failed to fetch initial live status:', e?.message || e);
        // 切断済みなら通常のフォールバックが動くので不要
        if (gen === generation && wsConnected) needsSync = true;
      }
    });

    // Bilibili room command when stream starts.
    live.on('LIVE', () => {
      if (gen !== generation) return;
      needsSync = false; // イベントで状態が確定した
      if (isLive) return;

      isLive = true;
      initialized = true;
      console.log('livestart');

      // ★ mainへ通知
      if (onLiveStart) onLiveStart();
    });

    // Bilibili room command when stream ends.
    live.on('PREPARING', () => {
      if (gen !== generation) return;
      needsSync = false;
      if (!isLive) return;
      isLive = false;
      console.log('offline');
    });

    live.on('heartbeat', () => {
      armWatchdog();
      // 初回 heartbeat まで接続を維持できたら「安定した接続」とみなし、
      // バックオフとエラー通知の抑制をリセットする。
      if (!heartbeatSeen) {
        heartbeatSeen = true;
        failures = 0;
        errorNotified = false;
      }
    });

    live.on('error', (err) => {
      const msg = err?.message || (err ? String(err) : 'websocket error');
      console.error('[bilibili] websocket error:', msg);
      notifyErrorOnce(msg);
    });

    live.on('close', () => {
      clearTimeout(watchdog);
      if (gen !== generation) return;
      scheduleReconnect();
    });
  };

  // WS 切断中のフォールバック: 60 秒間隔で配信状態を確認する。
  // WS 接続中はスキップするので、正常時の検知（即時）にも
  // ポート消費にも影響しない（接続直後の状態同期に失敗した場合だけ、
  // 同期できるまで接続中も続ける）。
  let pollFailures = 0;
  const scheduleFallbackPoll = (delayMs) => {
    const timer = setTimeout(fallbackPoll, delayMs);
    if (require.main !== module && timer && typeof timer.unref === 'function') timer.unref();
  };
  const fallbackPoll = async () => {
    if (wsConnected && !needsSync) {
      pollFailures = 0;
      scheduleFallbackPoll(FALLBACK_POLL_INTERVAL_MS);
      return;
    }
    try {
      const nowLive = await fetchLiveStatus(roomId);
      pollFailures = 0;
      // 待っている間に WS 側で状態が確定していたら、そちらに任せる
      if (!wsConnected || needsSync) {
        applyLiveStatus(nowLive, 'fallback poll');
        if (needsSync) {
          needsSync = false;
          if (typeof onRecovery === 'function') onRecovery();
        }
      }
      scheduleFallbackPoll(FALLBACK_POLL_INTERVAL_MS);
    } catch (e) {
      pollFailures += 1;
      console.error('[bilibili] fallback poll failed:', e?.message || e);
      scheduleFallbackPoll(fallbackPollDelayMs(pollFailures));
    }
  };
  scheduleFallbackPoll(FALLBACK_POLL_FIRST_MS);

  connect();

  console.log('[bilibili] connecting, waiting for room events...');
}

module.exports = {
  startBilibiliWatcher,
  _test: {
    reconnectDelayMs,
    RECONNECT_DELAYS_MS,
    HEARTBEAT_TIMEOUT_MS,
    fallbackPollDelayMs,
    FALLBACK_POLL_INTERVAL_MS,
    FALLBACK_POLL_MAX_MS,
    fetchDanmuInfo,
    fetchLiveStatus,
  },
};

if (require.main === module) {
  require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });

  const roomId = process.env.BILIBILI_ROOM_ID;
  if (!roomId) {
    console.error('[bilibili] BILIBILI_ROOM_ID is not set in .env');
    process.exit(1);
  }

  startBilibiliWatcher({
    roomId,
    onLiveStart: () => {
      console.log('[bilibili] onLiveStart callback called');
    }
  });

  process.on('SIGINT', () => {
    console.log('[bilibili] stopped by SIGINT');
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    console.log('[bilibili] stopped by SIGTERM');
    process.exit(0);
  });
}
