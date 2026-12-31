// settingsService.js - プラットフォーム設定管理（統合API対応版）
import { API, getClientId, fetchWithTimeout, mergeSettings } from './config.js';

function isAndroidApp() {
  try {
    return typeof window !== 'undefined' && window.MaiApp && typeof window.MaiApp.isAndroidApp === 'function' && window.MaiApp.isAndroidApp();
  } catch {
    return false;
  }
}

export const PLATFORM_SETTING_KEYS = [
  'twitcasting', 'youtube', 'youtubeCommunity', 'fanbox', 'twitterMain',
  'twitterSub', 'milestone', 'schedule', 'gipt', 'twitch', 'bilibili',
];

export function hasEnabledPlatformSetting(settings) {
  return PLATFORM_SETTING_KEYS.some((key) => !!settings?.[key]);
}

// =========================
// 端末の設定を書き込む処理の排他（#341）
// =========================
const SETTINGS_LOCK_NAME = 'mai-platform-settings';
const LOCK_WAIT_MS = 10000;
const LOCK_HOLD_MS = 45000;
const SAVE_TIMEOUT_MS = 15000;
let settingsLockTail = Promise.resolve();

/**
 * 通知設定を読み書きする処理を 1 つずつ実行する。
 * サーバーへは設定一式を送るため、同時に走ると古い内容で上書きし合う。
 * Web Locks があれば、ほかのタブとも順番を守る（待っても取れないときは、このタブの中だけで順番を守る）。
 * 応答が返らない処理があっても、LOCK_HOLD_MS で順番を次へ譲る。
 * 入れ子にすると自分自身を待って止まるので、この中から再度呼ばないこと。
 */
export function withSettingsLock(task) {
  let result = null;
  const start = () => {
    result = (async () => task())();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, LOCK_HOLD_MS);
      const release = () => { clearTimeout(timer); resolve(); };
      result.then(release, release);
    });
  };
  const turn = settingsLockTail.then(async () => {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
    if (!locks || typeof locks.request !== 'function') return start();
    const waiting = new AbortController();
    const timer = setTimeout(() => waiting.abort(), LOCK_WAIT_MS);
    try {
      await locks.request(SETTINGS_LOCK_NAME, { signal: waiting.signal }, () => {
        clearTimeout(timer);
        return start();
      });
    } catch (e) {
      if (result) return;
      console.warn('[settings] タブ間ロックを取得できないため、このタブだけで処理します', e);
      await start();
    } finally {
      clearTimeout(timer);
    }
  });
  settingsLockTail = turn;
  return turn.then(() => result);
}

const SW_READY_MS = 5000;

/** Service Worker の準備を待つ。登録に失敗した環境では ready が永久に終わらず、排他を持ったまま止まるため上限を置く */
export function getReadyServiceWorker() {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Service Worker の準備が終わりません')), SW_READY_MS);
    navigator.serviceWorker.ready.then(
      (registration) => { clearTimeout(timer); resolve(registration); },
      (e) => { clearTimeout(timer); reject(e); }
    );
  });
}

const DEVICE_SETTINGS_WAIT_MS = 8000;
let markLoaded = null;
const deviceSettingsLoaded = new Promise((resolve) => { markLoaded = resolve; });

/** main.js が端末の設定を画面に反映し終えたら呼ぶ（失敗したときも呼ぶ） */
export function markDeviceSettingsLoaded() {
  markLoaded();
}

/** 端末の設定の反映を待つ。Service Worker が準備できない環境でも、一定時間で先へ進む */
export function waitForDeviceSettings() {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, DEVICE_SETTINGS_WAIT_MS);
    deviceSettingsLoaded.then(() => { clearTimeout(timer); resolve(); });
  });
}

