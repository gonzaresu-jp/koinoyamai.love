"use strict";
// 回帰テスト [41] Cloudflare Workers 稼働状況監視アプリ（workers/status/）
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

module.exports = {
  id: 41,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[41] 稼働状況 Worker（workers/status/）");

    const workerDir = path.join(projectDir, "workers", "status");
    const indexPath = path.join(workerDir, "src", "index.js");
    const htmlPath = path.join(workerDir, "public", "index.html");
    const cssPath = path.join(workerDir, "public", "style.css");
    const jsPath = path.join(workerDir, "public", "app.js");
    const wranglerPath = path.join(workerDir, "wrangler.jsonc");

    const mod = await import(pathToFileURL(indexPath).href);
    const { handleRequest, runHealthCheck, computeOverallStatus, KV_STATE_KEY } = mod;

    const indexHtml = fs.readFileSync(htmlPath, "utf8");
    const styleCss = fs.readFileSync(cssPath, "utf8");
    const appJs = fs.readFileSync(jsPath, "utf8");
    const wranglerRaw = fs.readFileSync(wranglerPath, "utf8");

    // 1. HTML / JS の CSP 準拠（インライン script / style・style="" 属性・.style. 操作なし）
    const hasInlineScript = /<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml);
    const hasInlineStyleTag = /<style\b/i.test(indexHtml);
    const hasStyleAttr = /\sstyle\s*=/i.test(indexHtml);
    const hasJsStyleMutation = /\.style\.[A-Za-z]/.test(appJs);
    ok(
      "public/index.html と app.js にインライン script/style・style 属性・.style.* 操作が無い",
      !hasInlineScript && !hasInlineStyleTag && !hasStyleAttr && !hasJsStyleMutation,
      `inlineScript=${hasInlineScript} styleTag=${hasInlineStyleTag} styleAttr=${hasStyleAttr} jsStyle=${hasJsStyleMutation}`
    );

    // 2. wrangler.jsonc 必須設定確認
    ok(
      "wrangler.jsonc に compatibility_date / nodejs_compat / observability+traces / assets / routes / STATUS_KV / Cron がある",
      wranglerRaw.includes('"compatibility_date"') &&
        wranglerRaw.includes('"nodejs_compat"') &&
        wranglerRaw.includes('"traces"') &&
        wranglerRaw.includes('"html_handling": "none"') &&
        wranglerRaw.includes('"koinoyamai.love/status*"') &&
        wranglerRaw.includes('"STATUS_KV"') &&
        wranglerRaw.includes('"*/5 * * * *"')
    );

    // 模擬 ASSETS・模擬 KV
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

    const kvStore = new Map();
    const mockKv = {
      async get(key) {
        return kvStore.has(key) ? kvStore.get(key) : null;
      },
      async put(key, value) {
        kvStore.set(key, String(value));
      },
    };

    const baseEnv = {
      ASSETS: mockAssets,
      STATUS_KV: mockKv,
      ORIGIN_BASE_URL: "https://koinoyamai.love",
    };

    // 3. GET /status -> 301 /status/
    const r301 = await handleRequest(new Request("https://koinoyamai.love/status?v=1"), baseEnv, {});
    ok(
      "GET /status が /status/ へクエリ付きで 301 リダイレクトする",
      r301.status === 301 && r301.headers.get("Location") === "https://koinoyamai.love/status/?v=1"
    );

    // 4. GET /status/ -> 200 + 厳格 CSP
    const rPage = await handleRequest(new Request("https://koinoyamai.love/status/"), baseEnv, {});
    const pageHtml = await rPage.text();
    const csp = rPage.headers.get("Content-Security-Policy") || "";
    ok(
      "GET /status/ が 200 で厳格 CSP を返す",
      rPage.status === 200 &&
        csp.includes("style-src-attr 'none'") &&
        !csp.includes("'unsafe-inline'") &&
        pageHtml.includes("システム稼働状況")
    );

    // 5. 静的アセット 200 & HEAD /status/ 空ボディ
    const rCss = await handleRequest(new Request("https://koinoyamai.love/status/style.css"), baseEnv, {});
    const rJs = await handleRequest(new Request("https://koinoyamai.love/status/app.js"), baseEnv, {});
    const rBg = await handleRequest(new Request("https://koinoyamai.love/status/bg-blur.webp"), baseEnv, {});
    const rIcon = await handleRequest(new Request("https://koinoyamai.love/status/icon.webp"), baseEnv, {});
    const rHead = await handleRequest(new Request("https://koinoyamai.love/status/", { method: "HEAD" }), baseEnv, {});
    const headBody = await rHead.text();
    ok(
      "GET /status/style.css・app.js・画像アセットが 200 で返り、HEAD /status/ は空ボディ 200 を返す",
      rCss.status === 200 &&
        rJs.status === 200 &&
        rBg.status === 200 &&
        rIcon.status === 200 &&
        rHead.status === 200 &&
        headBody === ""
    );

    // 6. computeOverallStatus の判定
    ok(
      "computeOverallStatus が operational / degraded / outage を正しく判定する",
      computeOverallStatus({ healthOk: true, healthData: { status: "ok" }, subFailures: 0, scraperStatus: { items: [{ id: "yt", status: "success" }] } }) === "operational" &&
        computeOverallStatus({ healthOk: true, healthData: { status: "ok" }, subFailures: 0, scraperStatus: { items: [{ id: "yt", status: "error" }] } }) === "degraded" &&
        computeOverallStatus({ healthOk: false, healthData: null, subFailures: 0 }) === "outage"
    );

    // 7. Cron runHealthCheck: KV 記録・30日上限・288件上限・スナップショット保持
    const okFetch = async (url) => {
      if (url.endsWith("/api/health")) {
        return new Response(JSON.stringify({ status: "ok", uptime: 123 }), { status: 200 });
      }
      if (url.endsWith("/api/system-info")) {
        return new Response(JSON.stringify({ cpu: { usagePercent: 12, count: 8 }, memory: { total: 1000, used: 400, usagePercent: 40 }, process: { rss: 100 }, os: { uptimeSec: 500 } }), { status: 200 });
      }
      if (url.endsWith("/api/scraper-status")) {
        return new Response(JSON.stringify({ items: [{ id: "youtube", name: "YouTube", status: "success", last_run: "2026-12-07T21:00:00Z", updated_at: "2026-12-07T21:00:00Z" }] }), { status: 200 });
      }
      if (url.endsWith("/api/ai-usage")) {
        return new Response(JSON.stringify({ cloudflare: { used: 0, budget: 9500 }, gemini: { calls: 10 }, groq: { calls: 0 }, chat: { total: 5 } }), { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const st1 = await runHealthCheck(baseEnv, okFetch, new Date("2026-12-07T21:05:00Z"));
    ok(
      "runHealthCheck (正常時) が KV へ operational と snapshot を保存し GETsummary が live=true を返す",
      st1.recent.length === 1 &&
        st1.recent[0].status === "operational" &&
        Boolean(st1.lastSnapshot?.systemInfo) &&
        kvStore.has(KV_STATE_KEY)
    );

    const liveRes = await handleRequest(new Request("https://koinoyamai.love/status/api/summary"), baseEnv, {}, { fetch: okFetch, now: new Date("2026-12-07T21:06:00Z") });
    const liveJson = await liveRes.json();
    ok(
      "GET /status/api/summary (正常時) が live: true, overallStatus: operational を返す",
      liveRes.status === 200 &&
        liveJson.ok === true &&
        liveJson.live === true &&
        liveJson.overallStatus === "operational" &&
        liveJson.data.systemInfo.cpu.usagePercent === 12
    );

    // 8. 障害時: Cron + summary が直前スナップショットを保持・返却する
    const failFetch = async () => {
      throw new Error("ECONNREFUSED");
    };
    const st2 = await runHealthCheck(baseEnv, failFetch, new Date("2026-12-07T21:10:00Z"));
    const outageRes = await handleRequest(new Request("https://koinoyamai.love/status/api/summary"), baseEnv, {}, { fetch: failFetch, now: new Date("2026-12-07T21:11:00Z") });
    const outageJson = await outageRes.json();
    ok(
      "障害時もスナップショットが失われず、GET /status/api/summary が live: false・overallStatus: outage・cached snapshot を返す",
      st2.recent.length === 2 &&
        st2.recent[1].status === "outage" &&
        st2.lastSnapshot?.systemInfo?.cpu?.usagePercent === 12 &&
        outageRes.status === 200 &&
        outageJson.live === false &&
        outageJson.overallStatus === "outage" &&
        outageJson.data.systemInfo.cpu.usagePercent === 12 &&
        outageJson.history.checks === 2
    );

    // 9. recent 288 件上限 & daily 30 日上限のトリミング
    const overflowRecent = Array.from({ length: 288 }, (_, i) => ({
      t: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
      status: "operational",
      ms: 50,
      code: 200,
    }));
    const overflowDaily = {};
    for (let d = 1; d <= 30; d++) {
      const key = `2026-10-${String(d).padStart(2, "0")}`;
      overflowDaily[key] = { total: 1, ok: 1, degraded: 0, outage: 0, latencySum: 50, latencyCount: 1 };
    }
    await mockKv.put(
      KV_STATE_KEY,
      JSON.stringify({ recent: overflowRecent, daily: overflowDaily, lastSnapshot: null, updatedAt: null })
    );
    const st3 = await runHealthCheck(baseEnv, okFetch, new Date("2026-12-08T00:00:00Z"));
    ok(
      "runHealthCheck が recent を 288 件上限・daily を 30 日上限にトリミングする",
      st3.recent.length === 288 &&
        Object.keys(st3.daily).length === 30 &&
        !Object.prototype.hasOwnProperty.call(st3.daily, "2026-10-01") &&
        Object.prototype.hasOwnProperty.call(st3.daily, "2026-12-08")
    );
  },
};
