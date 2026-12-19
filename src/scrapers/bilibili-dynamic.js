/*****************************************************************
  bilibili Dynamic watcher (production grade)
  - polymer API only（WBI 署名付き・src/scrapers/bilibili-wbi.js）
  - zero-miss diff detection
  - type aware parsing
  - jitter + exponential backoff
  - keep alive
*****************************************************************/

const axios = require('axios');
const fs = require('fs');
const { signNotifyPayload } = require('../core/notify-sign');
const wbi = require('./bilibili-wbi');
const path = require('path');
// env vars は main.js 経由で既に読み込まれているが、
// 単体起動時のために明示パスで dotenv も読む
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

/* =========================================================
   設定
========================================================= */

const DEFAULT_UID = '1900434152';
const LOGS_DIR = path.join(__dirname, '..', '..', 'logs');
const STATE_FILE = path.join(LOGS_DIR, 'bilibili-state.json');

const DEFAULT_NOTIFY_CONFIG = {
  token: null,
  apiUrl: process.env.NOTIFY_API_URL || 'http://localhost:8080/api/notify',
  hmacSecret: null
};

// 30分間隔
const BASE_INTERVAL_MS = Number(process.env.BILI_DYNAMIC_INTERVAL_MS || 30 * 60 * 1000); // 30分 = 1800秒 = 1,800,000ms
const JITTER_MS = Number(process.env.BILI_DYNAMIC_JITTER_MS || 30000);
const MAX_BACKOFF_MS = Number(process.env.BILI_DYNAMIC_MAX_BACKOFF_MS || 30 * 60 * 1000);

/* =========================================================
   状態
========================================================= */

let lastId = null;
let timer = null;
let backoffMs = 0;
let notifyConfig = { ...DEFAULT_NOTIFY_CONFIG };
let uid = DEFAULT_UID;
let cookie = null;
let extraBuvid3 = null; // 設定 Cookie に buvid3 が無いとき finger/spi から補完（メモリ保持）
let onError = null;
let onRecovery = null;

if (fs.existsSync(STATE_FILE)) {
  try { lastId = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).lastId || null; }
  catch (e) { console.warn('[bilibili-dynamic] state file is invalid; starting fresh:', e.message); }
}

/* =========================================================
    axios client
========================================================= */

// 設定 Cookie に buvid3 が無ければ finger/spi で取得した値を足して送る。
// 値そのものはログに出さない（AGENTS.md §11）。
function buildCookieHeader() {
  if (!cookie) return cookie;
  if (extraBuvid3 && !/(^|;\s*)buvid3=/.test(cookie)) {
    return `${cookie}; buvid3=${extraBuvid3}`;
  }
  return cookie;
}

function createClient() {
  return axios.create({
    timeout: 10000,
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36',
      'Referer': `https://space.bilibili.com/${uid}/dynamic`,
      'Accept': 'application/json, text/plain, */*',
      'Cookie': buildCookieHeader()
    }
  });
}

/* =========================================================
    buvid3 補完（初回のみ取得・メモリ保持）
========================================================= */

async function ensureBuvid3() {
  if (!cookie || extraBuvid3) return;
  if (/(^|;\s*)buvid3=/.test(cookie)) return;

  try {
    const client = createClient();
    const b3 = await wbi.fetchBuvid3(client);
    if (b3) {
      extraBuvid3 = b3;
      console.log('[bilibili-dynamic] buvid3 を finger/spi から取得し Cookie に補完します');
    } else {
      console.warn('[bilibili-dynamic] finger/spi に b_3 が無いため buvid3 補完をスキップ');
    }
  } catch (e) {
    // 補完はできなくてもポーリングは続ける（次回サイクルで再試行）
    console.warn('[bilibili-dynamic] buvid3 取得失敗:', e?.message || e);
  }
}

/* =========================================================
    polymer API fetch（WBI 署名付き）
========================================================= */

async function fetchDynamicList() {
  await ensureBuvid3();
  const client = createClient();

  const res = await wbi.wbiSignedGet(
    client,
    'https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space',
    {
      host_mid: uid
    }
  );

  if (res.data.code !== 0) {
    throw new Error(`api rejected code=${res.data.code}`);
  }

  return res.data.data?.items || [];
}

/* =========================================================
   dynamic parser（型別）
========================================================= */