export function readStoredPlatformSettings() {
  try {
    const parsed = JSON.parse(localStorage.getItem('platformSettings') || 'null');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** ほかのタブで保存された ON / OFF をボタンへ反映する（入力途中のリンク欄は触らない） */
export function applyStoredSettingsToUI() {
  const stored = readStoredPlatformSettings();
  if (!stored) return;
  const toggles = {};
  for (const key of PLATFORM_SETTING_KEYS) {
    if (key in stored) toggles[key] = stored[key];
  }
  applySettingsToUI(toggles);
}

/** リンク入力欄はトップページにしか無い。無いページでは保存済みの値を使い、空で上書きしない */
function readCustomLinks() {
  const stored = readStoredPlatformSettings()?.customLinks || {};
  const read = (key) => {
    const input = document.getElementById(`link-${key}`);
    if (input) return input.value || '';
    return typeof stored[key] === 'string' ? stored[key] : '';
  };
  return {
    youtube: read('youtube'),
    twitcasting: read('twitcasting'),
    twitch: read('twitch'),
    twitter: read('twitter'),
    other: read('other'),
  };
}

export function getPlatformSettings() {
  return {
    twitcasting: document.getElementById('toggle-twitcasting')?.classList.contains('is-on') || false,
    youtube: document.getElementById('toggle-youtube')?.classList.contains('is-on') || false,
    youtubeCommunity: document.getElementById('toggle-youtube-community')?.classList.contains('is-on') || false,
    fanbox: document.getElementById('toggle-fanbox')?.classList.contains('is-on') || false,
    twitterMain: document.getElementById('toggle-twitter-main')?.classList.contains('is-on') || false,
    twitterSub: document.getElementById('toggle-twitter-sub')?.classList.contains('is-on') || false,
    milestone: document.getElementById('toggle-milestone')?.classList.contains('is-on') || false,
    schedule: document.getElementById('toggle-schedule')?.classList.contains('is-on') || false,
    gipt: document.getElementById('toggle-gipt')?.classList.contains('is-on') || false,
    twitch: document.getElementById('toggle-twitch')?.classList.contains('is-on') || false,
    bilibili: document.getElementById('toggle-bilibili')?.classList.contains('is-on') || false,
    customLinks: readCustomLinks(),
  };
}

/** 端末の設定を保存する。必ず withSettingsLock の中で呼ぶ */
export async function savePlatformSettings({ allowLocalOnly = false } = {}) {
  if (isAndroidApp()) {
    try {
      const platformSettings = getPlatformSettings();
      const json = JSON.stringify(platformSettings);
      console.log('[Android] updateSettings', platformSettings);
      const androidClientId = window.MaiApp.getAndroidClientId && window.MaiApp.getAndroidClientId();
      if (androidClientId) {
        let serverSaved = false;
        try {
          await fetchWithTimeout('/api/android/link-user', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ clientId: androidClientId })
          }, SAVE_TIMEOUT_MS);

          // サーバー側にも設定を反映（通知ON/OFFの実体）
          const res = await fetchWithTimeout('/api/android/settings', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ clientId: androidClientId, settings: platformSettings })
          }, SAVE_TIMEOUT_MS);
          serverSaved = res.ok;
        } catch (e) {
          console.warn('[Android] link-user/settings failed', e);
          serverSaved = false;
        }
        if (!serverSaved) {
          return false;
        }
      }
      // サーバー保存成功後（または androidClientId 未設定時）にのみ端末側へ書き込む
      window.MaiApp.updateSettings(json);
      try { localStorage.setItem('platformSettings', json); } catch(e){}
      return true;
    } catch (e) {
      console.error('Android settings update failed:', e);
      return false;
    }
  }
  const clientId = getClientId();
  if (!clientId) {
    console.error('Client IDが取得できません。設定保存を中止します。');
    return false;
  }

  const platformSettings = getPlatformSettings();
  const json = JSON.stringify(platformSettings);
  console.log('プラットフォーム設定保存:', platformSettings);

  try {
    if (!('serviceWorker' in navigator)) {
      if (allowLocalOnly) {
        try { localStorage.setItem('platformSettings', json); } catch(e){}
        console.log('ServiceWorker 未対応のためローカル保存のみ完了');
        return true;
      }
      throw new Error('ServiceWorker 未対応');
    }
    const sw = await getReadyServiceWorker();
    const sub = await sw.pushManager.getSubscription();
    if (!sub) {
      if (allowLocalOnly) {
        try { localStorage.setItem('platformSettings', json); } catch(e){}
        console.log('Push 未購読のためローカル保存のみ完了');
        return true;
      }
      throw new Error('購読情報が見つかりません。通知を有効にしてください。');
    }

    const serializedSub = (typeof sub.toJSON === 'function') ? sub.toJSON() : JSON.parse(JSON.stringify(sub));

    const res = await fetchWithTimeout(API.SAVE_SETTINGS, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({
        clientId: clientId,
        subscription: serializedSub,
        settings: platformSettings
      })
    }, SAVE_TIMEOUT_MS);

    if (!res.ok) {
      const text = await res.text().catch(()=>'<no-body>');
      throw new Error(`サーバーエラー: ${res.status} ${text}`);
    }

    try { localStorage.setItem('platformSettings', json); } catch(e){}

    console.log('プラットフォーム設定保存成功');
    return true;

  } catch (e) {
    console.error('プラットフォーム設定保存失敗:', e);
    return false;
  }
}

