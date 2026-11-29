"use strict";

/**
 * 回帰テスト [22]: 実行時ページ（脱 PHP。トップ・配信アーカイブ）
 *
 * - render-pages.mjs の renderHistorySsr / renderArchiveSsr が、外部由来の文字列（通知本文・動画タイトル）を
 *   エスケープし、http(s) 以外の URL をリンクにせず、JSON-LD から <script> を脱出させないこと
 * - services/runtime-pages.js が起動後に index.html / archive.html を書き出すこと（回帰テストでは一時ディレクトリ）
 */

const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

module.exports = {
  id: 22,
  async run(ctx) {
    const { ok, sleep, projectDir, runtimePagesDir } = ctx;
    console.log("\n[22] 実行時ページ（トップ・配信アーカイブ）");

    const mod = await import(pathToFileURL(path.join(projectDir, "scripts", "build", "render-pages.mjs")).href);

    // 1. 通知履歴の初期表示
    const hist = mod.renderHistorySsr({
      logs: [
        { title: '<img src=x onerror="alert(1)">', body: "本文 & <b>", url: "javascript:alert(1)", platform: "youtube", timestamp: 1795910400 /* 2026-11-29T00:00:00Z */ },
        { title: "", body: "", url: "https://example.com/?a=1&b=2", platform: "twitch", timestamp: 0 },
      ],
    });
    ok("通知のタイトル・本文をエスケープする", hist.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;") && hist.includes("本文 &amp; &lt;b&gt;") && !hist.includes("<img src=x"));
    ok("http(s) 以外の URL はリンクにしない", !hist.includes('href="javascript:'));
    ok("http(s) の URL はリンクにし、& をエスケープする", hist.includes('href="https://example.com/?a=1&amp;b=2"'));
    ok("タイトルが空ならプラットフォーム名を出す", hist.includes(">twitch</a>"));
    ok("時刻は JST の Y/m/d H:i", hist.includes('<time class="sns-time">2026/11/29 09:00</time>'));
    ok("データが無ければ「読み込んでいます」", mod.renderHistorySsr(null).includes("履歴を読み込んでいます"));

    // 2. 配信アーカイブの初期表示
    const ar = mod.renderArchiveSsr({
      videos: [{ title: "</script><script>alert(1)</script>", url: "https://youtu.be/x", stream_date_jst: "2026-11-01 20:00:00", category: "雑談", thumbnail: "/thumbs/x.jpg" }],
    });
    ok("JSON-LD から </script> で脱出できない", !/<\/script>/i.test(ar.jsonLd) && ar.jsonLd.includes("\\u003C/script\\u003E"));
    ok("動画タイトルを本文でエスケープする", ar.body.includes("&lt;/script&gt;") && !ar.body.includes("</script>"));
    ok("データが無ければ本文も JSON-LD も空", mod.renderArchiveSsr(null).body === "" && mod.renderArchiveSsr(null).jsonLd === "");

    // 3. 起動後に実行時ページが書き出される（起動 2 秒 + 1 秒まとめ）
    let files = [];
    for (let i = 0; i < 40; i++) {
      files = ["index.html", "archive.html"].filter((f) => fs.existsSync(path.join(runtimePagesDir, f)));
      if (files.length === 2) break;
      await sleep(250);
    }
    ok("起動後に index.html / archive.html を書き出す", files.length === 2, files.join(","));
    const idx = files.includes("index.html") ? fs.readFileSync(path.join(runtimePagesDir, "index.html"), "utf8") : "";
    ok("書き出した index.html は生成物で、通知履歴の枠を持つ", idx.includes("render-pages.mjs") && idx.includes('id="logs"') && !/<\?/.test(idx));
    ok("作業ツリーの webui/index.html は書き換えない", !fs.existsSync(path.join(projectDir, "webui", "index.html")) || !fs.readFileSync(path.join(projectDir, "webui", "index.html"), "utf8").includes("render-pages.mjs"));
  },
};
