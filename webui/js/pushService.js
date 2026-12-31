// pushService.js - プッシュ通知関連の機能
import { API, urlBase64ToUint8Array, getClientId, fetchWithTimeout } from './config.js';
import { getPlatformSettings, withSettingsLock, applyStoredSettingsToUI } from './settingsService.js?v=20261231a';

export async function initPush() {
  console.log('--- Push Initialization START ---');
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    throw new Error('Push Notificationに対応していません。');
  }

  const sw = await navigator.serviceWorker.ready;

  if (Notification.permission === 'default') {
    const p = await Notification.requestPermission();
    if (p !== 'granted') {
      throw new Error('ユーザーが通知を許可しませんでした');
    }
  } else if (Notification.permission === 'denied' && !window.__WEBVIEW2_HOST__) {
    throw new Error('通知が拒否されています(ブラウザ設定をご確認ください)');
  }

  const vapidResp = await fetch(API.VAPID);
  if (!vapidResp.ok) throw new Error('VAPID鍵取得失敗');
  const vapidPublicKey = (await vapidResp.text()).trim();

  const applicationServerKey = urlBase64ToUint8Array(vapidPublicKey);

  let existing = await sw.pushManager.getSubscription();
  if (existing) {
    console.log('既存購読を使用');
    return existing;
  }

  const sub = await sw.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey
  });

  await sendSubscriptionToServer(sub.toJSON ? sub.toJSON() : JSON.parse(JSON.stringify(sub)));

  try { localStorage.setItem('pushSubscription', JSON.stringify(sub.toJSON ? sub.toJSON() : JSON.parse(JSON.stringify(sub)))); } catch(e){}

  return sub;
}

/** 購読情報を登録する。設定一式も一緒に書き込むため、設定の保存と順番を守る */
export function sendSubscriptionToServer(sub) {
  return withSettingsLock(() => {
    applyStoredSettingsToUI();
    return postSubscription(sub);
  });
}

async function postSubscription(sub) {
  const clientId = getClientId();
  if (!clientId) throw new Error('Client ID missing');

  const subscriptionPayload = sub?.toJSON ? sub.toJSON() : sub;

  const platformSettings = getPlatformSettings();

  const response = await fetchWithTimeout(API.SUBSCRIBE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clientId,
      subscription: subscriptionPayload,
      settings: platformSettings
    }),
    credentials: 'same-origin'
  }, 15000);

  if (!response.ok) {
    const text = await response.text().catch(()=>'<no-body>');
    throw new Error(`subscribe API failed: ${response.status} ${text}`);
  }
}

export async function unsubscribePush() {
  console.log('--- Push Unsubscribe START ---');
  try {
    const sw = await navigator.serviceWorker.ready;
    const sub = await sw.pushManager.getSubscription();

    if (sub) {
      console.log('1. プッシュ通知を解除中...');
      await sub.unsubscribe();
      console.log('1. プッシュ通知の解除が完了しました。');
    }
    
    console.log('2. サーバーから購読情報を削除中...');
    const clientId = getClientId();
    if (clientId) {
      const response = await fetch(API.SUBSCRIBE, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId: clientId })
      });

      if (!response.ok) {
        console.warn('サーバー側の購読情報削除に失敗しました。', response.status, await response.text());
      } else {
        console.log('2. サーバーから購読情報の削除が完了しました。');
      }
    }
    
    localStorage.removeItem('pushSubscription');
    console.log('--- Push Unsubscribe SUCCESS ---');

  } catch (e) {
    console.error('プッシュ通知の購読解除に失敗しました。', e);
  }
}

/**
 * この端末へテスト通知を送る。結果は画面に出せる形で返す。
 * @returns {Promise<{ok: boolean, message: string}>}
 */
export async function sendTestToMe() {
  if (typeof window !== 'undefined' && window.MaiApp && typeof window.MaiApp.sendTestNotification === 'function') {
    // Androidアプリの場合、通知設定が有効かチェックする
    if (typeof window.MaiApp.isNotificationsEnabled === 'function' && !window.MaiApp.isNotificationsEnabled()) {
      return { ok: false, message: 'アプリの通知が OFF になっています。通知を ON にしてから送信してください。' };
    }
    window.MaiApp.sendTestNotification();
    return { ok: true, message: 'テスト通知を送信しました。届くまで少しお待ちください。' };
  }
  const clientId = getClientId();
  if (!clientId) {
    return { ok: false, message: '端末の情報を取得できませんでした。ページを再読み込みしてください。' };
  }

  try {
    const response = await fetch(API.SEND_TEST, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: clientId })
    });

    if (response.ok) {
      return { ok: true, message: 'テスト通知を送信しました。届かないときは、端末の通知設定を確認してください。' };
    }
    console.error('テスト通知の送信に失敗しました。', response.status, await response.text().catch(() => ''));
    if (response.status === 404) {
      return { ok: false, message: 'この端末の登録が見つかりません。通知を一度 OFF にして、もう一度 ON にしてください。' };
    }
    if (response.status === 429) {
      return { ok: false, message: '送信回数の上限に達しました。1 分ほど待ってからお試しください。' };
    }
    return { ok: false, message: `送信に失敗しました（エラー ${response.status}）。時間をおいてお試しください。` };
  } catch (error) {
    console.error('テスト通知送信時のネットワークエラー:', error);
    return { ok: false, message: '通信できませんでした。ネットワークを確認してください。' };
  }
}
