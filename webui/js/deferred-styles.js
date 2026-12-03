/* deferred-styles.js — 非ブロック CSS の適用と装飾用 Google Fonts の遅延読み込み（CSP script-src  \self\' 対応） */
(function () {
  "use strict";

  function promoteAsyncStyles() {
    var links = document.querySelectorAll("link[data-async-style]");
    for (var i = 0; i < links.length; i++) {
      var link = links[i];
      if (link.rel !== "stylesheet") {
        link.rel = "stylesheet";
      }
    }
  }

  function loadDeferredFonts() {
    var metas = document.querySelectorAll("meta[name=\"mai-google-font\"]");
    for (var i = 0; i < metas.length; i++) {
      var href = metas[i].getAttribute("content");
      if (!href || href.indexOf("https://fonts.googleapis.com/") !== 0) continue;
      var l = document.createElement("link");
      l.rel = "stylesheet";
      l.href = href;
      document.head.appendChild(l);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", promoteAsyncStyles);
  } else {
    promoteAsyncStyles();
  }

  if (document.readyState === "complete") {
    loadDeferredFonts();
  } else {
    window.addEventListener("load", loadDeferredFonts);
  }
})();
