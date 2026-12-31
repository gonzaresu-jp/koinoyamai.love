// service-worker.js (iOS対応版 v3.60 - 履歴Invalidate/互換メッセージ付き)

const VERSION = 'v3.76'; // キャッシュ管理用バージョン
const CACHE_NAME = `mai-notification-${VERSION}`;
const ALWAYS_OPEN_NEW_TAB = false;
const OFFLINE_URL = '/offline.html';
const NAVIGATE_REPLY_TIMEOUT_MS = 500; // 長く待つと、新しいタブを開く許可（通知タップの直後だけ有効）が切れる

// iOS対応: キャッシュ設定
const urlsToCache = [
  '/',
  './js/main.js',
  './ios-helper.js',
  OFFLINE_URL,
  '/css/offline.css',
  '/icon.ico',
  '/icon-192.webp',
  '/icon-512.webp'
];

console.log(`[SW ${VERSION}] ========== Service Worker loaded ==========`);

// 二重通知防止（同時実行を止めず、ハッシュ単位で重複排除する）
const processedNotifications = new Map();
const NOTIFICATION_CACHE_TIME = 60000; // 60秒

// ---------- 共通ユーティリティ ----------
async function broadcastMessage(message) {
  const windowClients = await self.clients.matchAll({
    type: 'window',
    includeUncontrolled: true
  });
  for (const client of windowClients) {
    client.postMessage(message);
  }
  return windowClients.length;
}

function cleanupProcessedNotifications(now) {
  const cutoff = now - NOTIFICATION_CACHE_TIME;
  for (const [hash, ts] of processedNotifications.entries()) {
    if (ts < cutoff) processedNotifications.delete(hash);
  }
}

function toSafeHttpUrl(targetUrl) {
  try {
    const parsed = new URL(String(targetUrl), self.location.origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

async function focusOrOpen(url) {
  const safeUrl = toSafeHttpUrl(url);
  if (!safeUrl) return;

  // 外部サイトは既存タブでは開けない（main.js の NAVIGATE は同一オリジンだけを受け付ける）
  if (new URL(safeUrl).origin !== self.location.origin && self.clients.openWindow) {
    await self.clients.openWindow(safeUrl);
    return;
  }

  const windowClients = await self.clients.matchAll({
    type: 'window',
    includeUncontrolled: true
  });

  // すでに開いているページなら、そのタブを前に出すだけでよい
  for (const client of windowClients) {
    if (client.url === safeUrl && await tryFocus(client)) return;
  }

  // 遷移の指示を受け取れる（main.js が動いている）タブだけを使う。
  // Wiki や入力中のフォームなど、応えないタブを前に出すだけで終わらせない
  const answers = windowClients.map((client) => ({ client, ready: canNavigate(client) }));
  for (const { client, ready } of answers) {
    if (!(await ready) || !(await tryFocus(client))) continue;
    try {
      client.postMessage({ type: 'NAVIGATE', url: safeUrl });
      return;
    } catch { /* 直前に閉じられた。次のタブか新しいタブで開く */ }
  }

  // 使えるタブが無ければ新規オープン
  if (self.clients.openWindow) {
    await self.clients.openWindow(safeUrl);
  }
}

async function tryFocus(client) {
  try {
    if (!('focus' in client)) return false;
    await client.focus();
    return true;
  } catch {
    return false;
  }
}

/** タブが NAVIGATE を受け取れるかを尋ねる。古い版や main.js の無いページは応えない */
function canNavigate(client) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const finish = (ok) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), NAVIGATE_REPLY_TIMEOUT_MS);
    channel.port1.onmessage = () => finish(true);
    try {
      client.postMessage({ type: 'NAVIGATE_PING' }, [channel.port2]);
    } catch {
      finish(false);
    }
  });
}

function safeMakeAbsoluteUrl(targetUrl) {
  return toSafeHttpUrl(targetUrl) || (self.location.origin + '/');
}

