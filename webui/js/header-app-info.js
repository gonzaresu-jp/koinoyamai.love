/* header-app-info.js — アプリ利用時のみハンバーガーメニュー下部にバージョン情報と
   手動のアップデート確認ボタンを表示する（通常ブラウザでは非表示のまま）。
   CSP (script-src 'self' / style-src-elem 'self') 準拠のため外部ファイルとし、
   DOM 更新は textContent とクラス切替のみで行う。 */
(function () {
  "use strict";

  var FETCH_TIMEOUT_MS = 10000;

  function isAndroidApp() {
    try {
      return !!(
        typeof window !== "undefined" &&
        window.MaiApp &&
        typeof window.MaiApp.isAndroidApp === "function" &&
        window.MaiApp.isAndroidApp()
      );
    } catch (e) {
      return false;
    }
  }

  function isWindowsApp() {
    try {
      return !!(typeof window !== "undefined" && window.__WEBVIEW2_HOST__);
    } catch (e) {
      return false;
    }
  }

  function normalizeVersion(v) {
    return String(v == null ? "" : v).trim().replace(/^v/i, "");
  }

  function parseAndroidVersion() {
    var hasVersionApi = !!(window.MaiApp && typeof window.MaiApp.getAppVersion === "function");
    var versionName = "";
    var versionCode = 0;
    try {
      if (hasVersionApi) {
        var raw = window.MaiApp.getAppVersion();
        var obj = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (obj && typeof obj === "object") {
          if (typeof obj.versionName === "string") versionName = normalizeVersion(obj.versionName);
          var code = Number(obj.versionCode);
          if (Number.isFinite(code) && code > 0) versionCode = code;
        }
      }
    } catch (e) {
      /* UA フォールバックへ */
    }
    if (!versionName) {
      var m = (navigator.userAgent || "").match(/MaiApp\/v?([0-9]+(?:\.[0-9]+){1,2})/i);
      if (m) versionName = m[1];
    }
    return { hasVersionApi: hasVersionApi, versionName: versionName, versionCode: versionCode };
  }

  function compareSemver(a, b) {
    var pa = normalizeVersion(a).split(".").map(function (n) { return parseInt(n, 10) || 0; });
    var pb = normalizeVersion(b).split(".").map(function (n) { return parseInt(n, 10) || 0; });
    var len = Math.max(pa.length, pb.length);
    for (var i = 0; i < len; i++) {
      var da = pa[i] || 0;
      var db = pb[i] || 0;
      if (da !== db) return da > db ? 1 : -1;
    }
    return 0;
  }

  function fetchJsonWithTimeout(url) {
    var controller = typeof AbortController === "function" ? new AbortController() : null;
    var timer = controller
      ? window.setTimeout(function () { controller.abort(); }, FETCH_TIMEOUT_MS)
      : null;
    var opts = { cache: "no-store" };
    if (controller) opts.signal = controller.signal;
    return fetch(url, opts)
      .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .finally(function () {
        if (timer !== null) window.clearTimeout(timer);
      });
  }

  function setStatus(el, text, stateClass) {
    if (!el) return;
    el.classList.remove("is-latest", "is-update", "is-error");
    if (stateClass) el.classList.add(stateClass);
    el.textContent = text;
    el.hidden = !text;
  }

  function initAppInfo() {
    var android = isAndroidApp();
    if (android) document.documentElement.classList.add("is-android-app");
    var windows = !android && isWindowsApp();
    if (!android && !windows) return;

    var sectionLabel = document.getElementById("nav-app-info-label");
    var sectionItem = document.getElementById("nav-app-info");
    var platformLabel = document.getElementById("nav-app-platform-label");
    var versionText = document.getElementById("nav-app-version-text");
    var checkBtn = document.getElementById("btn-check-app-update");
    var statusEl = document.getElementById("nav-app-update-status");
    var updateLink = document.getElementById("nav-app-update-link");
    if (!sectionLabel || !sectionItem || !checkBtn) return;

    var androidVer = android ? parseAndroidVersion() : null;
    var winVer = windows && typeof window.__WEBVIEW2_APP_VERSION__ === "string"
      ? normalizeVersion(window.__WEBVIEW2_APP_VERSION__)
      : "";

    if (android) {
      if (platformLabel) platformLabel.textContent = "Android アプリ";
      if (versionText) {
        if (androidVer.versionName) {
          versionText.textContent = "v" + androidVer.versionName;
        } else if (!androidVer.hasVersionApi) {
          versionText.textContent = "v1.0（旧版）";
        } else {
          versionText.textContent = "不明";
        }
      }
    } else {
      if (platformLabel) platformLabel.textContent = "Windows アプリ";
      if (versionText) {
        versionText.textContent = winVer ? "v" + winVer : "デスクトップ版";
      }
    }

    sectionLabel.hidden = false;
    sectionItem.hidden = false;

    var checking = false;
    checkBtn.addEventListener("click", function () {
      if (checking) return;
      checking = true;
      checkBtn.disabled = true;
      if (updateLink) updateLink.hidden = true;
      setStatus(statusEl, "アップデートを確認しています…", "");

      if (android) {
        // ネイティブの手動更新確認ブリッジがあれば直接呼び出す（アプリ内ダウンロード対応版）
        if (window.MaiApp && typeof window.MaiApp.checkForUpdate === "function") {
          try {
            window.MaiApp.checkForUpdate();
            setStatus(statusEl, "アプリ側でアップデートを確認しています…", "");
          } catch (e) {
            setStatus(statusEl, "更新の確認に失敗しました。", "is-error");
          }
          window.setTimeout(function () {
            checking = false;
            checkBtn.disabled = false;
          }, 1500);
          return;
        }

        // Web 側フォールバック: /dl/android.json を直接照合（v1.7.5 等でも即動作）
        fetchJsonWithTimeout("/dl/android.json?t=" + Date.now())
          .then(function (feed) {
            var latestCode = Number(feed && feed.versionCode);
            var latestName = feed && typeof feed.versionName === "string"
              ? normalizeVersion(feed.versionName)
              : "";
            if (!Number.isFinite(latestCode) || latestCode <= 0 || !latestName) {
              throw new Error("invalid feed");
            }
            var hasUpdate = androidVer.versionCode > 0
              ? latestCode > androidVer.versionCode
              : (androidVer.versionName
                  ? compareSemver(latestName, androidVer.versionName) > 0
                  : !androidVer.hasVersionApi);

            if (hasUpdate) {
              setStatus(statusEl, "新しいバージョン v" + latestName + " が利用できます。", "is-update");
              if (updateLink) updateLink.hidden = false;
            } else if (!androidVer.versionCode && !androidVer.versionName) {
              setStatus(statusEl, "最新配布版は v" + latestName + " です。", "is-update");
              if (updateLink) updateLink.hidden = false;
            } else {
              var curLabel = androidVer.versionName ? "（v" + androidVer.versionName + "）" : "";
              setStatus(statusEl, "最新バージョンです" + curLabel + "。", "is-latest");
            }
          })
          .catch(function () {
            setStatus(statusEl, "更新の確認に失敗しました。時間をおいて再度お試しください。", "is-error");
          })
          .finally(function () {
            checking = false;
            checkBtn.disabled = false;
          });
        return;
      }

      // Windows アプリ
      fetchJsonWithTimeout("/dl/desktop.json?t=" + Date.now())
        .then(function (feed) {
          var latestName = feed && typeof feed.version === "string"
            ? normalizeVersion(feed.version)
            : "";
          if (!latestName) throw new Error("invalid feed");
          if (winVer) {
            if (compareSemver(latestName, winVer) > 0) {
              setStatus(statusEl, "新しいバージョン v" + latestName + " が利用できます。", "is-update");
              if (updateLink) updateLink.hidden = false;
            } else {
              setStatus(statusEl, "最新バージョンです（v" + winVer + "）。", "is-latest");
            }
          } else {
            setStatus(statusEl, "最新配布版は v" + latestName + " です。", "is-update");
            if (updateLink) updateLink.hidden = false;
          }
        })
        .catch(function () {
          setStatus(statusEl, "更新の確認に失敗しました。時間をおいて再度お試しください。", "is-error");
        })
        .finally(function () {
          checking = false;
          checkBtn.disabled = false;
        });
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initAppInfo);
  } else {
    initAppInfo();
  }
})();
