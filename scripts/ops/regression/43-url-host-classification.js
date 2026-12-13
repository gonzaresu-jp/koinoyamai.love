"use strict";
// 回帰テスト [43] URL ホスト名判定（tweet-analyzer hostIs）
// 部分一致だと evil-youtube.com 等を本物と誤認する（CodeQL #58/#59）。
const path = require("path");

module.exports = {
  id: 43,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[43] URL ホスト名判定（hostIs）");
    const { hostIs } = require(path.join(projectDir, "src", "scrapers", "tweet-analyzer.js"));

    ok("youtube.com 本体", hostIs("https://www.youtube.com/watch?v=x", "youtube.com", "youtu.be") === true);
    ok("youtu.be 短縮", hostIs("https://youtu.be/x", "youtube.com", "youtu.be") === true);
    ok("サブドメイン可", hostIs("https://m.twitch.tv/foo", "twitch.tv") === true);
    ok("evil-youtube.com は不可", hostIs("https://evil-youtube.com/watch", "youtube.com") === false);
    ok("youtube.com.evil.example は不可", hostIs("https://youtube.com.evil.example/", "youtube.com") === false);
    ok("パスに含むだけは不可", hostIs("https://example.com/youtube.com", "youtube.com") === false);
    ok("クエリに含むだけは不可", hostIs("https://example.com/?u=bilibili.com", "bilibili.com") === false);
    ok("不正URLは false", hostIs("not a url", "youtube.com") === false);
    ok("大文字ホスト", hostIs("https://WWW.YouTube.COM/watch", "youtube.com") === true);
  },
};
