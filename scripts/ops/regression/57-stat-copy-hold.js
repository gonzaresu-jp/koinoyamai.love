"use strict";
// 回帰テスト [57] カウントのコピー文言とスマホ長押し判定、Wiki フッター共通化
const fs = require("fs");
const path = require("path");

function footerBlock(html) {
  const m = html.match(/<footer id="siteFooter">[\s\S]*?<\/footer>/);
  if (!m) return "";
  return m[0].replace(/Last updated [^<]*/, "Last updated DATE");
}

module.exports = {
  id: 57,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[57] カウント長押しコピーと Wiki フッター");
    const g = require(path.join(projectDir, "webui", "js", "stat-copy-gesture.js"));

    ok("HOLD_MS は 500", g.HOLD_MS === 500);
    ok("移動キャンセルは 10px", g.MOVE_CANCEL_PX === 10);
    ok("コピー文言はラベルと値", g.statCopyText(" デビューから ", " 123日 ") === "デビューから 123日");
    ok("空文言はコピーしない", g.statCopyText("  ", " ") === "");

    const down = g.stepLongPress(null, { type: "down", pointerId: 1, x: 10, y: 20, now: 1000 });
    ok("押し始めは待つ", down.action === "wait" && down.pending && down.pending.fired === false);

    const tremor = g.stepLongPress(down.pending, { type: "move", pointerId: 1, x: 20, y: 20, now: 1100 });
    ok("10px 以内の揺れは継続", tremor.action === "wait" && tremor.pending);

    const scroll = g.stepLongPress(down.pending, { type: "move", pointerId: 1, x: 21, y: 20, now: 1100 });
    ok("10px を超える移動はキャンセル", scroll.action === "cancel" && scroll.pending === null);

    const early = g.stepLongPress(down.pending, { type: "up", pointerId: 1, x: 10, y: 20, now: 1499 });
    ok("499ms で離したらコピーしない", early.action === "cancel");

    const earlyTick = g.stepLongPress(down.pending, { type: "tick", pointerId: 1, x: 10, y: 20, now: 1499 });
    ok("499ms の tick はまだ待つ", earlyTick.action === "wait" && earlyTick.pending);

    const held = g.stepLongPress(down.pending, { type: "tick", pointerId: 1, x: 10, y: 20, now: 1500 });
    ok("500ms でコピーを試みる", held.action === "copy" && held.pending && held.pending.armed === true && held.pending.fired === false);
    const upRetry = g.stepLongPress(held.pending, { type: "up", pointerId: 1, x: 10, y: 20, now: 1600 });
    ok("未成功の pointerup でコピーする", upRetry.action === "copy");
    const acked = g.stepLongPress(held.pending, { type: "copied", pointerId: 1, x: 10, y: 20, now: 1500 });
    ok("成功を記録する", acked.pending && acked.pending.fired === true && acked.action === "ignore");
    const again = g.stepLongPress(acked.pending, { type: "tick", pointerId: 1, x: 10, y: 20, now: 1800 });
    ok("成功後の tick は再コピーしない", again.action === "ignore");
    const upAfter = g.stepLongPress(acked.pending, { type: "up", pointerId: 1, x: 10, y: 20, now: 1600 });
    ok("成功後に離しても再コピーしない", upAfter.action === "ignore" && upAfter.pending === null);

    const failedView = g.buttonCopyView(false);
    const okView = g.buttonCopyView(true);
    ok("失敗時は成功表示も読み上げも出さない", failedView.copied === false && failedView.announce == null);
    ok("成功時だけ読み上げる", okView.copied === true && okView.announce === "コピーしました");

    const live = { textContent: "コピーしました" };
    let queued = null;
    g.commitLiveAnnounce(live, "コピーしました", (fn) => { queued = fn; });
    ok("同じ文言は一度空にする", live.textContent === "" && typeof queued === "function");
    queued();
    ok("空にしたあと同じ文言を入れ直す", live.textContent === "コピーしました");

    await assertHoldCopy(g, ok);

    const other = g.stepLongPress(down.pending, { type: "move", pointerId: 2, x: 99, y: 99, now: 1100 });
    ok("別の指は無視", other.action === "ignore" && other.pending === down.pending);

    const aborted = g.stepLongPress(down.pending, { type: "cancel", pointerId: 1, x: 10, y: 20, now: 1600 });
    ok("pointercancel はコピーしない", aborted.action === "cancel");

    const upLate = g.stepLongPress(down.pending, { type: "up", pointerId: 1, x: 10, y: 20, now: 1500 });
    ok("tick 前でも 500ms 保持でコピー", upLate.action === "copy");

    const ui = fs.readFileSync(path.join(projectDir, "webui", "js", "ui-misc.js"), "utf8");
    ok("クリックも同じ文言関数", ui.includes("gesture.statCopyText"));
    ok("スマホ幅だけ長押し", ui.includes("max-width: 800px") && ui.includes("createStatHoldSession"));
    ok("コンテキストメニューを抑止", ui.includes("contextmenu") && ui.includes("preventDefault"));

    const index = fs.readFileSync(path.join(projectDir, "webui", "pages", "index.html"), "utf8");
    const gestureTag = index.indexOf("stat-copy-gesture.min.js");
    const miscTag = index.indexOf("ui-misc.min.js");
    ok("長押し判定をコピー処理より先に読む", gestureTag > 0 && miscTag > gestureTag);

    const css = fs.readFileSync(path.join(projectDir, "webui", "top-card.css"), "utf8");
    const cssMin = fs.readFileSync(path.join(projectDir, "webui", "top-card.min.css"), "utf8");
    ok("スマホ幅のコピーボタンは sr-only でフォーカスできる",
      css.includes("stat-copy-mobile-hold") &&
      css.includes(".count-page .stat-copy-btn:focus-visible") &&
      css.includes("clip: rect(0, 0, 0, 0)") &&
      !/\.count-page \.stat-copy-btn\s*\{[^}]*display:\s*none/.test(css));
    ok("圧縮CSSもフォーカスでコピーボタンを出す", cssMin.includes("focus-visible") && cssMin.includes("clip:rect(0,0,0,0)"));
    ok("長押し中の選択とコールアウトを止める", css.includes("-webkit-touch-callout: none") && css.includes("user-select: none") && css.includes("touch-action: pan-y"));
    ok("成功チップはラベルの下に置く",
      css.includes("bottom: 8px") && css.includes("translateX(-50%)") &&
      (cssMin.includes("translateX(-50%)") || cssMin.includes("translate(-50%)")) &&
      cssMin.includes("is-hold-copied"));

    const wikiPage = fs.readFileSync(path.join(projectDir, "webui", "pages", "wiki.html"), "utf8");
    ok("Wiki は共通フッターを差し込む", wikiPage.includes("{{footer}}"));
    const wikiCss = fs.readFileSync(path.join(projectDir, "webui", "css", "wiki.css"), "utf8");
    ok("Wiki はフッター色を上書きしない", !wikiCss.includes("footer#siteFooter") && !wikiCss.includes("footer > p"));
    const styleCss = fs.readFileSync(path.join(projectDir, "webui", "style.css"), "utf8");
    ok("共通フッターは Wiki の明るい面",
      /footer \{[^}]*background:\s*#fdf9fb/.test(styleCss) &&
      /\.footer-site-nav \{[^}]*background:\s*#fff/.test(styleCss) &&
      /footer \.footer-links \.icon-link img\[src\$="twitter\.svg"\] \{[^}]*invert\(1\)/.test(styleCss) &&
      !styleCss.includes("rgba(52, 28, 60"));
    const recapCss = fs.readFileSync(path.join(projectDir, "webui", "css", "recap.css"), "utf8");
    ok("振り返りページ独自のフッター色をやめた", !recapCss.includes("body.recap-page footer"));
    const footerPhp = fs.readFileSync(path.join(projectDir, "webui", "footer.php"), "utf8");
    ok("共通フッターに mai-room が無い", !footerPhp.includes("mai-room"));

    const wikiHtml = fs.readFileSync(path.join(projectDir, "webui", "wiki.html"), "utf8");
    const guideHtml = fs.readFileSync(path.join(projectDir, "webui", "guide.html"), "utf8");
    const wikiFooter = footerBlock(wikiHtml);
    const guideFooter = footerBlock(guideHtml);
    ok("生成後の Wiki フッターが他ページと同じ", wikiFooter.length > 0 && wikiFooter === guideFooter);
    ok("生成フッターに mai-room が無い", !wikiFooter.includes("mai-room"));

    const styleMin = fs.readFileSync(path.join(projectDir, "webui", "style.min.css"), "utf8");
    ok("フッターアイコンは特異度で中央揃え", hasIconCenter(styleCss));
    ok("圧縮CSSのフッターアイコンも中央揃え", hasIconCenter(styleMin));
    const sp = fs.readFileSync(path.join(projectDir, "webui", "sp.css"), "utf8");
    const spMin = fs.readFileSync(path.join(projectDir, "webui", "sp.min.css"), "utf8");
    ok("sp.css の死んだコピーボタン指定を外した", !/\.stat-copy-btn\s*\{/.test(sp) && !spMin.includes(".stat-copy-btn"));

    const uiMin = fs.readFileSync(path.join(projectDir, "webui", "dist", "ui-misc.min.js"), "utf8");
    ok("圧縮JSも pointerup と touchend でコピーする", uiMin.includes("touchend") && uiMin.includes("pointerup") && uiMin.includes("createStatHoldSession"));
    const gestureMin = loadGestureMin(projectDir);
    ok("圧縮した長押し判定も読める", gestureMin && gestureMin.HOLD_MS === 500 && typeof gestureMin.createStatHoldSession === "function");
    await assertHoldCopy(gestureMin, ok);
  },
};