// 通知タップで開くアプリディープリンクは生成元と同じ厳密な形式のみ許可する
function isAllowedAppSchemeUrl(targetUrl) {
  if (typeof targetUrl !== 'string') return false;
  return /^x:\/\/status\?id=\d{1,32}$/.test(targetUrl)
    || /^youtube:\/\/[A-Za-z0-9_-]{1,64}$/.test(targetUrl)
    || /^intent:\/\/watch\?v=[A-Za-z0-9_-]{1,64}#Intent;package=com\.google\.android\.youtube;scheme=https;end$/.test(targetUrl)
    || /^intent:\/\/(?:x\.com|twitter\.com)\/[A-Za-z0-9_/]+#Intent;package=com\.twitter\.android;scheme=https;end$/.test(targetUrl);
}

function hostMatches(urlObj, domains) {
  const host = String(urlObj.hostname || '').toLowerCase();
  return domains.some((domain) => host === domain || host.endsWith('.' + domain));
}

/** YouTube の URL から動画 ID を取り出す（watch?v= / youtu.be / live / shorts / embed） */
function youtubeVideoId(urlObj) {
  const parts = urlObj.pathname.split('/').filter(Boolean);
  let id = null;
  if (hostMatches(urlObj, ['youtu.be'])) id = parts[0];
  else if (['live', 'shorts', 'embed'].includes(parts[0])) id = parts[1];
  else id = urlObj.searchParams.get('v');
  return id && /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : null;
}

// ---------- install & activate ----------
self.addEventListener('install', event => {
  console.log(`[SW ${VERSION}] install start (non-blocking)`);
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);

    // 1) 必須最小セット
    //    v3.73: ./index.php（削除済み・/ へ 301）と ./style.v1.9.css（存在せず 404）を外した。
    //    この 2 件のせいで addAll が毎回失敗し、critical キャッシュが 1 つも残っていなかった
    const critical = ['/', './js/main.js'];
    try {
      await cache.addAll(critical);
      console.log(`[SW ${VERSION}] cached critical assets`);
    } catch (e) {
      console.warn(`[SW ${VERSION}] cache critical failed`, e);
      // インストール継続（堅牢性優先）
    }

    // 2) 残りはベストエフォート
    const rest = urlsToCache.filter(u => !critical.includes(u));
    const promises = rest.map(async (u) => {
      try {
        const r = await fetch(u, { cache: 'no-store' });
        if (r.ok) {
          await cache.put(u, r.clone());
          return;
        }
        throw new Error('fetch failed: ' + u);
      } catch (err) {
        console.warn(`[SW ${VERSION}] noncritical cache failed`, u, err);
      }
    });
    await Promise.allSettled(promises);

    await self.skipWaiting();
    console.log(`[SW ${VERSION}] install finished (skipWaiting)`);
  })());
});

self.addEventListener('activate', event => {
  console.log(`[SW ${VERSION}] ⚡ Activating...`);
  event.waitUntil((async () => {
    // 古いキャッシュ削除
    const cacheNames = await caches.keys();
    await Promise.all(
      cacheNames.map(name => {
        if (name !== CACHE_NAME) {
          console.log(`[SW ${VERSION}] 🗑️ Deleting old cache: ${name}`);
          return caches.delete(name);
        }
      })
    );

    // ナビゲーションプリロード: SW の起動待ち（実測 ~300ms）と並行して HTML を取りに行く
    if (self.registration.navigationPreload) {
      try { await self.registration.navigationPreload.enable(); } catch (e) { /* 非対応環境は無視 */ }
    }

    await self.clients.claim();
  })());
});