// 🚀 統合API版：settings + name を1回で取得（オプション）
export async function fetchUserDataFromServer({ timeoutMs = 5000 } = {}) {
  try {
    const clientId = await Promise.resolve(getClientId());
    if (!clientId) {
      console.log('[fetchUserData] clientIdがないため取得をスキップ');
      return { ok: false, reason: 'no-clientId' };
    }

    const url = `/api/get-user-data?clientId=${encodeURIComponent(clientId)}`;
    const fetchOpts = {
      method: 'GET',
      headers: { 'Accept': 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store'
    };

    const res = await fetchWithTimeout(url, fetchOpts, timeoutMs);

    if (!res.ok) {
      console.warn(`[fetchUserData] HTTP status=${res.status} ${res.statusText}`);
      return { ok: false, status: res.status, statusText: res.statusText };
    }

    const data = await res.json();
    console.log('[fetchUserData] 統合データ取得成功:', data);

    return { 
      ok: true, 
      settings: data.settings || {},
      name: data.name || null,
      exists: data.exists || false
    };

  } catch (err) {
    if (err.name === 'AbortError') {
      console.error('[fetchUserData] タイムアウト/中断', err);
      return { ok: false, reason: 'timeout' };
    }
    console.error('[fetchUserData] 取得失敗', err);
    return { ok: false, reason: 'exception', error: String(err) };
  }
}

// 既存の fetchPlatformSettingsFromServer（後方互換用）
export async function fetchPlatformSettingsFromServer({ timeoutMs = 5000 } = {}) {
  try {
    const clientId = await Promise.resolve(getClientId());
    if (!clientId) {
      console.log('[fetchPlatformSettings] clientIdがないため設定取得をスキップ');
      return { ok: false, reason: 'no-clientId' };
    }

    const url = `/api/get-platform-settings?clientId=${encodeURIComponent(clientId)}`;
    const fetchOpts = {
      method: 'GET',
      headers: { 'Accept': 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store'
    };

    const res = await fetchWithTimeout(url, fetchOpts, timeoutMs);

    if (!res.ok) {
      console.warn(`[fetchPlatformSettings] HTTP status=${res.status} ${res.statusText}`);
      return { ok: false, status: res.status, statusText: res.statusText };
    }

    const ct = res.headers.get('Content-Type') || '';
    if (!ct.includes('application/json')) {
      console.warn('[fetchPlatformSettings] 応答が JSON ではありません:', ct);
      return { ok: false, reason: 'invalid-content-type', contentType: ct };
    }

    let data;
    try {
      data = await res.json();
    } catch (parseErr) {
      console.error('[fetchPlatformSettings] JSON parse error', parseErr);
      return { ok: false, reason: 'json-parse-error', error: String(parseErr) };
    }

    if (!data || typeof data !== 'object') {
      console.warn('[fetchPlatformSettings] data が期待型でない', data);
      return { ok: false, reason: 'invalid-data' };
    }

    const incoming = data.settings || data;
    if (!incoming || typeof incoming !== 'object') {
      console.warn('[fetchPlatformSettings] settings が無効', incoming);
      return { ok: false, reason: 'no-settings' };
    }

    let existing = {};
    try {
      const raw = localStorage.getItem('platformSettings');
      existing = raw ? JSON.parse(raw) : {};
    } catch (e) {
      console.warn('[fetchPlatformSettings] localStorage parse error, overwrite', e);
      existing = {};
    }

    const merged = mergeSettings(existing, incoming);
    localStorage.setItem('platformSettings', JSON.stringify(merged));
    console.log('[fetchPlatformSettings] サーバーから設定を取得しました:', merged);

    return { ok: true, settings: merged };
  } catch (err) {
    if (err.name === 'AbortError') {
      console.error('[fetchPlatformSettings] タイムアウト/中断', err);
      return { ok: false, reason: 'timeout' };
    }
    console.error('[fetchPlatformSettings] 取得失敗', err);
    return { ok: false, reason: 'exception', error: String(err) };
  }
}

export async function loadPlatformSettingsUI() {
  try {
    const raw = localStorage.getItem('platformSettings');
    if (!raw) return { ok: false, reason: 'no-local' };

    let settings;
    try { settings = JSON.parse(raw); } catch (e) {
      console.warn('[loadPlatformSettingsUI] localStorage JSON parse error', e);
      return { ok: false, reason: 'parse-error' };
    }
    if (!settings || typeof settings !== 'object') return { ok: false, reason: 'invalid-data' };

    return { ok: true, settings };
  } catch (err) {
    console.error('[loadPlatformSettingsUI] error', err);
    return { ok: false, reason: 'exception', error: String(err) };
  }
}

export function applySettingsToUI(settings) {
  if (!settings || typeof settings !== 'object') return;
  const keyMap = {
    twitcasting: 'toggle-twitcasting',
    youtube: 'toggle-youtube',
    youtubeCommunity: 'toggle-youtube-community',
    fanbox: 'toggle-fanbox',
    twitterMain: 'toggle-twitter-main',
    twitterSub: 'toggle-twitter-sub',
    milestone: 'toggle-milestone',
    schedule: 'toggle-schedule',
    gipt: 'toggle-gipt',
    twitch: 'toggle-twitch',
    bilibili: 'toggle-bilibili'
  };
  for (const [key, value] of Object.entries(settings)) {
    const btnId = keyMap[key];
    if (!btnId) continue;
    const btn = document.getElementById(btnId);
    if (!btn) continue;
    btn.classList.toggle('is-on', !!value);
    const label = (btn.textContent || btnId).split(':')[0];
    btn.textContent = `${label}: ${value ? 'ON' : 'OFF'}`;
  }

  // カスタムリンク入力欄の反映
  if (settings.customLinks) {
    const linkMap = {
      youtube: 'link-youtube',
      twitcasting: 'link-twitcasting',
      twitch: 'link-twitch',
      twitter: 'link-twitter',
      other: 'link-other'
    };
    for (const [key, fieldId] of Object.entries(linkMap)) {
      const input = document.getElementById(fieldId);
      if (input) {
        input.value = settings.customLinks[key] || '';
      }
    }
  }
}

