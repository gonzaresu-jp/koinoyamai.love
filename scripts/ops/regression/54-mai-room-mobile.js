"use strict";
// 回帰テスト [54] まいちゃんのお部屋のスマホ操作（issue #330）
// webui/mai-room/ は別リポジトリ（koinoyamai-web）の生成物なので、ここでは配る物に修正が入っているかを見る。
// 向きの計算そのもの（回る中心・画面の縦横・鏡）は、koinoyamai-web の test/orientation.test.mjs が確かめる。
const fs = require("fs");
const path = require("path");

module.exports = {
  id: 54,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[54] まいちゃんのお部屋のスマホ操作（#330）");
    const dir = path.join(projectDir, "webui", "mai-room");
    const read = (f) => fs.readFileSync(path.join(dir, f), "utf8");
    const html = read("index.html");
    const assets = fs.readdirSync(path.join(dir, "assets"));
    const js = assets.filter((f) => /^index-.*\.min\.js$/.test(f)).map((f) => read(`assets/${f}`)).join("\n");
    const css = assets.filter((f) => f.endsWith(".min.css")).map((f) => read(`assets/${f}`)).join("\n");

    const refs = [...html.matchAll(/assets\/([\w-]+\.min\.(?:js|css))/g)].map((m) => m[1]);
    ok("index.html が参照する生成物があり、使わない古い生成物が残っていない",
      refs.length >= 2 && refs.every((f) => assets.includes(f)) && assets.every((f) => refs.includes(f) || js.includes(f)), assets.join(", "));

    // 1. 長押し
    const body = (css.match(/@media \(pointer:coarse\)\{body\{([^}]*)\}/) || [])[1] || "";
    ok("スマホでは画面全体で文字の選択と長押しのメニューを止める",
      /(^|;)user-select:none/.test(body) && body.includes("-webkit-user-select:none") && body.includes("-webkit-touch-callout:none")
        && ["contextmenu", "dragstart", "selectstart"].every((n) => new RegExp(`\\[[^\\]]*[\`"']${n}[\`"'][^\\]]*\\]`).test(js)));

    // 2. 撮影。絵ができた時の処理（toBlob の中）で共有の画面を開かず、「保存」を押した時だけ開く
    const shot = (js.match(/toBlob\(([\s\S]*?),[`"']image\/png[`"']\)/) || [])[1] || "";
    ok("撮影しただけでは共有の画面を開かない（保存ボタンから開く）",
      shot.includes("mai-room_") && !/navigator\.(share|canShare)/.test(shot) && js.includes("navigator.share(") && html.includes('id="keep"'));

    // 3. 横画面
    ok("入室時に横画面へ固定し、できない機種には縦画面の間だけ案内を出す",
      /screen\.orientation\.lock\([`"']landscape[`"']\)/.test(js) && html.includes('id="turn"')
        && /@media \(orientation:landscape\)\{#turn\{display:none\}\}/.test(css)
        && JSON.parse(read("app.webmanifest")).orientation === "landscape");

    // 4. 鏡。面の向きをそろえる処理（法線の属性 _nrm を書き換える）が入っている
    ok("鏡の面の向きをそろえてから描く", /_nrm:(\w+)[\s\S]{0,700}?\b\1\.setXYZ\(/.test(js));

    // 5. 目の高さ。1.5m + ボタンの分 - しゃがんだ分だけで決まり、スマホの傾きは入らない
    ok("スマホの傾きで目の高さが変わらない", /1\.5\+this\.high-this\.low\b/.test(js) && !/\.lift\b/.test(js));
  },
};
