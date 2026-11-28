"use strict";

/**
 * 回帰テスト [20]: リンク先カスタム設定（customLinks / transformUrl）
 *
 * - services/notification.js: transformUrl のマッピング（twitterMain/twitterSub/youtubeCommunity 等）と
 *   危険スキーム拒否（制御文字含む）・非文字列テンプレート耐性・$& 特殊展開回避
 * - routes/notify.js & services/notification.js: Android (FCM) 送信経路でも transformUrl を適用していること
 * - webui/js/historyService.js: normalizePlatformName の戻り値（twitter-main/twitter-sub/youtube-community）がマッピングに含まれること
 */

const fs = require("fs");
const path = require("path");

module.exports = {
  id: 20,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[20] リンク先カスタム設定（customLinks）");

    const { transformUrl } = require(path.join(projectDir, "services/notification"));

    const settings = {
      customLinks: {
        youtube: "vnd.youtube://{url}",
        twitter: "https://vxtwitter.com/?u={url}",
        twitcasting: "twitcasting://{url}",
        twitch: "twitch://{url}",
        other: "https://open.example/?u={url}",
      },
    };

    ok("transformUrl: youtube -> youtube テンプレート適用",
      transformUrl("https://youtu.be/abc", "youtube", settings) === "vnd.youtube://https://youtu.be/abc");
    ok("transformUrl: youtubeCommunity -> youtube テンプレート適用",
      transformUrl("https://www.youtube.com/post/1", "youtubeCommunity", settings) === "vnd.youtube://https://www.youtube.com/post/1");
    ok("transformUrl: twitterMain / twitterSub -> twitter テンプレート適用",
      transformUrl("https://x.com/a/1", "twitterMain", settings) === "https://vxtwitter.com/?u=https://x.com/a/1" &&
      transformUrl("https://x.com/b/2", "twitterSub", settings) === "https://vxtwitter.com/?u=https://x.com/b/2");
    ok("transformUrl: 危険スキーム（javascript: / data:）は拒否して元URLを返す",
      transformUrl("https://example.com", "other", { customLinks: { other: "javascript:alert({url})" } }) === "https://example.com" &&
      transformUrl("https://example.com", "other", { customLinks: { other: "data:text/html,{url}" } }) === "https://example.com");
    ok("transformUrl: 制御文字入り危険スキーム（java\\tscript: / \\u0001javascript:）も拒否する",
      transformUrl("https://example.com", "other", { customLinks: { other: "java\tscript:alert({url})" } }) === "https://example.com" &&
      transformUrl("https://example.com", "other", { customLinks: { other: "\u0001javascript:alert({url})" } }) === "https://example.com");
    ok("transformUrl: テンプレートが非文字列（数値・オブジェクト等）でも例外を投げず元URLを返す",
      transformUrl("https://example.com", "youtube", { customLinks: { youtube: 12345 } }) === "https://example.com" &&
      transformUrl("https://example.com", "youtube", { customLinks: { youtube: { a: 1 } } }) === "https://example.com");
    ok("transformUrl: 元URLに $& が含まれても特殊置換展開しない",
      transformUrl("https://example.com/?q=$&", "other", settings) === "https://open.example/?u=https://example.com/?q=$&");

    const notifySrc = fs.readFileSync(path.join(projectDir, "routes/notify.js"), "utf8");
    const notifSvcSrc = fs.readFileSync(path.join(projectDir, "services/notification.js"), "utf8");
    const androidNotifyBlock = notifySrc.slice(notifySrc.indexOf("async function sendForAndroidRow"));
    const androidAdminBlock = notifSvcSrc.slice(notifSvcSrc.indexOf("async function sendForAndroidRow"));

    ok("routes/notify.js: Android FCM 送信経路でも transformUrl を適用する",
      androidNotifyBlock.includes("transformUrl(") && androidNotifyBlock.includes("sendFcmNotification(fcm, row.fcm_token, transformedData"));
    ok("services/notification.js: handleAdminNotify の Android 経路でも transformUrl を適用する",
      androidAdminBlock.includes("transformUrl(") && androidAdminBlock.includes("sendFcmNotification(fcm, row.fcm_token, transformedData"));

    const histSrc = fs.readFileSync(path.join(projectDir, "webui/js/historyService.js"), "utf8");
    ok("webui/js/historyService.js: twitter-main / twitter-sub / youtube-community がマッピングに含まれる",
      histSrc.includes("\x27twitter-main\x27: \x27twitter\x27") &&
      histSrc.includes("\x27twitter-sub\x27: \x27twitter\x27") &&
      histSrc.includes("\x27youtube-community\x27: \x27youtube\x27"));
  },
};
