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
    const { handleRequest, runHealthCheck, buildHistorySummary, computeOverallStatus, maintenanceState, KV_STATE_KEY } = mod;

    // 計画メンテナンス判定（予定・実施中・終了後）
    const testWindows = [{ start: "2026-12-19T12:00:00+09:00", end: "2026-12-19T15:00:00+09:00", message: "test" }];
    ok(
      "maintenanceState が予定・実施中・終了後を正しく判定する",
      maintenanceState(Date.parse("2026-12-16T16:00:00+09:00"), testWindows)?.state === "scheduled" &&
        maintenanceState(Date.parse("2026-12-19T13:00:00+09:00"), testWindows)?.state === "active" &&
        maintenanceState(Date.parse("2026-12-19T15:00:00+09:00"), testWindows) === null
    );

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
        wranglerRaw.includes('"status.koinoyamai.love"') &&
        wranglerRaw.includes('"custom_domain": true') &&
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
          return new Response(styleCss);
        }
        if (p === "/app.js") {
          return new Response(appJs, { headers: { "Content-Type": "application/javascript; charset=UTF-8" } });
        }
        if (p === "/icon.webp") {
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

    // 3. 旧パス GET /status・/status/ -> 301 https://status.koinoyamai.love/
    const r301a = await handleRequest(new Request("https://koinoyamai.love/status?v=1"), baseEnv, {});
    const r301b = await handleRequest(new Request("https://koinoyamai.love/status/"), baseEnv, {});
    const r301c = await handleRequest(new Request("https://koinoyamai.love/status/style.css"), baseEnv, {});
    ok(
      "旧パス /status* が https://status.koinoyamai.love/ へクエリ付きで 301 リダイレクトする",
      r301a.status === 301 &&
        r301a.headers.get("Location") === "https://status.koinoyamai.love/?v=1" &&
        r301b.status === 301 &&
        r301b.headers.get("Location") === "https://status.koinoyamai.love/" &&
        r301c.status === 301 &&
        r301c.headers.get("Location") === "https://status.koinoyamai.love/style.css"
    );

    // 4. GET https://status.koinoyamai.love/ -> 200 + 厳格 CSP
    const rPage = await handleRequest(new Request("https://status.koinoyamai.love/"), baseEnv, {});
    const pageHtml = await rPage.text();
    const csp = rPage.headers.get("Content-Security-Policy") || "";
    ok(
      "GET https://status.koinoyamai.love/ が 200 で厳格 CSP を返す",
      rPage.status === 200 &&
        csp.includes("style-src-attr 'none'") &&
        csp.includes("img-src 'self' https://koinoyamai.love") &&
        !csp.includes("'unsafe-inline'") &&
        pageHtml.includes("システム稼働状況")
    );

    // 5. 静的アセット 200 & HEAD / 空ボディ
    const rCss = await handleRequest(new Request("https://status.koinoyamai.love/style.css"), baseEnv, {});
    const rJs = await handleRequest(new Request("https://status.koinoyamai.love/app.js"), baseEnv, {});
    const rIcon = await handleRequest(new Request("https://status.koinoyamai.love/icon.webp"), baseEnv, {});
    const rHead = await handleRequest(new Request("https://status.koinoyamai.love/", { method: "HEAD" }), baseEnv, {});
    const headBody = await rHead.text();
    ok(
      "GET /style.css・app.js・icon.webp が明示 Content-Type 付き 200 で返り、HEAD / は空ボディ 200 を返す",
      rCss.status === 200 &&
        (rCss.headers.get("content-type") || "").includes("text/css") &&
        rJs.status === 200 &&
        (rJs.headers.get("content-type") || "").includes("javascript") &&
        rIcon.status === 200 &&
        (rIcon.headers.get("content-type") || "").includes("image/webp") &&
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

    const liveRes = await handleRequest(new Request("https://status.koinoyamai.love/api/summary"), baseEnv, {}, { fetch: okFetch, now: new Date("2026-12-07T21:06:00Z") });
    const liveJson = await liveRes.json();
    ok(
      "GET /api/summary (正常時) が live: true, overallStatus: operational を返す",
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
    const outageRes = await handleRequest(new Request("https://status.koinoyamai.love/api/summary"), baseEnv, {}, { fetch: failFetch, now: new Date("2026-12-07T21:11:00Z") });
    const outageJson = await outageRes.json();
    ok(
      "障害時もスナップショットが失われず、GET /api/summary が live: false・overallStatus: outage・cached snapshot を返す",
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

    // 10. 旧パス転送の Open Redirect（#286）: プロトコル相対・バックスラッシュ・ドットセグメント等でも
    //     Location は常に CANONICAL_ORIGIN に留まり、パスは同一ホスト内に正規化される
    const BS = String.fromCharCode(92);
    const redirectCases = [
      "/status//evil.example/x?y=1",
      "/status///evil.example",
      "/status/" + BS + "evil.example",
      "/status/" + BS + BS + "evil.example",
      "/status/.//evil.example",
      "/status/%2F%2Fevil.example",
      "/status//evil.example:443/@x",
    ];
    const redirectResults = [];
    for (const p of redirectCases) {
      const r = await handleRequest(new Request("https://koinoyamai.love" + p), baseEnv, {});
      const loc = r.headers.get("Location") || "";
      let locOrigin = "";
      try { locOrigin = new URL(loc).origin; } catch { /* 不正な Location */ }
      redirectResults.push({ p, status: r.status, loc, ok: r.status === 404 || (r.status === 301 && locOrigin === mod.CANONICAL_ORIGIN) });
    }
    ok(
      "旧パス /status/* の転送先はプロトコル相対・バックスラッシュ等でも status.koinoyamai.love から出ない",
      redirectResults.every((x) => x.ok),
      JSON.stringify(redirectResults.filter((x) => !x.ok))
    );
    const rDouble = await handleRequest(new Request("https://koinoyamai.love/status//evil.example/x?y=1"), baseEnv, {});
    ok(
      "旧パス /status//host/... は同一ホストのパスへ正規化して 301 する",
      rDouble.status === 301 && rDouble.headers.get("Location") === "https://status.koinoyamai.love/evil.example/x?y=1",
      rDouble.headers.get("Location") || ""
    );

    // 11. /api/summary のキャッシュ（#286 は PR #295 の isolate 内キャッシュに一本化）
    //     GET/HEAD どちらでもキャッシュを使い、TTL 内は HEAD でもオリジンを叩かない。
    //     Cloudflare Cache API（caches.default）は使わず、応答は Cache-Control: no-store。
    const statusSrc = fs.readFileSync(indexPath, "utf8");
    ok(
      "status Worker は Cache API（caches.default）を使わず isolate 内キャッシュに一本化している",
      !/caches\.default|cache\.put\(|cache\.match\(/.test(statusSrc) && typeof mod.resetSummaryCacheForTest === "function"
    );
    let originFetches = 0;
    const countingFetch = async (url) => {
      originFetches++;
      return okFetch(url);
    };
    const summaryUrl = "https://status.koinoyamai.love/api/summary";
    const t0 = new Date("2026-12-19T09:00:00Z");
    const at = (ms) => ({ fetch: countingFetch, now: new Date(t0.getTime() + ms) });
    mod.resetSummaryCacheForTest();
    try {
      // GET でキャッシュ → 同一 TTL 内の HEAD はオリジンを叩かない
      const g1 = await handleRequest(new Request(summaryUrl), baseEnv, {}, at(0));
      const afterGet = originFetches;
      const h1 = await handleRequest(new Request(summaryUrl, { method: "HEAD" }), baseEnv, {}, at(2000));
      const h1Body = await h1.text();
      ok(
        "GET 後の TTL 内 HEAD /api/summary はオリジンへ fetch せず空ボディ・no-store を返す",
        g1.status === 200 && afterGet === 4 && originFetches === afterGet &&
          h1.status === 200 && h1Body === "" && h1.headers.get("Cache-Control") === "no-store",
        `fetches=${originFetches} cc=${h1.headers.get("Cache-Control")}`
      );

      // HEAD でキャッシュ未ヒット → 取得結果を保存し、続く HEAD・GET はオリジンを叩かない
      mod.resetSummaryCacheForTest();
      originFetches = 0;
      const h2 = await handleRequest(new Request(summaryUrl, { method: "HEAD" }), baseEnv, {}, at(0));
      const afterHeadMiss = originFetches;
      const h3 = await handleRequest(new Request(summaryUrl, { method: "HEAD" }), baseEnv, {}, at(3000));
      const g2 = await handleRequest(new Request(summaryUrl), baseEnv, {}, at(6000));
      const g2Json = await g2.json();
      ok(
        "HEAD でもキャッシュを共有し、TTL 内の後続 HEAD・GET はオリジンへ fetch しない",
        h2.status === 200 && afterHeadMiss === 4 && h3.status === 200 && (await h3.text()) === "" &&
          g2.status === 200 && g2Json.ok === true && originFetches === afterHeadMiss &&
          g2.headers.get("Cache-Control") === "no-store",
        `fetches=${originFetches}`
      );

      // TTL（12 秒）を過ぎた HEAD は再取得する
      await handleRequest(new Request(summaryUrl, { method: "HEAD" }), baseEnv, {}, at(mod.SUMMARY_CACHE_TTL_MS + 1));
      ok(
        "TTL 経過後の HEAD /api/summary はオリジンから再取得する",
        mod.SUMMARY_CACHE_TTL_MS === 12000 && originFetches === afterHeadMiss + 4,
        `ttl=${mod.SUMMARY_CACHE_TTL_MS} fetches=${originFetches}`
      );
    } finally {
      mod.resetSummaryCacheForTest();
    }

    // 12. メンテナンス回は稼働率・平均応答の分母／分子へ入れない
    const maintenanceKvStore = new Map();
    const maintenanceEnv = {
      ...baseEnv,
      STATUS_KV: {
        async get(key) {
          return maintenanceKvStore.has(key) ? maintenanceKvStore.get(key) : null;
        },
        async put(key, value) {
          maintenanceKvStore.set(key, String(value));
        },
      },
    };
    const st4 = await runHealthCheck(maintenanceEnv, okFetch, new Date("2026-12-19T04:05:00Z"), {
      maintenanceWindows: testWindows,
    });
    const history4 = buildHistorySummary(st4);
    const maintenanceDay = history4.daily.find((d) => d.date === "2026-12-19");
    const mixedHistory = buildHistorySummary({
      recent: [
        { status: "operational", ms: 100 },
        { status: "maintenance", ms: 900 },
      ],
      daily: {
        "2026-12-19": {
          total: 2,
          ok: 1,
          degraded: 0,
          outage: 0,
          maintenance: 1,
          latencySum: 100,
          latencyCount: 1,
        },
      },
    });
    const mixedDay = mixedHistory.daily.find((d) => d.date === "2026-12-19");
    ok(
      "メンテナンス中の Cron 回が稼働率・平均応答へ算入されず、履歴では明示される",
      st4.recent.length === 1 &&
        st4.recent[0].status === "maintenance" &&
        maintenanceDay?.maintenance === 1 &&
        maintenanceDay?.uptimePct === null &&
        maintenanceDay?.avgLatencyMs === null &&
        history4.checks === 0 &&
        history4.uptimePct === null &&
        history4.avgLatencyMs === null &&
        mixedHistory.checks === 1 &&
        mixedHistory.uptimePct === 100 &&
        mixedHistory.avgLatencyMs === 100 &&
        mixedDay?.total === 1 &&
        mixedDay?.maintenance === 1 &&
        mixedDay?.uptimePct === 100 &&
        mixedDay?.avgLatencyMs === 100
    );
  },
};
