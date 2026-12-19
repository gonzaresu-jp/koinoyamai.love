"use strict";
// 回帰テスト [50] issue #283 プライバシー・情報漏えい対策
// 個人宛通知の公開履歴混入・削除済み字幕の露出・秘密情報の伝送経路を検証する。
// 攻撃手順は書かない（公開リポジトリ）。
const fs = require("fs");
const http = require("http");
const path = require("path");
const { pathToFileURL } = require("url");

module.exports = {
  id: 50,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[50] プライバシー対策（issue #283）");

    // ===== SEC-02: 個人宛通知を公開履歴へ載せない =====
    const notif = require(path.join(projectDir, "services", "notification.js"));
    ok(
      "個人宛(user-scheduler)は公開通知履歴の対象外",
      notif.isPublicNotification({ adminUser: "user-scheduler", isTargetedSend: true }) === false
    );
    ok(
      "宛先指定(clientId)は公開通知履歴の対象外",
      notif.isPublicNotification({ adminUser: "scheduler", isTargetedSend: true }) === false
    );
    ok(
      "全体ブロードキャストのみ公開通知履歴の対象",
      notif.isPublicNotification({ adminUser: "scheduler", isTargetedSend: false }) === true &&
        notif.isPublicNotification({ adminUser: "event-scheduler", isTargetedSend: false }) === true
    );
    const notifSrc = fs.readFileSync(path.join(projectDir, "services", "notification.js"), "utf8");
    ok(
      "notifications INSERT と history.json 更新・全体SSEが公開判定ガード内",
      /if \(isPublicNotification\(\{ adminUser, isTargetedSend \}\)\) \{[\s\S]*?INSERT INTO notifications[\s\S]*?scheduleHistoryJsonUpdate\(\)[\s\S]*?sendSseEvent/.test(notifSrc)
    );

    // ===== SEC-13: 削除済み字幕を公開 Q&A で参照しない =====
    const ragSrc = fs.readFileSync(path.join(projectDir, "routes", "rag.js"), "utf8");
    ok(
      "公開 /api/ask は include_deleted を渡さない（管理者経路のみ）",
      /includeDeleted: allowR18Only === true/.test(ragSrc) &&
        /if \(includeDeleted === true\) params\.include_deleted = "1"/.test(ragSrc) &&
        !/include_deleted: \"1\"/.test(ragSrc)
    );
    const rag = require(path.join(projectDir, "routes", "rag.js"));
    const publicVideoIds = new Set(["abcdefghijk"]);
    const publicHitFilter = rag.filterPublicRagHits([
      { payload: { source: "minutes", video_id: "abcdefghijk" } },
      { payload: { source: "minutes", video_id: "deleted12345" } },
      { payload: { source: "notifications", video_id: "deleted12345" } },
    ], publicVideoIds);
    ok(
      "公開RAGは公開カタログ外の minutes ヒットを除外する",
      publicHitFilter.length === 2 &&
        publicHitFilter.some((h) => h.payload.source === "minutes" && h.payload.video_id === "abcdefghijk") &&
        publicHitFilter.some((h) => h.payload.source === "notifications")
    );
    ok(
      "公開カタログ未取得時は minutes ヒットを fail-closed で除外する",
      rag.filterPublicRagHits([{ payload: { source: "minutes", video_id: "abcdefghijk" } }], null).length === 0
    );
    ok(
      "公開 /api/search と /api/ask の minutes 参照は公開カタログで絞り込んだヒットを使う",
      /filterPublicRagHits\(hits, getPublicArchiveVideoIds\(\)\)/.test(ragSrc) &&
        /const visibleHits = allowR18Only === true \? hits : filterPublicRagHits\(hits, publicVideoIds\)/.test(ragSrc) &&
        /const minuteHits = visibleHits\s*\.filter/.test(ragSrc) &&
        !/const minuteHits = hits\b/.test(ragSrc)
    );
    ok(
      "ローカルLLM経路へ外部プロバイダ用キーを送らない",
      /apiKey: process\.env\.RAG_CHAT_LOCAL_API_KEY \|\| ""/.test(ragSrc)
    );

    // ===== SEC-13: 公開検索の共通レート制限・クエリ長上限 =====
    const {
      MAX_SEARCH_QUERY_CHARS,
      createSearchLimiter,
      limitSearchWhen,
    } = require(path.join(projectDir, "lib", "search-limit.js"));
    ok("公開検索のクエリ長上限が 100 文字", MAX_SEARCH_QUERY_CHARS === 100);

    const invoked = [];
    const fakeLimiter = (_req, _res, next) => { invoked.push("limited"); next(); };
    const mw = limitSearchWhen((req) => req.query && req.query.mode === "semantic", fakeLimiter);
    mw({ query: { mode: "keyword" } }, {}, () => invoked.push("skip"));
    mw({ query: { mode: "semantic" } }, {}, () => invoked.push("skip"));
    ok(
      "負荷の高いモードだけ制限を適用し、keyword は通す",
      invoked.filter((v) => v === "limited").length === 1 &&
        invoked.filter((v) => v === "skip").length === 2
    );

    // 実際の express app で制限が発動することを確認する（3回目で 429）
    const express = require(path.join(projectDir, "node_modules", "express"));
    const app = express();
    app.get("/search", createSearchLimiter({ max: 2 }), (_req, res) => res.json({ ok: true }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    const hit = () => new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/search" }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      }).on("error", reject);
    });
    try {
      const codes = [await hit(), await hit(), await hit()];
      ok(
        "検索レート制限が 200,200,429 で発動する",
        codes[0] === 200 && codes[1] === 200 && codes[2] === 429,
        `codes=${codes.join(",")}`
      );
    } finally {
      await new Promise((r) => server.close(r));
    }

    // ===== SEC-15: 内部トークンのヘッダ専用化 =====
    const internalSrc = fs.readFileSync(path.join(projectDir, "routes", "user-internal.js"), "utf8");
    ok("内部APIがクエリトークンを受理しない", !/req\.query\.token/.test(internalSrc));
    const twSrc = fs.readFileSync(path.join(projectDir, "src", "scrapers", "twitter.js"), "utf8");
    ok("scraperがトークンをクエリに載せない", !/token:\s*SCHEDULE_TOKEN/.test(twSrc));

    // ===== SEC-15: pi-vector-service の fail-open 認証 =====
    const pv = require(path.join(projectDir, "pi-vector-service", "server.js"));
    ok(
      "キー無し＋外部ホスト指定は起動拒否",
      pv.resolveBindHost({ apiKey: "", host: "0.0.0.0" }) === null &&
        pv.resolveBindHost({ apiKey: "", host: "192.168.1.10" }) === null
    );
    ok(
      "キー無しは loopback のみ / キーありは既定 0.0.0.0",
      pv.resolveBindHost({ apiKey: "" }) === "127.0.0.1" &&
        pv.resolveBindHost({ apiKey: "k" }) === "0.0.0.0" &&
        pv.resolveBindHost({ apiKey: "k", host: "127.0.0.1" }) === "127.0.0.1"
    );
    ok(
      "APIキー比較が定数時間で空キーを拒否する",
      pv.isAuthorized("secret", "secret") === true &&
        pv.isAuthorized("wrong", "secret") === false &&
        pv.isAuthorized("", "") === false
    );
    const pvSrc = fs.readFileSync(path.join(projectDir, "pi-vector-service", "server.js"), "utf8");
    ok(
      "キー設定時のみ認証を要求し、待ち受け先は解決した host を使う",
      /req\.url !== "\/health" && API_KEY && !isAuthorized/.test(pvSrc) &&
        /server\.listen\(PORT, bindHost/.test(pvSrc)
    );

    // ===== SEC-15: メディアDLのホスト・サイズ制限と TLS 検証 =====
    const ms = require(path.join(projectDir, "src", "scrapers", "twitter-media-saver.js"));
    ok(
      "twimg.com とそのサブドメインの HTTPS のみ許可",
      ms.isAllowedMediaHost("https://pbs.twimg.com/media/a.jpg") === true &&
        ms.isAllowedMediaHost("https://video.twimg.com/a.mp4") === true &&
        ms.isAllowedMediaHost("http://pbs.twimg.com/a.jpg") === false &&
        ms.isAllowedMediaHost("https://evil-twimg.com/a.jpg") === false &&
        ms.isAllowedMediaHost("https://example.com/?u=pbs.twimg.com") === false
    );
    const mediaSrc = fs.readFileSync(path.join(projectDir, "src", "scrapers", "twitter-media-saver.js"), "utf8");
    ok(
      "yt-dlp の TLS 検証無効化を除去しサイズ上限を設定",
      !mediaSrc.includes("--no-check-certificates") && mediaSrc.includes("--max-filesize")
    );
    const MiB = 1024 * 1024;
    ok(
      "メディアサイズ上限は MB 指定をバイトへ換算し、非数値・0以下・非有限値は既定値へフォールバック",
      ms.mediaLimitBytesFromMb("20", 1) === 20 * MiB &&
        ms.mediaLimitBytesFromMb("1.5", 1) === Math.floor(1.5 * MiB) &&
        ms.mediaLimitBytesFromMb(undefined, 20) === 20 * MiB &&
        ms.mediaLimitBytesFromMb("", 20) === 20 * MiB &&
        ms.mediaLimitBytesFromMb("abc", 20) === 20 * MiB &&
        ms.mediaLimitBytesFromMb("0", 20) === 20 * MiB &&
        ms.mediaLimitBytesFromMb("-5", 20) === 20 * MiB &&
        ms.mediaLimitBytesFromMb("Infinity", 200) === 200 * MiB &&
        Number.isSafeInteger(ms.mediaLimitBytesFromMb("1e300", 20))
    );
    ok(
      "メディア上限の環境変数名は MB 単位で統一（BYTES 名で MB 換算しない）",
      !mediaSrc.includes("TWITTER_MEDIA_MAX_IMAGE_BYTES") &&
        mediaSrc.includes("TWITTER_MEDIA_MAX_IMAGE_MB") &&
        /'--max-filesize', String\(MAX_VIDEO_BYTES\)/.test(mediaSrc)
    );

    // ===== SEC-15: 運用スクリプトの Bot トークンを -K 経由に =====
    const opsDir = path.join(projectDir, "scripts", "ops");
    const opsScripts = [
      "healthcheck.sh",
      "backup-offsite.sh",
      "verify-backup.sh",
      "db-maintenance.sh",
      "dep-update-pr.sh",
      "log-anomaly.sh",
      "node-version-check.sh",
    ];
    const leaked = opsScripts.filter((f) =>
      /Authorization: Bot \$DISCORD_BOT_TOKEN/.test(fs.readFileSync(path.join(opsDir, f), "utf8")));
    const configPattern = /-K <\(printf 'header = "Authorization: Bot %s"/;
    const discordAlert = fs.readFileSync(path.join(opsDir, "discord-alert.sh"), "utf8");
    const usingConfig = opsScripts.filter((f) => {
      const src = fs.readFileSync(path.join(opsDir, f), "utf8");
      return configPattern.test(src) || (/\bsend_discord_alert\b/.test(src) && configPattern.test(discordAlert));
    });
    ok(
      "Discord Bot トークンが curl 引数に露出せず -K 経由",
      leaked.length === 0 && usingConfig.length === opsScripts.length,
      `leaked=${leaked.join(",")} usingConfig=${usingConfig.length}/${opsScripts.length}`
    );

    // ===== SEC-13: status Worker /api/summary の短い共有キャッシュ =====
    const mod = await import(pathToFileURL(path.join(projectDir, "workers", "status", "src", "index.js")).href);
    mod.resetSummaryCacheForTest();
    ok(
      "summary キャッシュ TTL が 10〜15 秒",
      mod.SUMMARY_CACHE_TTL_MS >= 10000 && mod.SUMMARY_CACHE_TTL_MS <= 15000
    );
    const kv = new Map();
    const cacheEnv = {
      ASSETS: { async fetch() { return new Response("x"); } },
      STATUS_KV: {
        async get(k) { return kv.has(k) ? kv.get(k) : null; },
        async put(k, v) { kv.set(k, String(v)); },
      },
      ORIGIN_BASE_URL: "https://koinoyamai.love",
    };
    let fetchCount = 0;
    const countingFetch = async (url) => {
      fetchCount++;
      if (url.endsWith("/api/health")) return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
      if (url.endsWith("/api/system-info")) return new Response(JSON.stringify({ cpu: { usagePercent: 1 } }), { status: 200 });
      if (url.endsWith("/api/scraper-status")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
      if (url.endsWith("/api/ai-usage")) return new Response(JSON.stringify({}), { status: 200 });
      return new Response("Not Found", { status: 404 });
    };
    const summaryUrl = "https://status.koinoyamai.love/api/summary";
    const t0 = new Date("2026-12-19T09:00:00Z");
    await mod.handleRequest(new Request(summaryUrl), cacheEnv, {}, { fetch: countingFetch, now: t0 });
    await mod.handleRequest(new Request(summaryUrl), cacheEnv, {}, { fetch: countingFetch, now: new Date(t0.getTime() + 3000) });
    ok("同一 isolate 内 3 秒後の再リクエストはオリジンへ再 fetch しない", fetchCount === 4, `fetchCount=${fetchCount}`);
    const headRes = await mod.handleRequest(new Request(summaryUrl, { method: "HEAD" }), cacheEnv, {}, { fetch: countingFetch, now: new Date(t0.getTime() + 3000) });
    ok("/api/summary のキャッシュヒットでも HEAD は空ボディ", headRes.status === 200 && (await headRes.text()) === "", `fetchCount=${fetchCount}`);
    await mod.handleRequest(new Request(summaryUrl), cacheEnv, {}, { fetch: countingFetch, now: new Date(t0.getTime() + 20000) });
    ok("TTL 超過後は再 fetch する", fetchCount === 8, `fetchCount=${fetchCount}`);
    // 別の env 参照（同一 ORIGIN_BASE_URL）でも解決済み payload のキャッシュを共有する（WeakMap(env) ではなく origin キー）
    mod.resetSummaryCacheForTest();
    fetchCount = 0;
    const firstBody = await (await mod.handleRequest(new Request(summaryUrl), cacheEnv, {}, { fetch: countingFetch, now: t0 })).json();
    const otherEnvRes = await mod.handleRequest(new Request(summaryUrl), { ...cacheEnv }, {}, { fetch: countingFetch, now: new Date(t0.getTime() + 1000) });
    const otherEnvBody = await otherEnvRes.json();
    ok(
      "別の env 参照でも同一オリジンなら解決済み payload を共有し再 fetch しない",
      fetchCount === 4 && otherEnvRes.status === 200 && otherEnvBody.checkedAt === firstBody.checkedAt,
      `fetchCount=${fetchCount}`
    );
    // キャッシュ未ヒット時の HEAD も空ボディ
    mod.resetSummaryCacheForTest();
    fetchCount = 0;
    const headMissRes = await mod.handleRequest(new Request(summaryUrl, { method: "HEAD" }), cacheEnv, {}, { fetch: countingFetch, now: t0 });
    ok("/api/summary のキャッシュ未ヒット時も HEAD は空ボディ", headMissRes.status === 200 && (await headMissRes.text()) === "", `fetchCount=${fetchCount}`);
    // workerd の I/O コンテキスト制約: リクエストを跨いで in-flight Promise を共有しない（解決済みデータのみキャッシュ）
    const statusSrc = fs.readFileSync(path.join(projectDir, "workers", "status", "src", "index.js"), "utf8");
    ok(
      "status Worker はリクエスト跨ぎの in-flight Promise を保持しない",
      !/InFlight/.test(statusSrc) && /summaryCacheByOrigin\.set\(cacheKey, \{ at: nowMs, payload \}\)/.test(statusSrc)
    );
    mod.resetSummaryCacheForTest();
    let concurrentFetchCount = 0;
    const delayedFetch = async (url) => {
      concurrentFetchCount++;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return countingFetch(url);
    };
    const concurrent = await Promise.all([
      mod.handleRequest(new Request(summaryUrl), cacheEnv, {}, { fetch: delayedFetch, now: t0 }),
      mod.handleRequest(new Request(summaryUrl), { ...cacheEnv }, {}, { fetch: delayedFetch, now: t0 }),
    ]);
    ok(
      "同時のキャッシュ未ヒットは各リクエストが自身で取得し、いずれも 200 を返す",
      concurrentFetchCount === 8 && concurrent.every((r) => r.status === 200),
      `fetchCount=${concurrentFetchCount}`
    );
    mod.resetSummaryCacheForTest();
  },
};
