(function(){
  const p = new URLSearchParams(location.search);
  let raw = (p.get('target') || '').trim();
  try { raw = decodeURIComponent(raw); } catch (_) {}
  if (!raw) { location.replace('/'); return; }

  const url = (() => {
    try { return new URL(raw, location.origin); } catch (_) { return null; }
  })();
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
    location.replace('/');
    return;
  }

  const YOUTUBE_HOSTS = Object.freeze({
    'youtube.com': 'youtube.com',
    'www.youtube.com': 'www.youtube.com',
    'm.youtube.com': 'm.youtube.com',
    'music.youtube.com': 'music.youtube.com',
    'youtu.be': 'youtu.be',
  });
  const X_HOSTS = Object.freeze({
    'x.com': 'x.com',
    'www.x.com': 'www.x.com',
    'mobile.x.com': 'mobile.x.com',
    'twitter.com': 'twitter.com',
    'www.twitter.com': 'www.twitter.com',
    'mobile.twitter.com': 'mobile.twitter.com',
  });

  const hostKey = url.hostname.toLowerCase();
  const hasOwn = Object.prototype.hasOwnProperty;
  const ytHost = hasOwn.call(YOUTUBE_HOSTS, hostKey) ? YOUTUBE_HOSTS[hostKey] : null;
  const xHost = hasOwn.call(X_HOSTS, hostKey) ? X_HOSTS[hostKey] : null;
  const isSameOrigin = url.origin === location.origin;

  if (!ytHost && !xHost && !isSameOrigin) {
    location.replace('/');
    return;
  }

  const safeProto = url.protocol === 'http:' ? 'http:' : 'https:';
  const safePath = url.pathname + url.search + url.hash;
  const safeUrl = isSameOrigin
    ? (location.origin + safePath)
    : (safeProto + '//' + (ytHost || xHost) + safePath);

  const ua = navigator.userAgent || '';
  const isAndroid = /android/i.test(ua);

  // YouTube handling
  if (ytHost) {
    let vid = null;
    if (ytHost === 'youtu.be') vid = url.pathname.replace(/^\/+/, '').split('/')[0];
    else vid = url.searchParams.get('v');
    if (isAndroid && vid && /^[A-Za-z0-9_-]{1,64}$/.test(vid)) {
      const intentUrl = `intent://watch?v=${vid}#Intent;package=com.google.android.youtube;scheme=https;end`;
      location.replace(intentUrl);
      setTimeout(() => location.replace(safeUrl), 1500);
      return;
    }
    location.replace(safeUrl);
    return;
  }

  // X / Twitter handling
  if (xHost) {
    let statusId = null;
    const statusMatch = url.pathname.match(/\/(?:i\/web\/status|status)\/(\d+)/);
    if (statusMatch) statusId = statusMatch[1];

    if (isAndroid) {
      const intentUrl = `intent://${xHost}${url.pathname}${url.search}#Intent;package=com.twitter.android;scheme=https;end`;
      location.replace(intentUrl);
      setTimeout(() => location.replace(safeUrl), 1500);
      return;
    }

    if (statusId) {
      location.replace(`twitter://status?id=${statusId}`);
      setTimeout(() => location.replace(safeUrl), 1200);
      return;
    }

    location.replace(safeUrl);
    return;
  }

  // same-origin fallback
  location.replace(safeUrl);
})();
