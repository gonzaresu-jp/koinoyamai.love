"use strict";
// 回帰テスト [2]（scripts/ops/regression-test.js のランナーから呼ばれる）
/* eslint-disable no-unused-vars */
const { spawn, spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

module.exports = {
  id: 2,
  async run(ctx) {
    const { ok, request, hmacOf, openSse, sleep, dbAll, dbRun, waitForHealth, projectDir, child, TOKEN, HMAC_SECRET, DB_NAME } = ctx;
    // --- 2. /api/notify 認証経路 ---
    console.log("[2] /api/notify auth");
    const body = JSON.stringify({ type: "live", settingKey: "twitcasting", data: { title: "回帰テスト", body: " suppressed 期待" } });
    const noToken = await request("POST", "/api/notify", { body });
    ok("tokenなし -> 401", noToken.status === 401, `got ${noToken.status}`);
    const noHmac = await request("POST", "/api/notify", { body, headers: { "x-notify-token": TOKEN } });
    ok("HMACなし -> 401", noHmac.status === 401, `got ${noHmac.status}`);
    const badHmac = await request("POST", "/api/notify", {
      body, headers: { "x-notify-token": TOKEN, "x-notify-hmac": "0".repeat(64), "x-notify-timestamp": String(Math.floor(Date.now() / 1000)) },
    });
    ok("誤HMAC -> 401", badHmac.status === 401, `got ${badHmac.status}`);
    const noTs = await request("POST", "/api/notify", {
      body, headers: { "x-notify-token": TOKEN, "x-notify-hmac": hmacOf(body).hmac },
    });
    ok("タイムスタンプなし -> 401", noTs.status === 401, `got ${noTs.status}`);
    const oldTs = hmacOf(body, Math.floor(Date.now() / 1000) - 600);
    const expired = await request("POST", "/api/notify", {
      body, headers: { "x-notify-token": TOKEN, "x-notify-hmac": oldTs.hmac, "x-notify-timestamp": oldTs.ts },
    });
    ok("期限切れタイムスタンプ -> 401", expired.status === 401, `got ${expired.status}`);
    const sig = hmacOf(body);
    const good = await request("POST", "/api/notify", {
      body, headers: { "x-notify-token": TOKEN, "x-notify-hmac": sig.hmac, "x-notify-timestamp": sig.ts },
    });
    ok("完全認証 -> 200 & suppressed:true (DISABLE_NOTIFICATIONS)", good.status === 200 && good.json && good.json.suppressed === true, `got ${good.status} ${good.raw.slice(0, 120)}`);

    // 再発防止（2026-11-29 事故）: src/scrapers/ にポート 8080 固定の無条件 URL を書かないこと
    const scrapersDir = path.join(projectDir, "src", "scrapers");
    const bad8080 = [];
    const url8080Re = /(?:localhost|127\.0\.0\.1):8080/;
    for (const ent of fs.readdirSync(scrapersDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith(".js")) continue;
      const lines = fs.readFileSync(path.join(scrapersDir, ent.name), "utf8").split(/\r?\n/);
      lines.forEach((line, i) => {
        const t = line.trim();
        if (!t || t.startsWith("//") || t.startsWith("*")) return;
        if (url8080Re.test(t) && !/(\|\||catch)/.test(t)) {
          bad8080.push(`${ent.name}:${i + 1}`);
        }
      });
    }
    ok("src/scrapers/ に無条件の 8080 固定 URL が残っていない", bad8080.length === 0, bad8080.join(", "));
    const fanboxSrc = fs.readFileSync(path.join(scrapersDir, "fanbox.js"), "utf8");
    const twitterSrc = fs.readFileSync(path.join(scrapersDir, "twitter.js"), "utf8");
    ok("fanbox.js が NOTIFY_API_URL と DISABLE_NOTIFICATIONS を参照する",
      fanboxSrc.includes("NOTIFY_API_URL") && fanboxSrc.includes("DISABLE_NOTIFICATIONS"));
    ok("twitter.js が NOTIFY_API_URL と DISABLE_NOTIFICATIONS を参照する",
      twitterSrc.includes("NOTIFY_API_URL") && twitterSrc.includes("DISABLE_NOTIFICATIONS"));
    const ytSrc = fs.readFileSync(path.join(scrapersDir, "youtube.js"), "utf8");
    const biliSrc = fs.readFileSync(path.join(scrapersDir, "bilibili-dynamic.js"), "utf8");
    ok("youtube.js / bilibili-dynamic.js が NOTIFY_API_URL と DISABLE_NOTIFICATIONS を参照する",
      ytSrc.includes("NOTIFY_API_URL") && ytSrc.includes("DISABLE_NOTIFICATIONS") &&
      biliSrc.includes("NOTIFY_API_URL") && biliSrc.includes("DISABLE_NOTIFICATIONS"));
    const mainSrc = fs.readFileSync(path.join(projectDir, "main.js"), "utf8");
    ok("main.js が旧 X-Signature を使わず DISABLE_NOTIFICATIONS を参照する",
      !mainSrc.includes("X-Signature") && mainSrc.includes("DISABLE_NOTIFICATIONS"));
    const twitchSrc = fs.readFileSync(path.join(scrapersDir, "twitch.js"), "utf8");
    ok("twitch.js が signNotifyPayload と DISABLE_NOTIFICATIONS を参照する",
      twitchSrc.includes("signNotifyPayload") && twitchSrc.includes("DISABLE_NOTIFICATIONS"));
    const twicasSrc = fs.readFileSync(path.join(scrapersDir, "twitcasting.js"), "utf8");
    ok("twitcasting.js の SCHEDULE_ENDPOINT が 8080 固定リテラルを含まない",
      !twicasSrc.includes("localhost:8080/api/internal/events/create"));
  },
};
