"use strict";
// 回帰テスト [40] Cloudflare Workers 不具合報告アプリ（workers/report/）
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

module.exports = {
  id: 40,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[40] 不具合報告 Worker（workers/report/）");

    const workerDir = path.join(projectDir, "workers", "report");
    const indexPath = path.join(workerDir, "src", "index.js");
    const htmlPath = path.join(workerDir, "public", "index.html");
    const cssPath = path.join(workerDir, "public", "style.css");
    const jsPath = path.join(workerDir, "public", "app.js");
    const wranglerPath = path.join(workerDir, "wrangler.jsonc");

    const mod = await import(pathToFileURL(indexPath).href);
    const { handleRequest, detectImageType, validateReportPayload, buildGitHubIssuePayload, MAX_REQUEST_BYTES } = mod;

    const indexHtml = fs.readFileSync(htmlPath, "utf8");
    const styleCss = fs.readFileSync(cssPath, "utf8");
    const appJs = fs.readFileSync(jsPath, "utf8");
    const wranglerRaw = fs.readFileSync(wranglerPath, "utf8");

    // 1. HTML の CSP 準拠（インライン script / style・style="" 属性なし）
    const hasInlineScript = /<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml);
    const hasInlineStyleTag = /<style\b/i.test(indexHtml);
    const hasStyleAttr = /\sstyle\s*=/i.test(indexHtml);
    ok(
      "public/index.html にインライン script/style・style= 属性が無い",
      !hasInlineScript && !hasInlineStyleTag && !hasStyleAttr,
      `inlineScript=${hasInlineScript} styleTag=${hasInlineStyleTag} styleAttr=${hasStyleAttr}`
    );

    // 1b. 選択肢はサーバー側のカテゴリと一致し、アプリ判定はサイト本体と同じブリッジを使う（#344）
    const optionValues = [...indexHtml.matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]);
    ok(
      "カテゴリの選択肢が CATEGORIES と一致し、環境情報が MaiApp / __WEBVIEW2_HOST__ でアプリを判定する",
      optionValues.join() === Object.keys(mod.CATEGORIES).join() &&
        appJs.includes("window.MaiApp?.isAndroidApp") && appJs.includes("window.__WEBVIEW2_HOST__") && !appJs.includes("window.Android"),
      optionValues.join()
    );

    // 2. wrangler.jsonc 必須設定＆機密値非混入確認
    ok(
      "wrangler.jsonc に compatibility_date / nodejs_compat / assets(html_handling:none) / routes / ratelimits がある",
      wranglerRaw.includes('"compatibility_date"') &&
        wranglerRaw.includes('"nodejs_compat"') &&
        wranglerRaw.includes('"assets"') &&
        wranglerRaw.includes('"html_handling": "none"') &&
        wranglerRaw.includes('"koinoyamai.love/report*"') &&
        wranglerRaw.includes('"REPORT_RATE_LIMITER"') &&
        !/DISCORD_WEBHOOK_URL|TURNSTILE_SECRET_KEY|GITHUB_TOKEN/.test(
          wranglerRaw.replace(/\/\/.*$/gm, "")
        )
    );

    // 模擬 ASSETS バインディング
    const mockAssets = {
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/index.html") {
          return new Response(indexHtml, { headers: { "Content-Type": "text/html; charset=UTF-8" } });
        }
        if (p === "/style.css") {
          return new Response(styleCss, { headers: { "Content-Type": "text/css; charset=UTF-8" } });
        }
        if (p === "/app.js") {
          return new Response(appJs, { headers: { "Content-Type": "application/javascript; charset=UTF-8" } });
        }
        if (p === "/bg-blur.webp" || p === "/icon.webp") {
          return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), { headers: { "Content-Type": "image/webp" } });
        }
        return new Response("Not Found", { status: 404 });
      },
    };

    const baseEnv = {
      ASSETS: mockAssets,
      TURNSTILE_SITE_KEY: "0x4AAAAAAA_test_sitekey",
      GITHUB_REPO: "gonzaresu-jp/koinoyamai.love",
      ALLOWED_ORIGINS: "https://koinoyamai.love",
      DISCORD_WEBHOOK_URL: "https://discord.example.invalid/api/webhooks/1/test",
      GITHUB_TOKEN: "mock-github-token",
      TURNSTILE_SECRET_KEY: "mock-turnstile-secret",
      TURNSTILE_ALLOWED_HOSTNAMES: "koinoyamai.love",
      REPORT_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
    };

    // 3. GET /report -> 301 /report/
    const r301 = await handleRequest(new Request("https://koinoyamai.love/report?from=app"), baseEnv, {});
    ok(
      "GET /report が /report/ へクエリ付きで 301 リダイレクトする",
      r301.status === 301 && r301.headers.get("Location") === "https://koinoyamai.love/report/?from=app"
    );

    // 4. GET /report/ -> 200 + CSP + sitekey 埋め込み
    const rPage = await handleRequest(new Request("https://koinoyamai.love/report/"), baseEnv, {});
    const pageHtml = await rPage.text();
    const csp = rPage.headers.get("Content-Security-Policy") || "";
    ok(
      "GET /report/ が 200 で厳格 CSP と Turnstile sitekey を返す",
      rPage.status === 200 &&
        csp.includes("style-src-attr 'none'") &&
        !csp.includes("'unsafe-inline'") &&
        pageHtml.includes('<meta name="turnstile-site-key" content="0x4AAAAAAA_test_sitekey">') &&
        !pageHtml.includes("__TURNSTILE_SITE_KEY__")
    );

    // 5. GET /report/style.css, /report/app.js, /report/*.webp & HEAD /report/
    const rCss = await handleRequest(new Request("https://koinoyamai.love/report/style.css"), baseEnv, {});
    const rJs = await handleRequest(new Request("https://koinoyamai.love/report/app.js"), baseEnv, {});
    const rBg = await handleRequest(new Request("https://koinoyamai.love/report/bg-blur.webp"), baseEnv, {});
    const rIcon = await handleRequest(new Request("https://koinoyamai.love/report/icon.webp"), baseEnv, {});
    const rHead = await handleRequest(new Request("https://koinoyamai.love/report/", { method: "HEAD" }), baseEnv, {});
    const headBody = await rHead.text();
    ok(
      "GET /report/style.css・app.js・画像アセットが 200 で返り、HEAD /report/ は空ボディ 200 を返す",
      rCss.status === 200 &&
        rJs.status === 200 &&
        rBg.status === 200 &&
        rIcon.status === 200 &&
        rHead.status === 200 &&
        headBody === ""
    );

    // 6. マジックバイト検査
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]);
    const jpgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
    const webpBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
    const gifBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0]);
    const svgFake = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    ok(
      "detectImageType が PNG/JPEG/WebP/GIF を判定し SVG 偽装を拒否する",
      detectImageType(pngBytes)?.ext === "png" &&
        detectImageType(jpgBytes)?.ext === "jpg" &&
        detectImageType(webpBytes)?.ext === "webp" &&
        detectImageType(gifBytes)?.ext === "gif" &&
        detectImageType(svgFake) === null
    );

    // ヘルパー: 有効な FormData を生成
    const makeValidForm = (overrides = {}) => {
      const fd = new FormData();
      fd.append("category", overrides.category ?? "notification");
      fd.append("title", overrides.title ?? "通知が届かない不具合");
      fd.append("description", overrides.description ?? "配信開始後 10 分経ってもブラウザへ通知が届きません。");
      fd.append("steps", overrides.steps ?? "1. 通知を許可 2. 配信開始を待つ");
      fd.append("contact", overrides.contact ?? "@example_secret_handle");
      fd.append("diagnostics", overrides.diagnostics ?? "通知権限: granted\nServiceWorker: /service-worker.js(active)");
      fd.append("cf-turnstile-response", overrides.turnstile ?? "valid-token");
      if (overrides.website !== undefined) fd.append("website", overrides.website);
      if (overrides.files) {
        for (const f of overrides.files) {
          fd.append("screenshots", f.blob, f.name);
        }
      }
      return fd;
    };

    const submitReq = (fd, origin = "https://koinoyamai.love") =>
      new Request("https://koinoyamai.love/report/api/submit", {
        method: "POST",
        headers: origin ? { Origin: origin, "CF-Connecting-IP": "203.0.113.10" } : {},
        body: fd,
      });

    // 7. 不正 Origin -> 403
    const rOrigin = await handleRequest(submitReq(makeValidForm(), "https://evil.example"), baseEnv, {});
    ok("許可外 Origin の POST が 403 になる", rOrigin.status === 403);

    // 8. レート制限超過 -> 429
    const rRate = await handleRequest(
      submitReq(makeValidForm()),
      {
        ...baseEnv,
        REPORT_RATE_LIMITER: {
          async limit() {
            return { success: false };
          },
        },
      },
      {}
    );
    ok("レート制限超過で 429 が返る", rRate.status === 429);

    // 9. ハニーポット入力 -> 外部送信せず 200
    let called = 0;
    const rHp = await handleRequest(
      submitReq(makeValidForm({ website: "https://spam.example" })),
      baseEnv,
      {},
      {
        fetch: async () => {
          called++;
          return new Response("{}", { status: 200 });
        },
      }
    );
    ok("ハニーポット入力時は外部 API を呼ばず 200 で受け流す", rHp.status === 200 && called === 0);

    // 10. Turnstile 検証失敗 -> 400 / シークレット未設定 -> fail-closed (503) / Content-Length超過 -> 413
    const rTsFail = await handleRequest(
      submitReq(makeValidForm({ turnstile: "bad-token" })),
      baseEnv,
      {},
      {
        fetch: async () => new Response(JSON.stringify({ success: false, "error-codes": ["invalid-input-response"] }), { status: 200 }),
      }
    );
    let missingSecretCalls = 0;
    const rNoSecret = await handleRequest(
      submitReq(makeValidForm()),
      { ...baseEnv, TURNSTILE_SECRET_KEY: "" },
      {},
      {
        fetch: async () => {
          missingSecretCalls++;
          return new Response("{}", { status: 200 });
        },
      }
    );
    const rTooLarge = await handleRequest(
      new Request("https://koinoyamai.love/report/api/submit", {
        method: "POST",
        headers: {
          Origin: "https://koinoyamai.love",
          "Content-Length": String(11 * 1024 * 1024),
        },
        body: "too-large",
      }),
      baseEnv,
      {}
    );
    const rTooLargeWithoutLength = await handleRequest(
      new Request("https://koinoyamai.love/report/api/submit", {
        method: "POST",
        headers: { Origin: "https://koinoyamai.love" },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(MAX_REQUEST_BYTES + 1));
            controller.close();
          },
        }),
        duplex: "half",
      }),
      baseEnv,
      {}
    );
    ok(
      "Turnstile 失敗(400)・シークレット未設定 fail-closed(503)・10MB 超過(413) を拒否する",
      rTsFail.status === 400 && rNoSecret.status === 503 && missingSecretCalls === 0 &&
        rTooLarge.status === 413 && rTooLargeWithoutLength.status === 413
    );

    const rHostnameMismatch = await handleRequest(
      submitReq(makeValidForm()),
      baseEnv,
      {},
      {
        fetch: async () => new Response(JSON.stringify({ success: true, hostname: "evil.example" }), { status: 200 }),
      }
    );
    ok("Turnstile 成功応答でも許可外 hostname は 400 で拒否する", rHostnameMismatch.status === 400);

    // verifyTurnstile の errorCodes: 通常の検証失敗は Cloudflare の error-codes をそのまま返し、
    // hostname-mismatch は「成功応答だが許可外 hostname」のときだけ返す（#286）
    const tsEnv = { TURNSTILE_SECRET_KEY: "dummy-secret", TURNSTILE_ALLOWED_HOSTNAMES: "koinoyamai.love" };
    const tsReply = (obj) => async () => new Response(JSON.stringify(obj), { status: 200 });
    const vFail = await mod.verifyTurnstile("tok", "198.51.100.1", tsEnv, tsReply({ success: false, "error-codes": ["invalid-input-response"] }));
    const vMismatch = await mod.verifyTurnstile("tok", "198.51.100.1", tsEnv, tsReply({ success: true, hostname: "evil.example" }));
    const vOk = await mod.verifyTurnstile("tok", "198.51.100.1", tsEnv, tsReply({ success: true, hostname: "KoinoYamai.love" }));
    ok(
      "verifyTurnstile は通常失敗で元の error-codes を返し、hostname-mismatch は成功応答の許可外 hostname のみ",
      vFail.ok === false && JSON.stringify(vFail.errorCodes) === JSON.stringify(["invalid-input-response"]) &&
        vMismatch.ok === false && JSON.stringify(vMismatch.errorCodes) === JSON.stringify(["hostname-mismatch"]) &&
        vOk.ok === true && vOk.errorCodes.length === 0,
      JSON.stringify({ vFail, vMismatch, vOk })
    );

    // 11. バリデーション異常（偽装画像・3枚・短文タイトル）
    const rBadTitle = await validateReportPayload({ category: "notification", title: "ab", description: "1234567890" }, []);
    const rBadImg = await validateReportPayload(
      { category: "notification", title: "有効なタイトル", description: "1234567890" },
      [new File([svgFake], "evil.png", { type: "image/png" })]
    );
    const rTooMany = await validateReportPayload(
      { category: "notification", title: "有効なタイトル", description: "1234567890" },
      [
        new File([pngBytes], "1.png", { type: "image/png" }),
        new File([jpgBytes], "2.jpg", { type: "image/jpeg" }),
        new File([webpBytes], "3.webp", { type: "image/webp" }),
      ]
    );
    ok("入力・画像枚数・偽装画像のバリデーションが 400 相当で弾く", !rBadTitle.ok && !rBadImg.ok && !rTooMany.ok);

    // 12. 正常送信: GitHub Issue（連絡先・画像除外）＋ Discord Webhook（連絡先・画像2枚・Issueリンク含む）
    const fetchCalls = [];
    const mockFetchOk = async (targetUrl, init) => {
      fetchCalls.push({ targetUrl, init });
      if (targetUrl.startsWith("https://challenges.cloudflare.com/turnstile/")) {
        return new Response(JSON.stringify({ success: true, hostname: "koinoyamai.love" }), { status: 200 });
      }
      if (targetUrl === "https://api.github.com/repos/gonzaresu-jp/koinoyamai.love/issues") {
        return new Response(
          JSON.stringify({ number: 999, html_url: "https://github.com/gonzaresu-jp/koinoyamai.love/issues/999" }),
          { status: 201 }
        );
      }
      if (targetUrl === baseEnv.DISCORD_WEBHOOK_URL) {
        return new Response(null, { status: 204 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const formWithImages = makeValidForm({
      contact: "@private_user_contact_xyz",
      files: [
        { blob: new Blob([pngBytes], { type: "image/png" }), name: "a.png" },
        { blob: new Blob([jpgBytes], { type: "image/jpeg" }), name: "b.jpg" },
      ],
    });
    const rOk = await handleRequest(submitReq(formWithImages), baseEnv, {}, { fetch: mockFetchOk });
    const okJson = await rOk.json();
    const ghCall = fetchCalls.find((c) => new URL(c.targetUrl).hostname === "api.github.com");
    const discordCall = fetchCalls.find((c) => c.targetUrl === baseEnv.DISCORD_WEBHOOK_URL);
    const ghBodyObj = JSON.parse(ghCall.init.body);
    const discordPayload = JSON.parse(discordCall.init.body.get("payload_json"));
    const discordFile0 = discordCall.init.body.get("files[0]");
    const discordFile1 = discordCall.init.body.get("files[1]");

    ok(
      "正常送信で GitHub Issue に連絡先/画像を含めず起票し、Discord へ連絡先+画像2枚+Issue URL+allowed_mentions:[] を送る",
      rOk.status === 200 &&
        okJson.ok === true &&
        okJson.issueNumber === 999 &&
        !ghBodyObj.body.includes("@private_user_contact_xyz") &&
        ghBodyObj.body.includes("2 枚の画像が添付されました") &&
        Array.isArray(discordPayload.allowed_mentions?.parse) &&
        discordPayload.allowed_mentions.parse.length === 0 &&
        discordPayload.embeds[0].fields.some((f) => f.value === "@private_user_contact_xyz") &&
        discordPayload.embeds[0].fields.some((f) => f.value.includes("/issues/999")) &&
        discordFile0 &&
        discordFile0.name === "screenshot-1.png" &&
        discordFile1 &&
        discordFile1.name === "screenshot-2.jpg"
    );

    // 13. buildGitHubIssuePayload 単体でも contact を絶対に露出しないこと
    const builtGh = buildGitHubIssuePayload(
      {
        category: "app",
        categoryLabel: "Android / Windows アプリ",
        title: "アプリ起動しない",
        description: "詳細な説明テキストです。",
        steps: "",
        contact: "SECRET_EMAIL_OR_HANDLE",
        diagnostics: "",
      },
      1
    );
    ok("buildGitHubIssuePayload が contact を絶対に出力しない", !builtGh.body.includes("SECRET_EMAIL_OR_HANDLE"));

    // 14. 片側障害時（GitHub 500/Discord 204 および GitHub 201/Discord 500）は 200 成功、両方失敗時は 502
    const rPartialGhFail = await handleRequest(
      submitReq(makeValidForm()),
      baseEnv,
      {},
      {
        fetch: async (u) => {
          const host = new URL(u).hostname;
          if (host === "challenges.cloudflare.com") return new Response(JSON.stringify({ success: true, hostname: "koinoyamai.love" }), { status: 200 });
          if (host === "api.github.com") return new Response("error", { status: 500 });
          return new Response(null, { status: 204 });
        },
      }
    );
    const partialGhJson = await rPartialGhFail.json();
    const rPartialDiscordFail = await handleRequest(
      submitReq(makeValidForm()),
      baseEnv,
      {},
      {
        fetch: async (u) => {
          const host = new URL(u).hostname;
          if (host === "challenges.cloudflare.com") return new Response(JSON.stringify({ success: true, hostname: "koinoyamai.love" }), { status: 200 });
          if (host === "api.github.com") {
            return new Response(
              JSON.stringify({ number: 1000, html_url: "https://github.com/gonzaresu-jp/koinoyamai.love/issues/1000" }),
              { status: 201 }
            );
          }
          return new Response("discord error", { status: 500 });
        },
      }
    );
    const partialDiscordJson = await rPartialDiscordFail.json();
    const rBothFail = await handleRequest(
      submitReq(makeValidForm()),
      baseEnv,
      {},
      {
        fetch: async (u) => {
          const host = new URL(u).hostname;
          if (host === "challenges.cloudflare.com") return new Response(JSON.stringify({ success: true, hostname: "koinoyamai.love" }), { status: 200 });
          return new Response("error", { status: 500 });
        },
      }
    );
    ok(
      "片側失敗時（GitHub失敗・Discord失敗双方）は 200 受付し、両方失敗時は 502 を返す",
      rPartialGhFail.status === 200 &&
        partialGhJson.ok === true &&
        partialGhJson.issueUrl === undefined &&
        rPartialDiscordFail.status === 200 &&
        partialDiscordJson.ok === true &&
        partialDiscordJson.issueNumber === 1000 &&
        rBothFail.status === 502
    );
  },
};