// ---------- fetch (オフライン対応) ----------
// 注意点:
// - 非GETはSWが横取りしない（POST等で壊れる）
// - /api は原則ネットワーク（オフライン時のキャッシュは混乱の元）
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // 同一オリジン以外は触らない（CDN等を勝手にキャッシュしない）
  if (url.origin !== self.location.origin) return;

  // APIはネットワーク優先（失敗なら503）
  if (url.pathname.startsWith('/api/')) {
    event.respondWith((async () => {
      try {
        return await fetch(req);
      } catch {
        return new Response('', { status: 503, statusText: 'Service Unavailable' });
      }
    })());
    return;
  }

  // v3.72: 以前は JS/CSS/HTML を毎回 cache:'no-store' で取り直していたため、
  // ?v=更新日時 付きで長期キャッシュ可能なファイルまで毎回ネットワーク往復（1本 150〜500ms）していた。
  // - ?v= 付きの JS/CSS は URL が変われば中身も変わるので、SW は触らずブラウザの HTTP キャッシュに任せる
  // - それ以外（HTML・?v 無しの JS/CSS）は通常の fetch（サーバーの Cache-Control / ETag に従って再検証）
  const isScriptOrStyle =
    req.destination === 'script' ||
    req.destination === 'style' ||
    /\.(js|css)$/i.test(url.pathname);
  if (isScriptOrStyle && url.searchParams.has('v')) return;

  const isMutableTextAsset =
    isScriptOrStyle ||
    req.destination === 'document' ||
    /\.html?$/i.test(url.pathname);

  if (isMutableTextAsset) {
    event.respondWith((async () => {
      try {
        if (req.mode === 'navigate' && event.preloadResponse) {
          const preloaded = await event.preloadResponse;
          if (preloaded) return preloaded;
        }
        return await fetch(req);
      } catch (err) {
        // オフライン時のみキャッシュを使う
        try {
          const cache = await caches.open(CACHE_NAME);
          const cached = await cache.match(req);
          if (cached) return cached;
          // 保存していないページを開いたときは、真っ白な画面ではなく案内を出す
          if (req.mode === 'navigate') {
            const offline = await cache.match(OFFLINE_URL);
            if (offline) return offline;
          }
        } catch {
          // ignore
        }
        return new Response('', { status: 503, statusText: 'Service Unavailable' });
      }
    })());
    return;
  }

  // 画像は Cache First + 裏で更新（Stale-While-Revalidate）
  // → 一度見た画像は次回から即キャッシュで出る。ネットワークが生きてれば更新も走る。
  const isImage = req.destination === 'image'
    || /\.(png|jpe?g|gif|webp|avif|svg)$/i.test(url.pathname);

  if (isImage) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);

      // まずキャッシュがあれば即返す
      const cached = await cache.match(req);
      if (cached) {
        // 裏で更新（失敗しても無視）
        event.waitUntil((async () => {
          try {
            const fresh = await fetch(req);
            if (fresh && fresh.status === 200) {
              try { await cache.put(req, fresh.clone()); }
              catch (err) { console.warn(`[SW ${VERSION}] image cache update failed`, req.url, err); }
            }
          } catch {
            // ignore
          }
        })());
        return cached;
      }

      // キャッシュが無ければネットワーク→成功なら保存
      try {
        const fresh = await fetch(req);
        if (fresh && fresh.status === 200) {
          try { await cache.put(req, fresh.clone()); }
          catch (err) { console.warn(`[SW ${VERSION}] image cache write failed`, req.url, err); }
        }
        return fresh;
      } catch (err) {
        console.warn(`[SW ${VERSION}] image fetch failed`, req.url, err);
        return new Response('', { status: 503, statusText: 'Service Unavailable' });
      }
    })());
    return;
  }

  // それ以外はネットワーク優先、落ちたらキャッシュ
  event.respondWith((async () => {
    try {
      return await fetch(req);
    } catch (err) {
      console.warn(`[SW ${VERSION}] fetch failed for`, req.url, err);

      try {
        const cache = await caches.open(CACHE_NAME);
        const cached = await cache.match(req);
        if (cached) return cached;
      } catch {
        // ignore
      }

      // iconのフォールバック
      if (url.pathname.endsWith('/icon.ico') || url.pathname.endsWith('icon.ico')) {
        try {
          const cache = await caches.open(CACHE_NAME);
          const fallback = await cache.match('/icon.ico');
          if (fallback) return fallback;
        } catch {
          // ignore
        }
      }

      return new Response('', { status: 503, statusText: 'Service Unavailable' });
    }
  })());
});


