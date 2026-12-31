const { LiveWS } = require('bilibili-live-ws');
const axios = require('axios');
const { httpsAgent } = require('../core/http-agent');

let started = false;
let isLive = false;

// 再接続バックオフ（2026-12-31 DS-Lite ポート枯渇対策）
//
// 以前は KeepLiveWS を使っていたが、切断のたびに 100ms 間隔で再接続を
// 繰り返す実装で、IPv4 接続が即座に失敗する状況では毎分約 2,000 回の
// TCP 試行になり、自宅回線（transix DS-Lite、IPv4 ポート 1024 本を
// 家全体で共有）のポートを枯渇させた。
//
// LiveWS ＋ 自前ラッパーで、失敗が続くほど再試行間隔を伸ばす。
// 接続できている間の検知（LIVE イベント）は従来どおり即時で、
// 再接続時には fetchLiveStatus で現在の配信状態を確認するので、
// 切断中に始まった配信も取りこぼさない。
const RECONNECT_DELAYS_MS = [5, 15, 30, 60, 120, 240, 300].map((s) => s * 1000);

// KeepLiveWS が持っていた heartbeat 監視（45 秒無応答で切断扱い）を再現する。
// これが無いと、半開きの接続に気づけず検知が止まったままになる。
const HEARTBEAT_TIMEOUT_MS = 45 * 1000;

// failures は連続失敗回数（1 から）。上限は RECONNECT_DELAYS_MS の最後の値。
function reconnectDelayMs(failures) {
  const n = Math.max(1, failures | 0);
  return RECONNECT_DELAYS_MS[Math.min(n - 1, RECONNECT_DELAYS_MS.length - 1)];
}

async function fetchLiveStatus(roomId) {
  const url = `https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo?room_id=${roomId}`;
  const res = await axios.get(url, { timeout: 10000, httpsAgent });
  const liveStatus = Number(res?.data?.data?.live_status || 0);
  return liveStatus === 1;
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

  const connect = () => {
    const live = new LiveWS(roomId);
    let reconnectScheduled = false;
    let watchdog = null;

    const armWatchdog = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        console.error('[bilibili] heartbeat timeout, closing connection');
        try { live.close(); } catch (_) { /* close イベント側で再接続する */ }
      }, HEARTBEAT_TIMEOUT_MS);
    };
    armWatchdog();

    // "live" here means websocket join success, not stream live start.
    live.on('live', async () => {
      failures = 0;
      errorNotified = false;
      try {
        const nowLive = await fetchLiveStatus(roomId);
        isLive = nowLive;
        console.log(nowLive ? 'livestart (already live)' : 'offline');
        if (typeof onRecovery === 'function') onRecovery();
      } catch (e) {
        console.error('[bilibili] failed to fetch initial live status:', e?.message || e);
      }
    });

    // Bilibili room command when stream starts.
    live.on('LIVE', () => {
      if (isLive) return;

      isLive = true;
      console.log('livestart');

      // ★ mainへ通知
      if (onLiveStart) onLiveStart();
    });

    // Bilibili room command when stream ends.
    live.on('PREPARING', () => {
      if (!isLive) return;
      isLive = false;
      console.log('offline');
    });

    live.on('heartbeat', armWatchdog);

    live.on('error', (err) => {
      const msg = err?.message || (err ? String(err) : 'websocket error');
      console.error('[bilibili] websocket error:', msg);
      // 失敗が続く間、状態通知は初回だけ送る（再試行のたびに送らない）
      if (!errorNotified && typeof onError === 'function') {
        errorNotified = true;
        onError(msg);
      }
    });

    live.on('close', () => {
      clearTimeout(watchdog);
      if (reconnectScheduled) return;
      reconnectScheduled = true;
      failures += 1;
      const delayMs = reconnectDelayMs(failures);
      console.log(`[bilibili] disconnected, reconnecting in ${Math.round(delayMs / 1000)}s (consecutive failures: ${failures})`);
      setTimeout(connect, delayMs);
    });
  };

  connect();

  console.log('[bilibili] connected, waiting for room events...');
}

module.exports = {
  startBilibiliWatcher,
  _test: { reconnectDelayMs, RECONNECT_DELAYS_MS, HEARTBEAT_TIMEOUT_MS },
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