function parseDynamic(item) {
  const author = item.modules?.module_author;
  const dynamic = item.modules?.module_dynamic;

  const id = item.id_str;
  const ts = author?.pub_ts;
  const time = new Date(ts * 1000).toLocaleString();

  let text = '';

  if (!dynamic) return null;

  // 動画投稿
  if (dynamic.major?.archive) {
    text = `[動画] ${dynamic.major.archive.title}`;
  }
  // 最新のOpusフォーマット（画像・テキスト統合）
  else if (dynamic.major?.type === 'MAJOR_TYPE_OPUS') {
    text = dynamic.major.opus?.summary?.text || dynamic.desc?.text || '[投稿]';
  }
  // 画像投稿
  else if (dynamic.major?.draw) {
    text = `[画像] ${dynamic.desc?.text || ''}`;
  }
  // 通常テキスト
  else if (dynamic.desc?.text) {
    text = dynamic.desc.text;
  }
  // 転送
  else if (dynamic.major?.type === 'MAJOR_TYPE_FORWARD') {
    text = `[転送] ${dynamic.desc?.text || ''}`;
  }
  // ライブ配信開始
  else if (dynamic.major?.type === 'MAJOR_TYPE_LIVE_RCMD') {
    const liveTitle = dynamic.major.live_rcmd?.content?.live_play_info?.title || '';
    text = `[ライブ開始] ${liveTitle}`;
  }
  // 記事
  else if (dynamic.major?.type === 'MAJOR_TYPE_ARTICLE') {
    text = `[記事] ${dynamic.major.article?.title || ''}`;
  }
  // その他の形式のフォールバック
  else {
    text = dynamic.desc?.text || '[新しい投稿がありました]';
  }

  return {
    id,
    time,
    text: text.slice(0, 200),
    url: id ? `https://t.bilibili.com/${id}` : null
  };
}

/* =========================================================
   差分検出（全件方式 ← ここが最重要）
========================================================= */

function extractNewItems(list) {
  // ===== 初回起動時 =====
  if (!lastId) {
    const first = list[0];
    lastId = first?.id_str || null;

    // ★ ここ追加（最新投稿をログ出力）
    const parsed = parseDynamic(first);
    if (parsed) {
      console.log('[init]');
      console.log(`latest: ${parsed.time} | ${parsed.id}`);
      console.log(parsed.text);
    }

    return [];
  }

  // ===== 通常差分 =====
  const newItems = [];

  for (const item of list) {
    if (item.id_str === lastId) break;
    newItems.push(item);
  }

  // lastId はここでは進めない。呼び出し側が通知に成功した投稿ごとに進めて保存する
  // （途中で失敗したとき、送信済みの投稿を再通知しないため）。
  return newItems.reverse();
}

/* =========================================================
   メイン処理
========================================================= */

async function fetchDynamic() {
  // 最後に保存済みの lastId。例外時はここまで戻す（保存済みの進捗は捨てない）
  let savedLastId = lastId;
  try {
    const list = await fetchDynamicList();

    if (!list.length) {
      console.log('[dynamic] empty');
      backoffMs = 0;
      if (typeof onRecovery === 'function') onRecovery();
      return;
    }

    const newItems = extractNewItems(list);

    if (!newItems.length) {
      console.log('[no change]');
      if (!savedLastId && lastId) { saveState(); savedLastId = lastId; }
      backoffMs = 0;
      if (typeof onRecovery === 'function') onRecovery();
      return;
    }

    console.log(`🔥 NEW POSTS: ${newItems.length}`);

    for (const item of newItems) {
      const parsed = parseDynamic(item);
      if (parsed) {
        console.log(`${parsed.time} | ${parsed.id}`);
        console.log(parsed.text);
      }

      if (parsed && notifyConfig?.apiUrl && notifyConfig?.token) {
        const ok = await sendNotify(parsed);
        // 失敗した投稿以降は次回に再試行する。onError とバックオフは catch 側で行う
        if (!ok) throw new Error(`notify failed for ${item.id_str}`);
      }
      // 通知に成功（または通知対象外）した投稿まで lastId を進めて保存する
      lastId = item.id_str;
      saveState();
      savedLastId = lastId;
    }

    backoffMs = 0;
    if (typeof onRecovery === 'function') onRecovery();

  } catch (e) {
    lastId = savedLastId;
    const status = e.response?.status;

    const retriable =
      status === 429 ||
      status === 403 ||
      status === 412 ||
      (status >= 500 && status < 600) ||
      !status;

    if (retriable) {
      backoffMs = backoffMs
        ? Math.min(backoffMs * 2, MAX_BACKOFF_MS)
        : BASE_INTERVAL_MS;
    }

    const errMsg = `[dynamic error] status=${status} ${e.message}`;
    console.error(errMsg);
    if (retriable) {
      console.log(`backoff: ${Math.round(backoffMs / 1000)}s`);
    }
    if (typeof onError === 'function') onError(errMsg);
  }
}