// ---------- push ----------
self.addEventListener('push', event => {
  console.log(`[SW ${VERSION}] ========== PUSH EVENT RECEIVED ==========`);

  event.waitUntil((async () => {
    try {
      let data = {};
      if (event.data) {
        try {
          data = event.data.json();
        } catch (e) {
          // event.data.text() は Promise
          try {
            const textData = await event.data.text();
            data = { title: textData || '通知' };
          } catch {
            data = {};
          }
        }
      }

      // title, body, icon, image, url を抽出
      let title = '通知';
      let body = '通知内容';
      let icon = '/icon.ico';
      let image = null;
      let url = null;

      if (data?.data && typeof data.data === 'object') {
        title = data.data.title || data.type || title;
        body = data.data.body || data.data.title || body;
        icon = data.data.icon || icon;
        image = data.data.image || null;
        url = data.data.url || null;
      } else {
        title = data.title || title;
        body = data.body || body;
        icon = data.icon || icon;
        image = data.image || null;
        url = data.url || null;
      }

      const now = Date.now();
      cleanupProcessedNotifications(now);

      // 重複チェック（同一内容の通知を 60 秒間抑止する。時刻バケットは使わない）
      const notificationHash = JSON.stringify([title, body, url ?? '']);
      if (processedNotifications.has(notificationHash)) {
        console.warn(`[SW ${VERSION}] ⚠️ DUPLICATE DETECTED, ignoring`);
        return;
      }
      processedNotifications.set(notificationHash, now);

      const uniqueTag = 'mai-push-' + now;

      // iOS/各ブラウザ差異があるので、オプションは安全側に倒す
      const options = {
        body,
        icon: icon || '/icon-192.webp',
        image: image || undefined,
        data: { url, timestamp: now, notificationId: uniqueTag, raw: data },
        requireInteraction: false,
        tag: uniqueTag,
        renotify: false,
        timestamp: now,
        silent: false
        // vibrate は非対応環境が多い（特にiOS）。入れても害は少ないがログのノイズになるので外す。
      };

      await self.registration.showNotification(title, options);
      console.log(`[SW ${VERSION}] ✅ Notification shown`);

      // ★核心：履歴が更新された可能性 -> UI側へ無効化通知
      // 新main.jsは HISTORY_INVALIDATE を優先して扱える
      const sent = await broadcastMessage({
        type: 'HISTORY_INVALIDATE',
        timestamp: now,
        notification: { title, body, url }
      });
      console.log(`[SW ${VERSION}] 📢 HISTORY_INVALIDATE sent to ${sent} clients`);

      // 旧互換（既存main.js向け）
      await broadcastMessage({
        type: 'CLEAR_HISTORY_CACHE',
        timestamp: now,
        notification: { title, body, url }
      });

    } catch (err) {
      console.error(`[SW ${VERSION}] ❌ push handler failed`, err);
    }
  })());
});

