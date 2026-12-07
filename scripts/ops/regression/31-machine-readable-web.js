"use strict";
// 回帰テスト [31] Phase 1 機械可読基盤（llms.txt / OpenAPI 3.1.1 / JSON-LD 拡張）
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

module.exports = {
  id: 31,
  async run(ctx) {
    const { ok, request, projectDir } = ctx;
    console.log("\n[31] 機械可読基盤（llms.txt / OpenAPI / JSON-LD）");

    // 1. webui/llms.txt の構造と Wiki 除外確認
    const llmsPath = path.join(projectDir, "webui", "llms.txt");
    const llmsExists = fs.existsSync(llmsPath);
    const llms = llmsExists ? fs.readFileSync(llmsPath, "utf8") : "";
    ok("webui/llms.txt が存在し H1 で始まる", llmsExists && llms.startsWith("# "));
    ok(
      "webui/llms.txt に OpenAPI URL を含み、Wiki リンクを含まない",
      llms.includes("https://koinoyamai.love/api/openapi.json")
        && !llms.includes("/wiki.php")
        && !llms.includes("/wiki.md")
    );

    // 2. GET /api/openapi.json のレスポンス・公開限定ポリシー確認
    const oa = await request("GET", "/api/openapi.json");
    const spec = oa.json;
    ok(
      "GET /api/openapi.json が 200・ACAO:*・openapi 3.1.1 を返す",
      oa.status === 200
        && oa.headers["access-control-allow-origin"] === "*"
        && String(oa.headers["content-type"] || "").includes("application/openapi+json")
        && spec && spec.openapi === "3.1.1",
      `status=${oa.status}, ct=${oa.headers["content-type"]}`
    );

    const pathKeys = spec && spec.paths ? Object.keys(spec.paths) : [];
    const requiredPublicPaths = [
      "/api/archive/search",
      "/api/archive/videos",
      "/api/events",
      "/api/history",
    ];
    ok(
      "OpenAPI に主要な公開読み取りパスが含まれる",
      requiredPublicPaths.every((p) => pathKeys.includes(p)),
      JSON.stringify(pathKeys)
    );

    const forbiddenPrefixes = ["/api/admin", "/api/internal", "/api/notify", "/api/user", "/auth/"];
    const hasForbiddenPath = pathKeys.some((p) => forbiddenPrefixes.some((pre) => p.startsWith(pre)));
    const writeMethods = ["post", "put", "delete", "patch"];
    const hasWriteMethod = pathKeys.some((p) => {
      const item = spec.paths[p] || {};
      return Object.keys(item).some((m) => writeMethods.includes(m.toLowerCase()));
    });
    ok(
      "OpenAPI に非公開パス・書き込み系メソッドを一切含まない",
      !hasForbiddenPath && !hasWriteMethod && pathKeys.length > 0
    );

    // 3. renderArchiveSsr の VideoObject / BroadcastEvent JSON-LD 拡張
    const mod = await import(pathToFileURL(path.join(projectDir, "scripts", "build", "render-pages.mjs")).href);
    const ar = mod.renderArchiveSsr({
      videos: [
        {
          video_id: "Qs2UPojkiSw",
          title: "晩酌ASMR配信",
          kind: "live_archive",
          stream_date_jst: "2026-10-23",
          stream_at_jst: "2026-10-23 23:00:29",
          duration_sec: 3661,
          view_count: 17937,
          categories: ["ASMR", "晩酌"],
          game_title: "テストゲーム",
          url: "https://www.youtube.com/watch?v=Qs2UPojkiSw",
        },
        {
          video_id: "h3fCMu_Yarg",
          title: "ショート動画",
          kind: "upload",
          stream_date_jst: "2026-04-18",
          duration_sec: 74,
          view_count: 10571,
          url: "https://www.youtube.com/watch?v=h3fCMu_Yarg",
        },
      ],
    });
    const ld = JSON.parse(ar.jsonLd);
    const items = ld && ld.mainEntity && ld.mainEntity.itemListElement;
    const liveItem = items && items[0];
    const uploadItem = items && items[1];

    ok(
      "live_archive の VideoObject に ISO 8601 日時・duration・embedUrl・description・interactionStatistic・BroadcastEvent が入る",
      !!liveItem
        && liveItem.uploadDate === "2026-10-23T23:00:29+09:00"
        && liveItem.duration === "PT1H1M1S"
        && liveItem.embedUrl === "https://www.youtube.com/embed/Qs2UPojkiSw"
        && typeof liveItem.description === "string" && liveItem.description.includes("晩酌ASMR配信")
        && liveItem.interactionStatistic && liveItem.interactionStatistic.userInteractionCount === 17937
        && liveItem.publication
        && liveItem.publication["@type"] === "BroadcastEvent"
        && liveItem.publication.isLiveBroadcast === true
        && liveItem.publication.startDate === "2026-10-23T23:00:29+09:00"
        && liveItem.publication.endDate === "2026-10-24T00:01:30+09:00",
      JSON.stringify(liveItem)
    );

    ok(
      "upload の VideoObject は日付のみを T00:00:00+09:00 に補完し BroadcastEvent を出さない",
      !!uploadItem
        && uploadItem.uploadDate === "2026-04-18T00:00:00+09:00"
        && uploadItem.duration === "PT1M14S"
        && uploadItem.publication === undefined,
      JSON.stringify(uploadItem)
    );

    // 4. 生成済み静的 HTML に <link rel="alternate" type="text/plain" href="/llms.txt" が含まれる
    const guideHtmlPath = path.join(projectDir, "webui", "guide.html");
    const guideHtml = fs.existsSync(guideHtmlPath) ? fs.readFileSync(guideHtmlPath, "utf8") : "";
    ok(
      "生成済み静的 HTML に llms.txt への alternate link が含まれる",
      guideHtml.includes('<link rel="alternate" type="text/plain" href="/llms.txt"')
    );
  },
};
