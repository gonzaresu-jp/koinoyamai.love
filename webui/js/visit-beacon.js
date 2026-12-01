// 訪問者統計のビーコン（1 ページビューごとに 1 回だけ /api/visit へ送る）
// 送るのは「ページのパス・流入元・ホーム画面アプリとして開いたか・タッチ端末か」だけ。
// Cookie や端末 ID は使わない。ブラウザの追跡拒否（GPC / Do Not Track）が有効なら何も送らない。
// 集計方法は services/visitor-stats.js を参照。
//
// 表示速度（Core Web Vitals）も同じ条件で、ページを離れるときに 1 回だけ /api/vitals へ送る。
//   LCP（メインが表示されるまで）/ INP（操作への反応）/ CLS（表示のずれ）/ FCP / TTFB（ミリ秒。CLS は 1000 倍）
// ブラウザ標準の PerformanceObserver だけで測る（ライブラリなし）。集計は services/web-vitals.js。
(function () {
  try {
    var nav = navigator;
    if (nav.globalPrivacyControl === true || nav.doNotTrack === '1' || window.doNotTrack === '1') return;
    if (document.visibilityState === 'prerender') return;
    var standalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || nav.standalone === true;
    var touch = (nav.maxTouchPoints || 0) > 1 ? 1 : 0;

    function send(url, payload) {
      var data = JSON.stringify(payload);
      var sent = false;
      if (nav.sendBeacon) {
        try { sent = nav.sendBeacon(url, new Blob([data], { type: 'application/json' })); } catch (e) { sent = false; }
      }
      if (!sent && window.fetch) {
        fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: data,
          keepalive: true,
          credentials: 'omit'
        }).catch(function () {});
      }
    }

    send('/api/visit', { p: location.pathname, r: document.referrer || '', s: standalone ? 1 : 0, t: touch });

    // ---- 表示速度 ----
    if (typeof PerformanceObserver !== 'function') return;
    var supported = PerformanceObserver.supportedEntryTypes || [];
    var has = function (t) { return supported.indexOf(t) >= 0; };
    // 最初からバックグラウンドで開かれたページは、表示の速さを正しく測れないので LCP / FCP を送らない
    var hiddenAtStart = document.visibilityState === 'hidden';
    var v = {};

    function observe(type, cb, opts) {
      if (!has(type)) return;
      try {
        var po = new PerformanceObserver(function (list) { cb(list.getEntries()); });
        var o = { type: type, buffered: true };
        if (opts) for (var k in opts) o[k] = opts[k];
        po.observe(o);
      } catch (e) { /* 対応していないブラウザは送らないだけ */ }
    }

    try {
      var navEntry = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
      if (navEntry && navEntry.responseStart > 0) v.ttfb = Math.round(navEntry.responseStart);
    } catch (e) { /* 無視 */ }

    observe('paint', function (entries) {
      for (var i = 0; i < entries.length; i++) {
        if (entries[i].name === 'first-contentful-paint' && !hiddenAtStart) v.fcp = Math.round(entries[i].startTime);
      }
    });
    observe('largest-contentful-paint', function (entries) {
      var last = entries[entries.length - 1];
      if (last && !hiddenAtStart) v.lcp = Math.round(last.startTime);
    });
    // CLS: 入力直後を除くずれを「1 秒以内に続く・最大 5 秒」のまとまりで足し、最大のまとまりを採る
    var clsMax = 0, clsCur = 0, clsFirst = 0, clsLast = 0;
    // ずれが 1 回も起きなかったページも「0」として数える（送らないと 75 パーセンタイルが悪い方へ偏る）
    if (has('layout-shift')) v.cls = 0;
    observe('layout-shift', function (entries) {
      for (var i = 0; i < entries.length; i++) {
        var e = entries[i];
        if (e.hadRecentInput) continue;
        if (clsCur && e.startTime - clsLast < 1000 && e.startTime - clsFirst < 5000) {
          clsCur += e.value;
        } else {
          clsCur = e.value;
          clsFirst = e.startTime;
        }
        clsLast = e.startTime;
        if (clsCur > clsMax) clsMax = clsCur;
      }
      v.cls = Math.round(clsMax * 1000);
    });
    // INP: 操作（interactionId ごと）の処理時間のうち、ほぼ最悪の値（50 回ごとに 1 つ外す）。
    // event は 40ms 以上の操作しか届かないので、first-input（最初の操作。速くても必ず届く）も入れる。
    // 入れないと「速い操作だけのページ」が INP を送らず、75 パーセンタイルが悪い方へ偏る（独立レビューの指摘）
    var inter = {};
    function addInteraction(entries) {
      for (var i = 0; i < entries.length; i++) {
        var e = entries[i];
        var id = e.interactionId || (e.entryType === 'first-input' ? 'first' : 0);
        if (!id) continue;
        if (inter[id] == null || e.duration > inter[id]) inter[id] = e.duration;
      }
    }
    observe('first-input', addInteraction);
    observe('event', addInteraction, { durationThreshold: 40 });

    var sentVitals = false;
    function flush() {
      if (sentVitals) return;
      var list = [];
      for (var id in inter) list.push(inter[id]);
      if (list.length) {
        list.sort(function (a, b) { return b - a; });
        v.inp = Math.round(list[Math.min(list.length - 1, Math.floor(list.length / 50))]);
      }
      if (v.lcp == null && v.fcp == null && v.ttfb == null && v.cls == null && v.inp == null) return;
      sentVitals = true;
      v.p = location.pathname;
      v.t = touch;
      send('/api/vitals', v);
    }
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') flush();
    });
    window.addEventListener('pagehide', flush);
  } catch (e) { /* 統計の失敗でページを壊さない */ }
})();
