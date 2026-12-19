"use strict";
// 回帰テスト [39] CodeQL 指摘3件の修正検証（intent-redirect / hub.challenge / pixi.js SRI）
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const vm = require("vm");

module.exports = {
  id: 39,
  async run(ctx) {
    const { ok, projectDir, DB_NAME } = ctx;
    console.log("\n[39] CodeQL 指摘修正（リダイレクト検証・Webhook text/plain・pixi SRI）");

    // 1. webui/js/intent-redirect.js のリダイレクト許可リスト検証
    const redirectCode = fs.readFileSync(path.join(projectDir, "webui", "js", "intent-redirect.js"), "utf8");
    const runRedirect = (search, ua = "Mozilla/5.0") => {
      const replacements = [];
      const timeouts = [];
      const sandbox = {
        URL,
        URLSearchParams,
        decodeURIComponent,
        location: {
          origin: "https://koinoyamai.love",
          search,
          replace(url) { replacements.push(String(url)); },
        },
        navigator: { userAgent: ua },
        setTimeout(fn, ms) { timeouts.push({ fn, ms }); return 1; },
      };
      vm.runInNewContext(redirectCode, sandbox);
      return { replacements, timeouts };
    };

    const ytRes = runRedirect("?target=" + encodeURIComponent("https://www.youtube.com/watch?v=dQw4w9WgXcQ"));
    const ytShortRes = runRedirect("?target=" + encodeURIComponent("https://youtu.be/dQw4w9WgXcQ"));
    const xRes = runRedirect("?target=" + encodeURIComponent("https://x.com/koinoya_mai/status/123456"));
    const sameRes = runRedirect("?target=" + encodeURIComponent("https://koinoyamai.love/archive.html?q=test"));
    const relRes = runRedirect("?target=" + encodeURIComponent("/archive.html"));
    ok(
      "intent-redirect が許可ホスト（YouTube / X / 同一オリジン / 相対パス）へ遷移する",
      ytRes.replacements[0] === "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
        && ytShortRes.replacements[0] === "https://youtu.be/dQw4w9WgXcQ"
        && xRes.replacements[0] === "twitter://status?id=123456"
        && sameRes.replacements[0] === "https://koinoyamai.love/archive.html?q=test"
        && relRes.replacements[0] === "https://koinoyamai.love/archive.html",
      JSON.stringify({ ytRes, ytShortRes, xRes, sameRes, relRes })
    );

    // fallback timer in X status also points to safeUrl
    xRes.timeouts[0].fn();
    ok(
      "intent-redirect の X fallback タイマーも https://x.com/... へ遷移する",
      xRes.replacements[1] === "https://x.com/koinoya_mai/status/123456",
      JSON.stringify(xRes.replacements)
    );

    const blockedTargets = [
      "https://evil.example/phish",
      "https://youtube.com.evil.example/watch?v=1",
      "//evil.example/phish",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "",
    ];
    const allBlocked = blockedTargets.every((t) => {
      const r = runRedirect(t ? ("?target=" + encodeURIComponent(t)) : "");
      return r.replacements.length === 1 && r.replacements[0] === "/" && r.timeouts.length === 0;
    });
    ok(
      "intent-redirect が未許可ホスト・危険スキーム・空 target をすべて '/' にフォールバックする",
      allBlocked
    );

    const androidBadVid = runRedirect(
      "?target=" + encodeURIComponent("https://www.youtube.com/watch?v=abc;bad"),
      "Mozilla/5.0 (Linux; Android 14)"
    );
    ok(
      "intent-redirect (Android) が不正な video ID の intent 生成を拒否し安全 URL へフォールバックする",
      androidBadVid.replacements.length === 1 && androidBadVid.replacements[0].startsWith("https://www.youtube.com/watch"),
      JSON.stringify(androidBadVid.replacements)
    );

    // 2. src/scrapers/youtube.js の hub.challenge が許可文字検証 + text/plain + nosniff を返すこと
    process.env.DB_FILE_NAME = DB_NAME;
    const webhookMod = require(path.join(projectDir, "src", "scrapers", "youtube.js"));
    const tmpRawLog = path.join(os.tmpdir(), `reg39-webhook-${Date.now()}.log`);
    const app = webhookMod.createWebhookApp({ token: "reg39-token", rawLogPath: tmpRawLog });
    const srv = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    try {
      const wPort = srv.address().port;
      const validTopic = `https://www.youtube.com/xml/feeds/videos.xml?channel_id=${webhookMod.CHANNEL_IDS[0]}`;
      const fetchWebhook = (ch) => new Promise((resolve, reject) => {
        http.get(
          `http://127.0.0.1:${wPort}/youtube-webhook?token=reg39-token&hub.mode=subscribe&hub.topic=${encodeURIComponent(validTopic)}&hub.challenge=${encodeURIComponent(ch)}`,
          (r) => {
            let body = "";
            r.setEncoding("utf8");
            r.on("data", (c) => { body += c; });
            r.on("end", () => resolve({
              status: r.statusCode,
              contentType: r.headers["content-type"] || "",
              nosniff: r.headers["x-content-type-options"] || "",
              body,
            }));
          }
        ).on("error", reject);
      });

      const validChallenge = "challenge_token-123.456";
      const okRes = await fetchWebhook(validChallenge);
      ok(
        "GET /youtube-webhook 正常 hub.challenge が 200 + text/plain + nosniff で応答する",
        okRes.status === 200
          && okRes.contentType.toLowerCase().includes("text/plain")
          && okRes.nosniff.toLowerCase() === "nosniff"
          && okRes.body === validChallenge,
        JSON.stringify(okRes)
      );

      const xssRes = await fetchWebhook("<script>alert(1)</script>");
      ok(
        "GET /youtube-webhook 不正な hub.challenge (<script> 等) を 400 で拒否する",
        xssRes.status === 400,
        JSON.stringify(xssRes)
      );
    } finally {
      await new Promise((r) => srv.close(r));
      try { fs.unlinkSync(tmpRawLog); } catch (_) {}
    }

    // 3. webui/pages/wave.html と生成後 webui/wave.html の pixi.js SRI 検証
    const sri = "sha384-pPWmvdGRNGnZTV+2wREKMY8UdtUhl4WnpgJIWXMxEH6FZjzltG67i2t5kJzrHDvZ";
    const pixiUrl = "https://cdnjs.cloudflare.com/ajax/libs/pixi.js/7.4.0/pixi.min.js";
    for (const rel of ["webui/pages/wave.html", "webui/wave.html"]) {
      const html = fs.readFileSync(path.join(projectDir, rel), "utf8");
      const tagMatch = html.match(/<script[^>]*pixi\.js\/7\.4\.0\/pixi\.min\.js[^>]*>/i);
      const hasSri = Boolean(tagMatch && tagMatch[0].includes(pixiUrl) && tagMatch[0].includes(`integrity="${sri}"`) && tagMatch[0].includes('crossorigin="anonymous"'));
      ok(`${rel} の pixi.js に SHA-384 integrity と crossorigin="anonymous" が付いている`, hasSri, tagMatch ? tagMatch[0] : "not found");
    }
  },
};
