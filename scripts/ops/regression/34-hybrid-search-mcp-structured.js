"use strict";
// 回帰テスト [34] Phase 4: 全文×ベクトル ハイブリッド検索 (RRF) ＆ MCP 構造化出力
const fs = require("fs");
const http = require("http");
const path = require("path");

module.exports = {
  id: 34,
  async run(ctx) {
    const { ok, request, projectDir } = ctx;
    console.log("\n[34] ハイブリッド検索 (RRF) ＆ MCP 構造化出力（outputSchema / structuredContent）");

    const hsMod = require(path.join(projectDir, "services", "hybrid-search.js"));
    const mcp = require(path.join(projectDir, "routes", "mcp.js"));
    const archiveRoute = require(path.join(projectDir, "routes", "archive.js"));
    const openapi = require(path.join(projectDir, "routes", "openapi.js"));
    const express = require(path.join(projectDir, "node_modules", "express"));

    // 1. fuseRrf 純粋関数テスト
    const kwHits = hsMod.normalizeKeywordHits({
      total_hits: 2,
      videos: {
        VidAAAAAAAA: { title: "配信A", stream_date_jst: "2026-11-01" },
      },
      transcript: [
        { video_id: "VidAAAAAAAA", start_ms: 42000, snippet: "<mark>テスト</mark>会話" },
      ],
    }).hits;
    const semHits = hsMod.normalizeSemanticHits([
      {
        id: 1,
        score: 0.72,
        payload: {
          video_id: "VidBBBBBBBB",
          title: "配信B",
          topic: "睡眠雑談",
          summary: "ぐっすり寝た話",
          start_ms: 95000,
          stream_date_jst: "2026-11-02",
        },
      },
      {
        id: 2,
        score: 0.65,
        payload: {
          video_id: "VidAAAAAAAA",
          title: "配信A",
          topic: "追加トーク",
          summary: "両方にヒットする配信",
          start_ms: 120000,
          stream_date_jst: "2026-11-01",
        },
      },
      {
        id: 3,
        score: 0.12, // minSemanticScore 0.30 未満なので除外
        payload: { video_id: "VidCCCCCCCC", title: "低スコア", summary: "noise" },
      },
    ]);
    const fused = hsMod.fuseRrf(kwHits, semHits, { rrfK: 60, limit: 10 });
    const expectedVidAScore = Number((1 / 61 + 1 / 62).toFixed(6));
    ok(
      "fuseRrf が両ソース一致動画を最上位にし、低スコア除外・?t= URL・サムネイルURLを正しく組み立てる",
      fused.hits.length === 2
        && fused.hits[0].video_id === "VidAAAAAAAA"
        && fused.hits[0].rrf_score === expectedVidAScore
        && fused.hits[0].sources.join(",") === "keyword,semantic"
        && !fused.hits[0].excerpt.includes("<mark>")
        && fused.hits[1].video_id === "VidBBBBBBBB"
        && fused.hits[1].url === "https://www.youtube.com/watch?v=VidBBBBBBBB&t=95s"
        && fused.hits[1].thumbnail_url === "https://koinoyamai.love/api/archive/thumbnail/VidBBBBBBBB"
        && fused.hits[1].timestamp_sec === 95,
      JSON.stringify(fused)
    );

    // 2. hybridSearch: 並列実行・LRU/inflight合流・author/chat自動バイパス・カテゴリフィルタ
    let embedCalls = 0;
    let vectorSearchCalls = 0;
    let kwCalls = 0;
    const sampleVectors = [
      {
        id: 10,
        score: 0.81,
        payload: { video_id: "VidSong1111", title: "歌枠", topic: "お気に入りの曲", summary: "バラード中心", start_ms: 60000, stream_date_jst: "2026-11-10" },
      },
      {
        id: 11,
        score: 0.77,
        payload: { video_id: "VidGame2222", title: "ホラゲ", topic: "絶叫シーン", summary: "ビビりまくる回", start_ms: 30000, stream_date_jst: "2026-11-11" },
      },
    ];
    const hsNormal = hsMod.createHybridSearch({
      archiveClient: {
        searchTimeoutMs: 1000,
        fetchJson: async () => {
          kwCalls++;
          return {
            ok: true,
            status: 200,
            body: {
              total_hits: 1,
              videos: { VidGame2222: { title: "ホラゲ", stream_date_jst: "2026-11-11" } },
              transcript: [{ video_id: "VidGame2222", start_ms: 15000, snippet: "びっくりした" }],
            },
          };
        },
      },
      embeddings: {
        isEnabled: () => true,
        embedQuery: async () => {
          embedCalls++;
          await new Promise((r) => setTimeout(r, 15));
          return [0.1, 0.2, 0.3];
        },
      },
      vectordb: {
        isEnabled: () => true,
        search: async () => {
          vectorSearchCalls++;
          return sampleVectors;
        },
      },
      getArchiveSnapshot: () => ({
        videos: [
          { video_id: "VidSong1111", categories: ["歌枠"] },
          { video_id: "VidGame2222", categories: ["Game"] },
        ],
      }),
    });

    const [p1, p2] = await Promise.all([
      hsNormal.search({ q: "ホラー", mode: "hybrid", limit: 10 }),
      hsNormal.search({ q: "ホラー", mode: "hybrid", limit: 10 }),
    ]);
    const p3 = await hsNormal.search({ q: "ホラー", mode: "hybrid", category: "歌枠", limit: 10 });
    ok(
      "hybridSearch が inflight 合流・LRU キャッシュ・カテゴリフィルタを行う",
      p1.ok && p2.ok
        && p1.effective_mode === "hybrid"
        && p1.semantic_status === "ok"
        && embedCalls === 1
        && vectorSearchCalls === 1
        && kwCalls === 3
        && p3.body.semantic.length === 1
        && p3.body.semantic[0].video_id === "VidSong1111",
      JSON.stringify({ embedCalls, vectorSearchCalls, kwCalls, p3Sem: p3.body?.semantic })
    );

    const chatBypass = await hsNormal.search({ q: "草", kind: "chat", mode: "hybrid" });
    const authorBypass = await hsNormal.search({ author: "リスナー", mode: "hybrid" });
    ok(
      "kind=chat や author 指定時は自動で keyword 検索へ切り替える（semantic_status=skipped）",
      chatBypass.ok && chatBypass.effective_mode === "keyword" && !chatBypass.fallback && chatBypass.semantic_status === "skipped"
        && authorBypass.ok && authorBypass.effective_mode === "keyword" && !authorBypass.fallback && authorBypass.semantic_status === "skipped"
        && embedCalls === 1,
      JSON.stringify({ chatBypass: chatBypass.semantic_status, authorBypass: authorBypass.semantic_status, embedCalls })
    );

    // 3. タイムアウト＆障害フォールバック
    const hsTimeout = hsMod.createHybridSearch({
      vectorTimeoutMs: 40,
      archiveClient: {
        searchTimeoutMs: 1000,
        fetchJson: async () => ({
          ok: true,
          status: 200,
          body: { total_hits: 1, videos: { VidKwOnly11: { title: "KWのみ" } }, title: [{ video_id: "VidKwOnly11", title: "KWのみ" }] },
        }),
      },
      embeddings: {
        isEnabled: () => true,
        embedQuery: async () => {
          await new Promise((r) => setTimeout(r, 200));
          return [0.1];
        },
      },
      vectordb: { isEnabled: () => true, search: async () => [] },
      getArchiveSnapshot: () => null,
    });
    const toRes = await hsTimeout.search({ q: "テスト", mode: "hybrid" });
    ok(
      "ベクトル検索タイムアウト時は全文検索のみへ自動フォールバックする",
      toRes.ok && toRes.effective_mode === "keyword" && toRes.fallback === true && toRes.semantic_status === "timeout" && toRes.hits.length === 1,
      JSON.stringify({ ok: toRes.ok, effective: toRes.effective_mode, fallback: toRes.fallback, status: toRes.semantic_status })
    );

    const hsDisabled = hsMod.createHybridSearch({
      archiveClient: {
        searchTimeoutMs: 1000,
        fetchJson: async () => ({ ok: false, status: 503, circuitOpen: true, body: { error: "down" } }),
      },
      embeddings: { isEnabled: () => false },
      vectordb: { isEnabled: () => false },
      getArchiveSnapshot: () => null,
    });
    const semDown = await hsDisabled.search({ q: "テスト", mode: "semantic" });
    ok(
      "ベクトル無効時に mode=semantic は 503 semantic_unavailable を返す",
      !semDown.ok && semDown.status === 503 && semDown.error === "semantic_unavailable",
      JSON.stringify(semDown)
    );

    const hsKwDownSemOk = hsMod.createHybridSearch({
      archiveClient: {
        searchTimeoutMs: 1000,
        fetchJson: async () => ({ ok: false, status: 503, circuitOpen: true, body: { error: "nassy down" } }),
      },
      embeddings: { isEnabled: () => true, embedQuery: async () => [0.5, 0.5] },
      vectordb: { isEnabled: () => true, search: async () => [sampleVectors[0]] },
      getArchiveSnapshot: () => null,
    });
    const semFallback = await hsKwDownSemOk.search({ q: "バラード", mode: "hybrid" });
    ok(
      "nassy 障害時にベクトル検索が生きている場合は semantic 結果でフォールバック継続する",
      semFallback.ok && semFallback.effective_mode === "semantic" && semFallback.fallback === true && semFallback.hits.length === 1,
      JSON.stringify(semFallback)
    );

    // 4. HTTP GET /api/archive/search?mode=... 検証（実アプリで不正値 400 + 分離アプリで hybrid 200）
    const badModeHttp = await request("GET", "/api/archive/search?q=test&mode=invalid_mode");
    ok("GET /api/archive/search?mode=不正値 が 400 を返す", badModeHttp.status === 400, `got ${badModeHttp.status}`);

    const appArc = express();
    archiveRoute.register(appArc, { hybridSearch: hsNormal });
    const srvArc = http.createServer(appArc);
    const portArc = await new Promise((r) => srvArc.listen(0, "127.0.0.1", () => r(srvArc.address().port)));
    try {
      const arcRes = await fetch(`http://127.0.0.1:${portArc}/api/archive/search?q=${encodeURIComponent("テスト")}&mode=hybrid`);
      const arcJson = await arcRes.json();
      ok(
        "GET /api/archive/search?mode=hybrid が RRF 結果と semantic 配列を 200 で返す",
        arcRes.status === 200 && arcJson.effective_mode === "hybrid" && Array.isArray(arcJson.semantic) && Array.isArray(arcJson.hits) && arcJson.hits[0].rrf_score > 0,
        JSON.stringify({ status: arcRes.status, effective: arcJson.effective_mode, hits: arcJson.hits?.length })
      );
    } finally {
      await new Promise((r) => srvArc.close(r));
    }

    // 5. MCP POST /api/mcp: outputSchema + structuredContent + エラー応答検証
    const mockDb = {
      all(sql, _params, cb) {
        if (String(sql).includes("FROM events")) {
          return cb(null, [{
            id: 42,
            title: "テスト歌枠",
            start_time: "2026-12-05 21:00:00",
            end_time: null,
            url: "https://www.youtube.com/watch?v=Qs2UPojkiSw",
            platform: "youtube",
            event_type: "live",
            description: "歌います",
            status: "scheduled",
          }]);
        }
        return cb(null, [{ start_ms: 12000, end_ms: 60000, topic: "オープニング", summary: "あいさつ" }]);
      },
    };
    const videosQueries = [];
    const stubClient = {
      searchTimeoutMs: 1000,
      fetchJson: async (p) => {
        if (p.startsWith("/api/videos")) {
          const u = new URL(p, "http://x");
          const limit = Math.min(100, Number(u.searchParams.get("limit")) || 10);
          const offset = Number(u.searchParams.get("offset")) || 0;
          videosQueries.push(`limit=${limit}&offset=${offset}`);
          const all = [
            {
              video_id: "Qs2UPojkiSw",
              title: "テスト動画",
              kind: "live_archive",
              stream_at_jst: "2026-12-01 21:00:00",
              duration_sec: 3600,
              categories: ["歌枠"],
              has_transcript: true,
              has_chapters: true,
              has_minutes: true,
            },
            {
              video_id: "VidOffset11",
              title: "2本目の動画",
              kind: "live_archive",
              stream_at_jst: "2026-11-30 21:00:00",
              duration_sec: 1800,
              categories: ["雑談"],
              has_transcript: false,
              has_chapters: false,
              has_minutes: false,
            },
          ];
          return {
            ok: true,
            status: 200,
            body: { total: all.length, videos: all.slice(offset, offset + limit) },
          };
        }
        if (p.startsWith("/api/video/")) {
          return {
            ok: true,
            status: 200,
            body: {
              video_id: "Qs2UPojkiSw",
              title: "テスト動画",
              kind: "live_archive",
              stream_at_jst: "2026-12-01 21:00:00",
              duration_sec: 3600,
              view_count: 1000,
              like_count: 200,
              categories: ["歌枠"],
            },
          };
        }
        if (p.startsWith("/api/chapters/")) {
          return { ok: true, status: 200, body: { chapters: [{ time_sec: 0, title: "開始" }] } };
        }
        return { ok: false, status: 404, body: {} };
      },
    };

    const appMcp = express();
    appMcp.use(express.json());
    mcp.register(appMcp, mockDb, {
      client: stubClient,
      hybridSearch: hsNormal,
      searchRateBuckets: new Map(),
      skipSnapshots: true,
    });
    const srvMcp = http.createServer(appMcp);
    const portMcp = await new Promise((r) => srvMcp.listen(0, "127.0.0.1", () => r(srvMcp.address().port)));
    const callMcp = (method, params) =>
      fetch(`http://127.0.0.1:${portMcp}/api/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }).then((r) => r.json());

    try {
      const listJson = await callMcp("tools/list", {});
      const tools = listJson?.result?.tools || [];
      const allHaveOutputSchema = tools.length === 5 && tools.every((t) => t.outputSchema && typeof t.outputSchema === "object");
      ok("MCP tools/list で全 5 ツールに outputSchema が定義されている", allHaveOutputSchema, JSON.stringify(tools.map((t) => ({ name: t.name, hasOut: Boolean(t.outputSchema) }))));

      const sRes = await callMcp("tools/call", { name: "search_archive", arguments: { q: "テスト", mode: "hybrid" } });
      const sOut = sRes?.result?.structuredContent;
      ok(
        "MCP search_archive が structuredContent + content の両方を返す",
        !sRes?.result?.isError && sOut && sOut.effective_mode === "hybrid" && Array.isArray(sOut.hits) && sOut.hits[0].thumbnail_url && Array.isArray(sOut.hits[0].sources),
        JSON.stringify(sRes?.result)
      );

      const schRes = await callMcp("tools/call", { name: "get_schedule", arguments: { days_ahead: 7 } });
      const recRes = await callMcp("tools/call", { name: "get_recent_streams", arguments: { limit: 5 } });
      const infRes = await callMcp("tools/call", { name: "get_stream_info", arguments: { stream_id: "Qs2UPojkiSw" } });
      const errRes = await callMcp("tools/call", { name: "search_archive", arguments: {} });
      ok(
        "MCP get_schedule / get_recent_streams / get_stream_info が structuredContent を返し、エラー応答は isError:true で structuredContent なし",
        !schRes?.result?.isError && schRes?.result?.structuredContent?.events?.length === 1
          && !recRes?.result?.isError && recRes?.result?.structuredContent?.streams?.[0]?.thumbnail_url === "https://koinoyamai.love/api/archive/thumbnail/Qs2UPojkiSw"
          && !infRes?.result?.isError && infRes?.result?.structuredContent?.minutes_count === 1 && infRes?.result?.structuredContent?.chapters?.chapters?.length === 1
          && errRes?.result?.isError === true && !errRes?.result?.structuredContent,
        JSON.stringify({ sch: schRes?.result?.isError, rec: recRes?.result?.isError, inf: infRes?.result?.isError, err: errRes?.result })
      );

      // 5a. get_recent_streams の offset（2026-12-04 MCP ビューア「もっと見る」対応）
      const recOffsetRes = await callMcp("tools/call", { name: "get_recent_streams", arguments: { limit: 1, offset: 1 } });
      const recOffsetOut = recOffsetRes?.result?.structuredContent;
      const recBadOffsetRes = await callMcp("tools/call", { name: "get_recent_streams", arguments: { limit: 1, offset: -1 } });
      ok(
        "MCP get_recent_streams の offset が上流 /api/videos へ渡されて2件目を返し、offset=-1 はバリデーションで弾かれる",
        !recOffsetRes?.result?.isError
          && recOffsetOut?.total === 2
          && recOffsetOut?.returned === 1
          && recOffsetOut?.streams?.[0]?.video_id === "VidOffset11"
          && videosQueries.includes("limit=1&offset=1")
          && recBadOffsetRes?.result?.isError === true,
        JSON.stringify({ out: recOffsetOut, queries: videosQueries, bad: recBadOffsetRes?.result?.isError })
      );

      // 5b. get_recent_streams の offset（スナップショット経路。上流 /api/videos は叩かない）
      {
        const snapMod = require(path.join(projectDir, "services", "archive-snapshot.js"));
        snapMod._setArchiveSnapshotForTest({
          version: 1,
          total: 2,
          stats: {},
          videos: [
            { video_id: "Qs2UPojkiSw", title: "テスト動画", stream_at_jst: "2026-12-01 21:00:00", categories: ["歌枠"] },
            { video_id: "VidOffset11", title: "2本目の動画", stream_at_jst: "2026-11-30 21:00:00", categories: ["雑談"] },
          ],
        });
        const appSnap = express();
        appSnap.use(express.json());
        mcp.register(appSnap, null, { client: stubClient, searchRateBuckets: new Map() });
        const srvSnap = http.createServer(appSnap);
        const portSnap = await new Promise((r) => srvSnap.listen(0, "127.0.0.1", () => r(srvSnap.address().port)));
        try {
          const snapRes = await fetch(`http://127.0.0.1:${portSnap}/api/mcp`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 9,
              method: "tools/call",
              params: { name: "get_recent_streams", arguments: { limit: 1, offset: 1 } },
            }),
          }).then((r) => r.json());
          const snapOut = snapRes?.result?.structuredContent;
          ok(
            "MCP get_recent_streams の offset がスナップショット経路でも機能し2件目を返す（上流は追加叩かれない）",
            !snapRes?.result?.isError
              && snapOut?.total === 2
              && snapOut?.returned === 1
              && snapOut?.streams?.[0]?.video_id === "VidOffset11"
              && videosQueries.length === 2,
            JSON.stringify({ out: snapOut, queries: videosQueries })
          );
        } finally {
          snapMod._setArchiveSnapshotForTest(null);
          await new Promise((r) => srvSnap.close(r));
        }
      }
    } finally {
      await new Promise((r) => srvMcp.close(r));
    }

    // 5b. opts.hybridSearch / opts.client 未指定の本番経路で getHybridSearch() シングルトンが共有されること
    {
      const singleton = hsMod.getHybridSearch();
      const origSearch = singleton.search;
      let sharedSearchCalls = 0;
      singleton.search = async () => {
        sharedSearchCalls++;
        return {
          ok: true,
          status: 200,
          mode: "hybrid",
          effective_mode: "hybrid",
          fallback: false,
          semantic_status: "ok",
          rrf_k: 60,
          total: 0,
          returned: 0,
          hits: [],
        };
      };
      const appDefault = express();
      appDefault.use(express.json());
      mcp.register(appDefault, null, { searchRateBuckets: new Map() });
      const srvDefault = http.createServer(appDefault);
      const portDefault = await new Promise((r) => srvDefault.listen(0, "127.0.0.1", () => r(srvDefault.address().port)));
      try {
        for (let i = 0; i < 2; i++) {
          await fetch(`http://127.0.0.1:${portDefault}/api/mcp`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: i + 1,
              method: "tools/call",
              params: { name: "search_archive", arguments: { q: "シングルトン" } },
            }),
          }).then((r) => r.json());
        }
        ok(
          "MCP register() の標準経路で getHybridSearch() シングルトンがリクエスト間で共有される",
          sharedSearchCalls === 2,
          `sharedSearchCalls=${sharedSearchCalls}`
        );
      } finally {
        singleton.search = origSearch;
        await new Promise((r) => srvDefault.close(r));
      }
    }

    // 6. OpenAPI・ドキュメント・UI 生成物確認
    const spec = openapi.buildOpenApiSpec();
    const searchParams = spec?.paths?.["/api/archive/search"]?.get?.parameters || [];
    const hasModeParam = searchParams.some((p) => p.name === "mode" && Array.isArray(p.schema?.enum) && p.schema.enum.includes("hybrid"));
    const archiveHtml = fs.readFileSync(path.join(projectDir, "webui", "archive.fallback.html"), "utf8");
    const designDocExists = fs.existsSync(path.join(projectDir, "docs", "tasks", "phase4-hybrid-search-mcp-apps.md"));
    ok(
      "OpenAPI mode 定義・生成済み webui/archive.fallback.html の #ar-mode・Phase 4 設計書が揃っている",
      hasModeParam && archiveHtml.includes('id="ar-mode"') && designDocExists,
      `hasModeParam=${hasModeParam}, hasArMode=${archiveHtml.includes('id="ar-mode"')}, designDoc=${designDocExists}`
    );
  },
};