/* =========================================================
   util
========================================================= */

function saveState() {
  try {
    if (!fs.existsSync(LOGS_DIR)) {
      fs.mkdirSync(LOGS_DIR, { recursive: true });
    }
  } catch (_) {}
  fs.writeFileSync(
    STATE_FILE,
    JSON.stringify({ lastId }, null, 2)
  );
}

function getNextDelayMs() {
  if (backoffMs > 0) return backoffMs;

  const jitter = Math.floor((Math.random() * 2 - 1) * JITTER_MS);
  return Math.max(30000, BASE_INTERVAL_MS + jitter);
}

/* =========================================================
   notify
========================================================= */

async function sendNotify(parsed) {
  if (process.env.DISABLE_NOTIFICATIONS === '1' || process.env.DISABLE_NOTIFICATIONS === 'true') {
    console.log('[bilibili-dynamic] notify suppressed (DISABLE_NOTIFICATIONS):', parsed?.id);
    // 抑止は「成功扱い」。false/undefined を返すと状態が永遠に保存されなくなる
    return true;
  }
  const payload = {
    type: 'bilibili',
    settingKey: 'bilibili',
    data: {
      title: '【Bilibili】新規投稿',
      body: parsed?.text || '',
      url: parsed?.url || `https://space.bilibili.com/${uid}/dynamic`,
      icon: '/icon.webp'
    }
  };

  const bodyString = JSON.stringify(payload);

  const headers = {
    'Content-Type': 'application/json',
    'X-Notify-Token': notifyConfig.token || ''
  };

if (notifyConfig.hmacSecret) {
    const sig = signNotifyPayload(notifyConfig.hmacSecret, bodyString);
    if (sig) {
      headers['X-Notify-Hmac'] = sig.hmac;
      headers['X-Notify-Timestamp'] = sig.timestamp;
    }
  }

  try {
    await axios.post(notifyConfig.apiUrl, bodyString, {
      headers,
      timeout: 10000
    });
    console.log('[bilibili-dynamic] notify sent:', parsed?.id);
    return true;
  } catch (e) {
    console.error('[bilibili-dynamic] notify failed:', e?.message || e);
    return false;
  }
}

/* =========================================================
   polling loop
========================================================= */

async function runLoop() {
  await fetchDynamic();

  const delay = getNextDelayMs();
  console.log(`[next check in ${Math.round(delay / 1000)}s]`);
  timer = setTimeout(runLoop, delay);
}

function startBilibiliDynamicWatcher(config = {}) {
  uid = String(config.uid || process.env.BILI_UID || DEFAULT_UID);
  cookie = config.cookie || process.env.BILI_COOKIE || null;
  notifyConfig = { ...DEFAULT_NOTIFY_CONFIG, ...(config.notifyConfig || {}) };
  onError = typeof config.onError === 'function' ? config.onError : null;
  onRecovery = typeof config.onRecovery === 'function' ? config.onRecovery : null;

  if (!cookie) {
    console.error('[bilibili-dynamic] BILI_COOKIE 未設定。スキップします。');
    return false;
  }

  console.log('[bilibili-dynamic] watching uid:', uid);
  runLoop();
  return true;
}

function stopBilibiliDynamicWatcher() {
  if (timer) clearTimeout(timer);
  timer = null;
}

if (require.main === module) process.on('SIGINT', () => {
  if (timer) clearTimeout(timer);
  process.exit(0);
});
if (require.main === module) process.on('SIGTERM', () => {
  if (timer) clearTimeout(timer);
  process.exit(0);
});

if (require.main === module) {
  const ok = startBilibiliDynamicWatcher();
  if (!ok) process.exit(1);
}

module.exports = {
  startBilibiliDynamicWatcher,
  stopBilibiliDynamicWatcher
};

