/* header-menu.js — ハンバーガーメニュー内の「通知・設定 / ページ一覧」タブと、
   ページ側のボタンからメニューを開く入口（data-open-menu）。全ページ共通（header.php から読み込む）。
   メニュー自体の開閉は uiController.js（wave は wave-page-fade.js）が担う。 */
(function () {
  "use strict";

  function tabs() {
    return Array.prototype.slice.call(document.querySelectorAll("#nav-menu .nav-tab"));
  }

  function selectPanel(name, moveFocus) {
    tabs().forEach(function (tab) {
      var on = tab.dataset.navPanel === name;
      tab.setAttribute("aria-selected", on ? "true" : "false");
      tab.setAttribute("tabindex", on ? "0" : "-1");
      var panel = document.getElementById(tab.getAttribute("aria-controls"));
      if (panel) panel.hidden = !on;
      if (on && moveFocus) tab.focus();
    });
    var menu = document.getElementById("nav-menu");
    if (menu) menu.scrollTop = 0;
  }

  /** メニューを開いて指定のタブを表示し、focusSelector の要素へフォーカスを移す */
  function openMenu(name, focusSelector) {
    var toggle = document.getElementById("hamburger-toggle");
    if (!toggle) return;
    selectPanel(name || "settings", false);
    if (toggle.getAttribute("aria-expanded") !== "true") toggle.click();
    var target = focusSelector ? document.querySelector(focusSelector) : null;
    if (!target) target = document.querySelector('#nav-menu .nav-tab[aria-selected="true"]');
    // メニューの visibility が切り替わってからでないとフォーカスできない
    if (target) requestAnimationFrame(function () { requestAnimationFrame(function () { target.focus(); }); });
  }
  window.maiOpenMenu = openMenu;

  // 通知の登録が無さそうな人には、購読状態の確認（uiController.js）を待たずに案内を出す。
  // 後から差し込むと表示が下へずれるため。登録済みと分かれば uiController.js が隠す。
  function revealNotifyCta() {
    var cta = document.getElementById("notify-cta");
    if (!cta) return;
    var maybeOn = !!window.MaiApp;
    try { maybeOn = maybeOn || !!localStorage.getItem("pushSubscription"); } catch (e) { /* 読めなければ未登録扱い */ }
    if (!maybeOn) cta.hidden = false;
  }
  revealNotifyCta();

  document.addEventListener("click", function (e) {
    if (!e.target || !e.target.closest) return;
    var tab = e.target.closest("#nav-menu .nav-tab");
    if (tab) { selectPanel(tab.dataset.navPanel, false); return; }

    var opener = e.target.closest("[data-open-menu]");
    if (opener) {
      openMenu(opener.getAttribute("data-open-menu"), opener.getAttribute("data-menu-focus"));
      return;
    }

    // コマンドパレット（palette.js）を読み込んでいないページでは、検索ページへ移動する
    if (e.target.closest("[data-palette-open]") && !window.__maiPaletteInit) location.href = "/archive/";
  });

  document.addEventListener("keydown", function (e) {
    var tab = e.target && e.target.closest ? e.target.closest("#nav-menu .nav-tab") : null;
    if (!tab) return;
    var list = tabs();
    var i = list.indexOf(tab);
    var next = -1;
    if (e.key === "ArrowRight") next = (i + 1) % list.length;
    else if (e.key === "ArrowLeft") next = (i - 1 + list.length) % list.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = list.length - 1;
    if (next < 0) return;
    e.preventDefault();
    selectPanel(list[next].dataset.navPanel, true);
  });
})();
