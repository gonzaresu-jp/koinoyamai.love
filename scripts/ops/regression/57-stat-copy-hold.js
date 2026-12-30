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

    const held = g.stepLongPress(down.pending, { type: "tick", pointerId: 1, x: 10, y: 20, now: 1500 });
    ok("500ms でコピー", held.action === "copy" && held.pending && held.pending.fired === true);
    const again = g.stepLongPress(held.pending, { type: "tick", pointerId: 1, x: 10, y: 20, now: 1800 });
    ok("成立後の tick は再コピーしない", again.action === "ignore");
    const upAfter = g.stepLongPress(held.pending, { type: "up", pointerId: 1, x: 10, y: 20, now: 1600 });
    ok("成立後に離しても再コピーしない", upAfter.action === "ignore" && upAfter.pending === null);

    const other = g.stepLongPress(down.pending, { type: "move", pointerId: 2, x: 99, y: 99, now: 1100 });
    ok("別の指は無視", other.action === "ignore" && other.pending === down.pending);

    const aborted = g.stepLongPress(down.pending, { type: "cancel", pointerId: 1, x: 10, y: 20, now: 1600 });
    ok("pointercancel はコピーしない", aborted.action === "cancel");

    const upLate = g.stepLongPress(down.pending, { type: "up", pointerId: 1, x: 10, y: 20, now: 1500 });
    ok("tick 前でも 500ms 保持でコピー", upLate.action === "copy");

    const ui = fs.readFileSync(path.join(projectDir, "webui", "js", "ui-misc.js"), "utf8");
    ok("クリックも同じ文言関数", ui.includes("gesture.statCopyText"));
    ok("スマホ幅だけ長押し", ui.includes("max-width: 800px") && ui.includes("stepLongPress"));
    ok("コンテキストメニューを抑止", ui.includes("contextmenu") && ui.includes("preventDefault"));

    const index = fs.readFileSync(path.join(projectDir, "webui", "pages", "index.html"), "utf8");
    const gestureTag = index.indexOf("stat-copy-gesture.min.js");
    const miscTag = index.indexOf("ui-misc.min.js");
    ok("長押し判定をコピー処理より先に読む", gestureTag > 0 && miscTag > gestureTag);

    const css = fs.readFileSync(path.join(projectDir, "webui", "top-card.css"), "utf8");
    ok("スマホ幅のコピーボタン非表示", css.includes("stat-copy-mobile-hold") && css.includes(".count-page .stat-copy-btn") && /display:\s*none/.test(css));
    ok("長押し中の選択とコールアウトを止める", css.includes("-webkit-touch-callout: none") && css.includes("user-select: none") && css.includes("touch-action: pan-y"));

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
  },
};