function hasIconCenter(css) {
  const m = css.match(/footer \.footer-links \.icon-link\s*\{[^}]*\}/);
  if (!m) return false;
  const block = m[0];
  return /display:\s*inline-flex/.test(block)
    && /align-items:\s*center/.test(block)
    && /justify-content:\s*center/.test(block);
}

function loadGestureMin(projectDir) {
  const vm = require("vm");
  const src = fs.readFileSync(path.join(projectDir, "webui", "dist", "stat-copy-gesture.min.js"), "utf8");
  const context = { console };
  vm.createContext(context);
  vm.runInContext(src, context);
  return context.StatCopyGesture;
}

async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

async function assertHoldCopy(g, ok) {
  const failed = await holdScenario(g, [false, true]);
  failed.setNow(1500);
  fireLast(failed.timers);
  await flush();
  ok("押下中の失敗では成功表示しない", failed.shown.length === 0 && failed.calls.length === 1);
  failed.setNow(1700);
  const up = await failed.session.pointerUp({ type: "up", pointerId: 1, x: 10, y: 20 });
  ok("pointerup でコピーし成功表示は一度", up.action === "copy" && up.showed === true && failed.shown.length === 1 && failed.calls.length === 2);

  const bothFail = await holdScenario(g, [false, false]);
  bothFail.setNow(1500);
  fireLast(bothFail.timers);
  await flush();
  bothFail.setNow(1700);
  const upFail = await bothFail.session.pointerUp({ type: "up", pointerId: 1, x: 10, y: 20 });
  ok("pointerup も失敗なら成功表示しない", upFail.showed === false && bothFail.shown.length === 0);

  const early = await holdScenario(g, [true]);
  early.setNow(1499);
  fireLast(early.timers);
  await flush();
  ok("早いタイマーはコピーせず待ち直す", early.calls.length === 0 && early.timers.filter((t) => !t.cleared && !t.ran).length === 1);
  early.setNow(1500);
  fireLast(early.timers);
  await flush();
  ok("待ち直したあと成功表示を出す", early.shown.length === 1);
  early.setNow(1600);
  const upDone = await early.session.pointerUp({ type: "up", pointerId: 1, x: 10, y: 20 });
  ok("成功済みの pointerup は再コピーしない", upDone.action === "ignore" && early.calls.length === 1 && early.shown.length === 1);

  const moved = await holdScenario(g, [true]);
  moved.setNow(1100);
  const cancel = moved.session.pointerMove({ pointerId: 1, x: 21, y: 20 });
  ok("10px 超の移動でセッションを止める", cancel.action === "cancel" && moved.session.isActive() === false);
  fireLast(moved.timers);
  await flush();
  ok("キャンセル後はコピーしない", moved.calls.length === 0 && moved.shown.length === 0);
}

async function holdScenario(g, writes) {
  let now = 1000;
  let writeI = 0;
  const timers = [];
  const shown = [];
  const calls = [];
  const session = g.createStatHoldSession({
    now: () => now,
    setTimeout(fn, ms) {
      const t = { fn, ms, cleared: false, ran: false };
      timers.push(t);
      return t;
    },
    clearTimeout(t) {
      if (t) t.cleared = true;
    },
    async readText() {
      return "デビューから 123日";
    },
    async write() {
      calls.push(now);
      const okWrite = writes[writeI] === true;
      writeI += 1;
      return okWrite;
    },
    onSuccess() {
      shown.push(now);
    },
  });
  session.pointerDown({ pointerId: 1, x: 10, y: 20, item: { copied: false, inflight: null } });
  return {
    session,
    timers,
    shown,
    calls,
    setNow(n) { now = n; },
  };
}

function fireLast(timers) {
  const live = timers.filter((t) => !t.cleared && !t.ran);
  const t = live[live.length - 1];
  if (!t) return;
  t.ran = true;
  t.fn();
}
