"use strict";
// 回帰テスト [8]（scripts/ops/regression-test.js のランナーから呼ばれる）
/* eslint-disable no-unused-vars */
const { spawn, spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

module.exports = {
  id: 8,
  async run(ctx) {
    const { ok, request, hmacOf, openSse, sleep, dbAll, dbRun, waitForHealth, projectDir, child, TOKEN, HMAC_SECRET, DB_NAME } = ctx;
    // --- 8. YouTube webhook のトークン検証（公開ルートの保護） ---
    // 公開に晒した以上、トークン無し/不正では必ず 403 になること。
    // このゲートが無かったのが 2026-10-20 に webhook が 18 日死んでいた原因の周辺。
    console.log("[8] YouTube webhook token gate");
    const httpLocal = require("http");
    // src/scrapers/youtube.js は weekly → services/context 経由で DB を開く。
    // 一時DB名（DB_FILE_NAME）を先に設定し、本番 data.db を作らないようにする。
    process.env.DB_FILE_NAME = DB_NAME;
    const webhookMod = require(path.join(projectDir, "src", "scrapers", "youtube.js"));
    const tmpRawLog = path.join(os.tmpdir(), `reg-webhook-${Date.now()}.log`);
    const app = webhookMod.createWebhookApp({ token: "reg-token-abc123", rawLogPath: tmpRawLog });
    // 127.0.0.1 にだけバインドする（テスト中に外部へ公開しない）
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const wPort = server.address().port;
    const wReq = (method, qs, body) => new Promise((resolve) => {
        const req = httpLocal.request(
            { host: "127.0.0.1", port: wPort, method, path: `/youtube-webhook${qs}`, headers: body ? { "Content-Type": "text/plain" } : {} },
            (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); }
        );
        if (body) req.write(body);
        req.end();
    });
    ok("GET トークンなし -> 403", (await wReq("GET", "?hub.challenge=TEST")) === 403);
    ok("GET トークン不一致 -> 403", (await wReq("GET", "?hub.challenge=TEST&token=wrong")) === 403);
    const validTopic = `https://www.youtube.com/xml/feeds/videos.xml?channel_id=${webhookMod.CHANNEL_IDS[0]}`;
    ok("GET トークン一致 + 正規購読確認 -> 200",
      (await wReq("GET", `?hub.mode=subscribe&hub.topic=${encodeURIComponent(validTopic)}&hub.challenge=TEST&token=reg-token-abc123`)) === 200);
    ok("GET hub.mode=subscribe でも topic 未指定 -> 404",
      (await wReq("GET", "?hub.mode=subscribe&hub.challenge=TEST&token=reg-token-abc123")) === 404);
    ok("GET 未監視チャンネルの topic -> 404",
      (await wReq("GET", `?hub.mode=subscribe&hub.topic=${encodeURIComponent("https://www.youtube.com/xml/feeds/videos.xml?channel_id=UC_NOT_MONITORED")}&hub.challenge=TEST&token=reg-token-abc123`)) === 404);
    ok("GET hub.mode=denied -> 200", (await wReq("GET", "?hub.mode=denied&token=reg-token-abc123")) === 200);
    ok("POST トークンなし -> 403", (await wReq("POST", "", "<feed/>")) === 403);
    ok("POST トークン一致 -> 200（entry 不在でも 200）", (await wReq("POST", "?token=reg-token-abc123", "<feed/>")) === 200);
    // トークン未設定（fail-closed）
    const appNoToken = webhookMod.createWebhookApp({ token: "", rawLogPath: tmpRawLog });
    const server2 = await new Promise((resolve) => { const s = appNoToken.listen(0, '127.0.0.1', () => resolve(s)); });
    const p2 = server2.address().port;
    const code2 = await new Promise((resolve) => {
        const req = httpLocal.request({ host: "127.0.0.1", port: p2, method: "GET", path: "/youtube-webhook?hub.challenge=TEST" }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
        req.end();
    });
    ok("トークン未設定 -> 403（fail-closed）", code2 === 403);
    // --- DL 通知（nassy :1700）の X-Download-Token ヘッダ ---
    // 設定時はヘッダに載り、未設定・空白のみでは載らず警告が出ること。
    // sendInternalUrl の配線は axios.post を差し替えて確認する（本番 nassy へは送らない）。
    const savedDlToken = process.env.DOWNLOAD_WEBHOOK_TOKEN;
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...a) => warns.push(a.join(" "));
    try {
      process.env.DOWNLOAD_WEBHOOK_TOKEN = "reg-download-token";
      const h1 = webhookMod.buildInternalNotifyHeaders();
      ok("DL通知: トークン設定時は X-Download-Token を送る",
        h1["X-Download-Token"] === "reg-download-token" && h1["Content-Type"] === "application/json");
      ok("DL通知: トークン設定時は警告なし", warns.length === 0);
      delete process.env.DOWNLOAD_WEBHOOK_TOKEN;
      const h2 = webhookMod.buildInternalNotifyHeaders();
      ok("DL通知: トークン未設定時はヘッダを送らない", !("X-Download-Token" in h2));
      ok("DL通知: トークン未設定時は警告する", warns.some((w) => w.includes("DOWNLOAD_WEBHOOK_TOKEN")));
      const h3 = webhookMod.buildInternalNotifyHeaders("   ");
      ok("DL通知: 空白のみのトークンは送らない", !("X-Download-Token" in h3));
      const h4 = webhookMod.buildInternalNotifyHeaders("bad token with spaces");
      ok("DL通知: 空白を含む不正トークンは送らない", !("X-Download-Token" in h4));
      const h5 = webhookMod.buildInternalNotifyHeaders("  reg-download-token\n");
      ok("DL通知: 前後の空白・改行は trim して送る", h5["X-Download-Token"] === "reg-download-token");
      const h6 = webhookMod.buildInternalNotifyHeaders("bad\r\ntoken");
      ok("DL通知: CRLF を含む不正トークンは送らない", !("X-Download-Token" in h6));
      // 配線確認: sendInternalUrl が組み立てたヘッダを実際に axios.post へ渡すこと。
      // リダイレクト追従でトークンを別ホストへ転送しない maxRedirects: 0 も固定する。
      const axios = require("axios");
      const origPost = axios.post;
      let captured = null;
      axios.post = async (url, body, config) => { captured = { url, body, config }; return { status: 200 }; };
      try {
        process.env.DOWNLOAD_WEBHOOK_TOKEN = "reg-download-token";
        const sent = await webhookMod.sendInternalUrl("https://www.youtube.com/watch?v=REGTEST0000");
        ok("DL通知: sendInternalUrl が X-Download-Token を実際に渡す",
          sent === true && !!captured && captured.config.headers["X-Download-Token"] === "reg-download-token");
        ok("DL通知: リダイレクトを追従しない（トークン転送防止）",
          !!captured && captured.config.maxRedirects === 0);
      } finally {
        axios.post = origPost;
      }
    } finally {
      console.warn = origWarn;
      if (savedDlToken === undefined) delete process.env.DOWNLOAD_WEBHOOK_TOKEN;
      else process.env.DOWNLOAD_WEBHOOK_TOKEN = savedDlToken;
    }
    server.close();
    server2.close();
    try { fs.unlinkSync(tmpRawLog); } catch (_) {}
  },
};
