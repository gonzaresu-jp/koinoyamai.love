// 訪問者統計のビーコン（1 ページビューごとに 1 回だけ /api/visit へ送る）
// 送るのは「ページのパス・流入元・ホーム画面アプリとして開いたか・タッチ端末か」だけ。
// Cookie や端末 ID は使わない。ブラウザの追跡拒否（GPC / Do Not Track）が有効なら何も送らない。
// 集計方法は services/visitor-stats.js を参照。
(function () {
  try {
    var nav = navigator;
    if (nav.globalPrivacyControl === true || nav.doNotTrack === '1' || window.doNotTrack === '1') return;
    if (document.visibilityState === 'prerender') return;
    var standalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || nav.standalone === true;
    var data = JSON.stringify({
      p: location.pathname,
      r: document.referrer || '',
      s: standalone ? 1 : 0,
      t: (nav.maxTouchPoints || 0) > 1 ? 1 : 0
    });
    var sent = false;
    if (nav.sendBeacon) {
      try { sent = nav.sendBeacon('/api/visit', new Blob([data], { type: 'application/json' })); } catch (e) { sent = false; }
    }
    if (!sent && window.fetch) {
      fetch('/api/visit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: data,
        keepalive: true,
        credentials: 'omit'
      }).catch(function () {});
    }
  } catch (e) { /* 統計の失敗でページを壊さない */ }
})();