// ---------- notificationclick ----------
self.addEventListener('notificationclick', event => {
  console.log(`[SW ${VERSION}] 🖱️ Notification clicked`);
  event.notification.close();

  event.waitUntil((async () => {
    const notificationData = event.notification?.data || {};
    const rawTargetUrl =
      notificationData.url ||
      (notificationData.data && notificationData.data.url) ||
      '/';
    let targetUrl = typeof rawTargetUrl === 'string' && rawTargetUrl ? rawTargetUrl : '/';

    const ua = (self.navigator && self.navigator.userAgent) ? self.navigator.userAgent : '';
    const isAndroid = /Android/i.test(ua);
    const isIOS = /iPhone|iPad|iPod/i.test(ua);
    const isPC = !isAndroid && !isIOS;

    console.log(`[SW ${VERSION}] Debug: targetUrl(pre)=${targetUrl} android=${isAndroid} ios=${isIOS}`);

    // クリック時は「確実に最新」へ寄せる（新/旧両方送る）
    await broadcastMessage({ type: 'HISTORY_INVALIDATE' });
    await broadcastMessage({ type: 'CLEAR_AND_RELOAD_HISTORY', url: targetUrl });

    // ===== 共通：まずURLを絶対化 =====
    const fullUrl = safeMakeAbsoluteUrl(targetUrl);

    // ===== PCだけ：外部リンクは別タブ =====
    if (isPC) {
      let isExternal = false;
      try {
        const u = new URL(fullUrl);
        isExternal = u.origin !== self.location.origin;
      } catch {
        isExternal = false;
      }

      if (isExternal) {
        console.log(`[SW ${VERSION}] PC external -> open new tab: ${fullUrl}`);
        if (self.clients.openWindow) await self.clients.openWindow(fullUrl);
        return;
      }
      // PC内部リンクは従来通り（既存タブ優先）
      console.log(`[SW ${VERSION}] PC internal -> focusOrOpen: ${fullUrl}`);
      await focusOrOpen(fullUrl);
      return;
    }

    // ===== Android =====
    if (isAndroid && targetUrl) {
      // 外部オリジンの配信・投稿通知は既存タブを上書きせず直接開く（PC と挙動を統一）
      let shouldOpenDirectly = false;
      try {
        const parsedTarget = new URL(targetUrl, self.location.origin);
        if ((parsedTarget.protocol === 'http:' || parsedTarget.protocol === 'https:')
          && parsedTarget.origin !== self.location.origin) {
          shouldOpenDirectly = true;
        }
      } catch { /* 不正 URL は下の focusOrOpen 側で検証する */ }

      console.log(`[SW ${VERSION}] Android: opening -> ${fullUrl}`);
      if (shouldOpenDirectly && self.clients.openWindow) await self.clients.openWindow(fullUrl);
      else await focusOrOpen(fullUrl);
      return;
    }

    // ===== iOS（アプリ起動スキームへ変換）=====
    if (isIOS && typeof targetUrl === 'string') {
      try {
        const parsedTarget = new URL(targetUrl, self.location.origin);
        if (parsedTarget.protocol === 'http:' || parsedTarget.protocol === 'https:') {
          if (hostMatches(parsedTarget, ['twitter.com', 'x.com'])) {
            const match = parsedTarget.pathname.match(/^\/[^/]+\/status\/(\d+)/);
            if (match) targetUrl = `x://status?id=${match[1]}`;
          } else if (hostMatches(parsedTarget, ['youtube.com', 'youtu.be'])) {
            const vId = youtubeVideoId(parsedTarget);
            if (vId) targetUrl = `youtube://${vId}`;
          }
        }
      } catch { /* 不正 URL は通常 URL 経路で安全側へフォールバック */ }
    }

    // ===== intent / scheme =====
    if (isAllowedAppSchemeUrl(targetUrl)) {
      console.log(`[SW ${VERSION}] Opening scheme/intent: ${targetUrl}`);
      await self.clients.openWindow(targetUrl);
      return;
    }

    // ===== その他（iOSで通常URLに落ちた場合など）=====
    console.log(`[SW ${VERSION}] Non-PC web url -> focusOrOpen: ${fullUrl}`);
    await focusOrOpen(fullUrl);
  })());
});

// ---------- message ----------
self.addEventListener('message', event => {
  console.log(`[SW ${VERSION}] 📨 Message received:`, event.data);

  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

// ---------- sync (将来拡張用) ----------
self.addEventListener('sync', event => {
  console.log(`[SW ${VERSION}] 🔄 Background sync:`, event.tag);

  if (event.tag === 'sync-notifications') {
    event.waitUntil(
      fetch('/api/history?limit=5', { cache: 'no-store' })
        .then(response => response.json())
        .then(data => {
          console.log(`[SW ${VERSION}] ✅ Synced notifications:`, data);
        })
        .catch(error => {
          console.error(`[SW ${VERSION}] ❌ Sync failed:`, error);
        })
    );
  }
});

console.log(`[SW ${VERSION}] ========== Service Worker ready ==========`);
