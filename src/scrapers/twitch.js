const axios = require('axios');
const fs = require('fs');
const path = require('path');
const { signNotifyPayload } = require('../core/notify-sign');
const { readJson, writeJsonAtomic } = require('../../services/atomic-json');
const { httpsAgent } = require('../core/http-agent');

const TWITCH_API = 'https://api.twitch.tv/helix';
const TWITCH_AUTH = 'https://id.twitch.tv/oauth2/token';

const STATE_FILE = path.join(__dirname, '..', '..', 'twitch_state.json');


/* ===============================
   永続状態管理
================================ */

function loadState() {
  return readJson(STATE_FILE, {});
}

function saveState(state) {
  writeJsonAtomic(STATE_FILE, state);
}


/* ===============================
   Utility
================================ */

function extractLoginFromUrl(url) {
  const u = new URL(url);
  return u.pathname.split('/').filter(Boolean)[0];
}

async function fetchAppAccessToken(clientId, clientSecret) {
  const res = await axios.post(TWITCH_AUTH, null, {
    httpsAgent,
    timeout: 10000,
    params: {
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'client_credentials',
    },
  });
  return res.data.access_token;
}

async function checkStream(broadcasterId, token, clientId) {
  const res = await axios.get(`${TWITCH_API}/streams`, {
    httpsAgent,
    timeout: 10000,
    params: { user_id: broadcasterId },
    headers: {
      'Client-Id': clientId,
      'Authorization': `Bearer ${token}`,
    },
  });
  return res.data.data[0] || null;
}

async function getBroadcasterId(login, token, clientId) {
  const res = await axios.get(`${TWITCH_API}/users`, {
    httpsAgent,
    timeout: 10000,
    params: { login },
    headers: {
      'Client-Id': clientId,
      'Authorization': `Bearer ${token}`,
    },
  });

  if (!res.data.data.length) throw new Error(`User not found: ${login}`);
  return res.data.data[0].id;
}


// エラー時バックオフ（ポート数に上限のある NAT 環境への配慮）
// 正常時は interval（2 秒）のまま。連続失敗の間だけ間隔を倍々に伸ばし、
// 上限 60 秒。成功したら即座に通常間隔へ戻る。障害中に 2 秒間隔で
// 新規接続を作り続けると、NAT のポート割り当ての回復を妨げるため。
const POLL_BACKOFF_MAX_MS = 60 * 1000;

function pollDelayMs(interval, consecutiveFailures) {
  const failures = Math.max(0, consecutiveFailures | 0);
  if (failures === 0) return interval;
  return Math.min(POLL_BACKOFF_MAX_MS, interval * Math.pow(2, failures));
}

/* ===============================
   Main
================================ */

async function startTwitchPolling(config) {
  const { twitchUrl, clientId, clientSecret, notifyConfig, scheduleConfig, interval = 10000, onError, onRecovery } = config;

  let currentToken = config.appAccessToken;
  let broadcasterId = null;

  const broadcasterLogin = extractLoginFromUrl(twitchUrl);

  const state = loadState();
  let lastStreamId = state.lastStreamId || null;

  let consecutiveFailures = 0;

  const poll = async () => {
    try {
      if (!broadcasterId) {
        if (!currentToken) currentToken = await fetchAppAccessToken(clientId, clientSecret);
        broadcasterId = await getBroadcasterId(broadcasterLogin, currentToken, clientId);
      }

      const stream = await checkStream(broadcasterId, currentToken, clientId);

      /* ===============================
         通知ロジック（IDベース）
      =============================== */

      if (stream) {
        if (stream.id !== lastStreamId) {
          console.log(`[Twitch] New stream detected: ${stream.id}`);

          lastStreamId = stream.id;
          saveState({ lastStreamId });

          if (notifyConfig?.apiUrl) {
            if (process.env.DISABLE_NOTIFICATIONS === '1' || process.env.DISABLE_NOTIFICATIONS === 'true') {
              console.log(`[Twitch] notify suppressed (DISABLE_NOTIFICATIONS): ${stream.id}`);
            } else {
              const payload = {
                type: 'twitch',
                settingKey: 'twitch',
                data: {
                  title: `${broadcasterLogin} が配信を開始しました`,
                  body: stream.title || '',
                  url: `https://www.twitch.tv/${broadcasterLogin}`,
                  icon: 'https://assets.twitch.tv/assets/favicon-32-e29e246c157142c94346.png',
                  image: stream.thumbnail_url
                    ? stream.thumbnail_url.replace('{width}', '640').replace('{height}', '360')
                    : null,
                },
              };
              const bodyString = JSON.stringify(payload);
              const sig = signNotifyPayload(notifyConfig.hmacSecret || null, bodyString);
              await axios.post(
                notifyConfig.apiUrl,
                bodyString,
                {
                  headers: {
                    'Content-Type': 'application/json',
                    'X-Notify-Token': notifyConfig.token || '',
                    ...(sig ? { 'X-Notify-Hmac': sig.hmac, 'X-Notify-Timestamp': sig.timestamp } : {}),
                  },
                  timeout: 5000,
                }
              ).catch((e) => console.error('[Twitch] notify failed:', e?.message || e));
            }
          }

          if (scheduleConfig?.apiUrl && scheduleConfig?.token) {
            const thumbUrl = stream.thumbnail_url
              ? stream.thumbnail_url.replace('{width}', '640').replace('{height}', '360')
              : null;
            try {
              await axios.post(
                scheduleConfig.apiUrl,
                {
                  title: stream.title || `${broadcasterLogin} の配信`,
                  scheduled_at: stream.started_at || new Date().toISOString(),
                  url: `https://www.twitch.tv/${broadcasterLogin}`,
                  thumbnail_url: thumbUrl,
                  platform: 'twitch',
                  external_id: `twitch_${stream.id}`
                },
                {
                  headers: { 'Content-Type': 'application/json', 'X-Notify-Token': scheduleConfig.token },
                  timeout: 10000,
                }
              );
              console.log(`[Twitch] schedule event created for stream ${stream.id}`);
            } catch (e) {
              console.warn(`[Twitch] schedule event creation failed:`, e.message);
            }
          }
        }
      }

      consecutiveFailures = 0;
      if (typeof onRecovery === 'function') onRecovery();

    } catch (e) {
      consecutiveFailures += 1;
      if (e.response?.status === 401) {
        try {
          currentToken = await fetchAppAccessToken(clientId, clientSecret);
          broadcasterId = null;
        } catch (authError) {
          console.error('[Twitch] re-authentication failed:', authError.message || authError);
          if (typeof onError === 'function') onError(authError.message);
        }
      } else {
        const msg = `[Twitch] Polling error: ${e.message}`;
        console.error(msg);
        if (typeof onError === 'function') onError(e.message);
      }
    }

    const timer = setTimeout(poll, pollDelayMs(interval, consecutiveFailures));
    if (timer && typeof timer.unref === 'function') timer.unref();
  };

  poll();
}

module.exports = { startTwitchPolling, _test: { pollDelayMs, POLL_BACKOFF_MAX_MS } };
