"use strict";
// 回帰テスト [64] アーカイブ検索コールド高速化（並列種別取得・永続キャッシュ・無効化・部分応答明示・hybrid サーキットブレーカー）＆ /wiki ルーティング（#375 / #380）
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const vm = require("vm");

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

/** webui/js/archive.js を軽量 DOM モック上で動かし、部分応答 UI 表示を検証する */
function runArchiveUiSandbox(projectDir, { search = "?q=テスト", fetchHandler }) {
  const code = fs.readFileSync(path.join(projectDir, "webui", "js", "archive.js"), "utf8");
  const elements = new Map();
  const makeEl = (id) => {
    const el = {
      id,
      value: "",
      textContent: "",
      innerHTML: "",
      hidden: false,
      disabled: false,
      dataset: {},
      listeners: {},
      classList: { toggle() {}, add() {}, remove() {} },
      addEventListener(ev, fn) { this.listeners[ev] = fn; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      getAttribute() { return null; },
      setAttribute() {},
      getBoundingClientRect() { return { top: 0 }; },
      focus() {},
    };
    elements.set(id, el);
    return el;
  };
  [
    "ar-form", "ar-q", "ar-author", "ar-author-wrap", "ar-kind", "ar-kind-wrap",
    "ar-mode", "ar-mode-wrap", "ar-mode-note", "ar-category", "ar-sort", "ar-sort-hits",
    "ar-clear", "ar-clear-wrap", "ar-results", "ar-status", "ar-pager",
    "ar-load-more", "ar-load-more-wrap",
  ].forEach(makeEl);

  const document = {
    readyState: "complete",
    documentElement: { classList: { remove() {}, add() {} } },
    body: { classList: { remove() {}, add() {} } },
    getElementById(id) { return elements.get(id) || null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    createElement() { return makeEl("_dyn"); },
    addEventListener() {},
  };
  const windowObj = {
    location: { search, pathname: "/archive/", href: `https://koinoyamai.love/archive/${search}` },
    history: { pushState() {} },
    addEventListener() {},
    scrollTo() {},
    matchMedia: () => ({ matches: true }),
    requestAnimationFrame: (fn) => fn(),
  };
  const sandbox = {
    window: windowObj,
    document,
    location: windowObj.location,
    history: windowObj.history,
    URL,
    URLSearchParams,
    AbortController,
    CSS: { escape: (s) => String(s) },
    fetch: fetchHandler,
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    RegExp,
    Error,
    parseInt,
    parseFloat,
    isFinite,
    encodeURIComponent,
  };
  vm.runInNewContext(code, sandbox);
  return { el: (id) => elements.get(id) };
}

module.exports = {
  id: 64,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[64] アーカイブ検索コールド高速化（部分応答・無効化・ブレーカー）＆ /wiki ルーティング（#375 / #380）");

    const { createArchiveClient } = require(path.join(projectDir, "services", "archive-client.js"));
    const { createHybridSearch } = require(path.join(projectDir, "services", "hybrid-search.js"));
    const { computeSnapshotFingerprint } = require(path.join(projectDir, "services", "archive-snapshot.js"));
    const mcp = require(path.join(projectDir, "routes", "mcp.js"));
    const express = require(path.join(projectDir, "node_modules", "express"));

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "archive-search-perf-64-"));
    const cacheFile = path.join(tmpDir, "archive-search-cache.json");

    // 疑似 nassy サーバー
    const upstreamCalls = [];
    let upstreamRev = 1;
    let slowTranscript = false;
    let zeroHitPartialMode = false; // title/comment=0件即返却、transcript/chat=遅延で5件返す
    let allSlowStaggeredMode = false; // 全4種別が猶予後到着（title=260ms, comment=900ms, transcript=900ms, chat=900ms）
    const upstream = http.createServer((req, res) => {
      const u = new URL(req.url, "http://x");
      if (u.pathname === "/api/health") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end('{"ok":true}');
      }
      if (u.pathname === "/api/search") {
        const q = u.searchParams.get("q") || "";
        const kind = u.searchParams.get("kind") || "all";
        const limit = Number(u.searchParams.get("limit")) || 50;
        upstreamCalls.push({ q, kind, limit });

        let delayMs = (slowTranscript && kind === "transcript") ? 600 : 80;
        let itemCount = Math.min(limit, 30);
        if (zeroHitPartialMode) {
          if (kind === "title" || kind === "comment") {
            delayMs = 20;
            itemCount = 0;
          } else {
            delayMs = 420;
            itemCount = Math.min(limit, 5);
          }
        } else if (allSlowStaggeredMode) {
          delayMs = kind === "title" ? 260 : 900;
          itemCount = kind === "title" ? 0 : Math.min(limit, 5);
        }

        setTimeout(() => {
          const items = [];
          const videos = {};
          for (let i = 0; i < itemCount; i++) {
            const vid = `${kind.slice(0, 2)}Vid${String(i).padStart(6, "0")}`;
            items.push({
              video_id: vid,
              title: `${q}-${kind}-${i}-r${upstreamRev}`,
              snippet: `[${q}] hit ${i} r${upstreamRev}`,
              start_ms: (i + 1) * 1000,
              offset_ms: (i + 1) * 1000,
            });
            videos[vid] = { video_id: vid, title: `${q}-${kind}-${i}-r${upstreamRev}`, stream_date_jst: "2027-01-01" };
          }
          const payload = {
            query: q,
            title: kind === "title" ? items : [],
            comment: kind === "comment" ? items : [],
            transcript: kind === "transcript" ? items : [],
            chat: kind === "chat" ? items : [],
            videos,
            truncated: kind === "transcript" && itemCount > 0,
          };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
        }, delayMs);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const upPort = await listen(upstream);

    try {
      // 1. 並列 4 種別ファンアウトが直列（4 * 80ms = 320ms）より速く返り、統合形式が正しいこと
      const client1 = createArchiveClient({
        baseUrl: `http://127.0.0.1:${upPort}`,
        searchTimeoutMs: 300,
        cacheFilePath: cacheFile,
        persistDebounceMs: 10,
      });
      client1.syncContentVersion("817:817:700:VidLatest01:2027-01-01");

      const t0 = Date.now();
      const rAll = await client1.search({ q: "おやすみ", kind: "all", limit: 10, offset: 0 });
      const elapsedMs = Date.now() - t0;
      ok(
        "kind=all が 4 種別を並列取得して統合し、直列合計(>=320ms)より高速に返る",
        rAll.ok
          && rAll.status === 200
          && rAll.cacheStatus === "MISS"
          && !rAll.body.partial
          && elapsedMs < 260
          && rAll.body.title.length === 10
          && rAll.body.comment.length === 10
          && rAll.body.transcript.length === 10
          && rAll.body.chat.length === 10
          && rAll.body.truncated === true
          && Object.keys(rAll.body.videos).length === 40,
        `elapsed=${elapsedMs}ms, status=${rAll.status}, cache=${rAll.cacheStatus}, videos=${Object.keys(rAll.body?.videos || {}).length}`
      );
      ok(
        "offset=0 は正規化上限 limit=100 で上流取得する",
        upstreamCalls.length === 4 && upstreamCalls.every((c) => c.limit === 100),
        JSON.stringify(upstreamCalls)
      );

      // 2. キャッシュ共有 ＆ 意味検索サーキットブレーカー（連続失敗しきい値=3・NB5）
      const beforeCalls = upstreamCalls.length;
      const rLimit25 = await client1.search({ q: "おやすみ", kind: "all", limit: 25, offset: 0 });
      const rTranscript = await client1.search({ q: "おやすみ", kind: "transcript", limit: 5, offset: 0 });
      let embedCalls = 0;
      let failOnlyBadQuery = true;
      const hs = createHybridSearch({
        archiveClient: client1,
        semanticCooldownMs: 400,
        semanticFailureThreshold: 3,
        embeddings: {
          isEnabled: () => true,
          embedQuery: async (q) => {
            embedCalls += 1;
            if (failOnlyBadQuery && q === "正常語") return [0.1, 0.2, 0.3];
            throw new Error("vector backend error");
          },
        },
        vectordb: {
          isEnabled: () => true,
          search: async () => [{
            id: 1,
            score: 0.85,
            payload: { video_id: "VidSemOk001", title: "正常配信", topic: "話題", summary: "要約", start_ms: 10000 },
          }],
        },
        getArchiveSnapshot: () => null,
      });
      // 1 語の失敗だけでは mode=semantic が 503 にならないこと（NB5）
      const rHybrid1 = await hs.search({ q: "おやすみ", mode: "hybrid", limit: 10, offset: 0 });
      const rSemOkAfterOneFail = await hs.search({ q: "正常語", mode: "semantic", limit: 5, offset: 0 });
      ok(
        "limit 変更・単一種別・mode=hybrid が同一キャッシュを共有し、1語の失敗では他語の mode=semantic が 503 にならない（NB5）",
        upstreamCalls.length === beforeCalls
          && rLimit25.ok && rLimit25.cacheStatus === "HIT" && rLimit25.body.chat.length === 25
          && rTranscript.ok && rTranscript.cacheStatus === "HIT" && rTranscript.body.transcript.length === 5 && Object.keys(rTranscript.body.videos).length === 5
          && rHybrid1.ok && rHybrid1.cacheStatus === "HIT" && rHybrid1.effective_mode === "keyword" && rHybrid1.fallback === true
          && rSemOkAfterOneFail.ok && rSemOkAfterOneFail.status === 200 && rSemOkAfterOneFail.hits.length === 1,
        JSON.stringify({ deltaCalls: upstreamCalls.length - beforeCalls, semOk: rSemOkAfterOneFail.status })
      );

      // 連続 3 回失敗でクールダウン発動 → 4 回目は embedQuery を呼ばず、クールダウン経過後に自動再試行
      failOnlyBadQuery = false;
      const embedBeforeBurst = embedCalls;
      await hs.search({ q: "おやすみ", mode: "hybrid", limit: 10, offset: 0 });
      await hs.search({ q: "おやすみ", mode: "hybrid", limit: 10, offset: 0 });
      await hs.search({ q: "おやすみ", mode: "hybrid", limit: 10, offset: 0 });
      const rCooled = await hs.search({ q: "おやすみ", mode: "hybrid", limit: 10, offset: 0 });
      ok(
        "意味検索が連続3回失敗するとクールダウンに入り、4回目は embedQuery を再呼び出ししない",
        embedCalls - embedBeforeBurst === 3 && rCooled.semantic_status === "unavailable",
        `deltaEmbed=${embedCalls - embedBeforeBurst}, status=${rCooled.semantic_status}`
      );
      await new Promise((r) => setTimeout(r, 450));
      await hs.search({ q: "おやすみ", mode: "hybrid", limit: 10, offset: 0 });
      ok(
        "クールダウン経過後は自動で意味検索を再試行する",
        embedCalls - embedBeforeBurst === 4,
        `deltaEmbed=${embedCalls - embedBeforeBurst}`
      );

      // 3. ディスク永続化・復元・スナップショット無効化・手動無効化の即時永続化（NB6）
      await client1.flushSearchCache();
      const callsBeforeRestart = upstreamCalls.length;
      const client2 = createArchiveClient({
        baseUrl: `http://127.0.0.1:${upPort}`,
        searchTimeoutMs: 300,
        cacheFilePath: cacheFile,
      });
      client2.syncContentVersion("817:817:700:VidLatest01:2027-01-01");
      const rAfterRestart = await client2.search({ q: "おやすみ", kind: "all", limit: 10, offset: 0 });
      ok(
        "プロセス再起動相当の新規クライアントでも同一コンテンツバージョンならディスクキャッシュから即 HIT する",
        rAfterRestart.ok && rAfterRestart.cacheStatus === "HIT" && upstreamCalls.length === callsBeforeRestart,
        JSON.stringify({ cache: rAfterRestart.cacheStatus, delta: upstreamCalls.length - callsBeforeRestart })
      );

      upstreamRev = 2;
      const fp1 = computeSnapshotFingerprint({ total: 817, videos: [{ video_id: "A", has_transcript: true, stream_at_jst: "2027-01-01" }] });
      const fp2 = computeSnapshotFingerprint({ total: 818, videos: [{ video_id: "B", has_transcript: true, stream_at_jst: "2027-01-02" }] });
      client2.syncContentVersion(fp1);
      client2.syncContentVersion(fp2);
      const rAfterBump = await client2.search({ q: "おやすみ", kind: "all", limit: 5, offset: 0 });
      ok(
        "スナップショット指紋が変化するとキャッシュが無効化され最新（r2）を取得する",
        fp1 !== fp2 && rAfterBump.ok && rAfterBump.cacheStatus === "MISS" && rAfterBump.body.title[0].title.endsWith("-r2"),
        JSON.stringify({ cache: rAfterBump.cacheStatus, first: rAfterBump.body?.title?.[0]?.title })
      );

      // NB6: invalidateSearchCache() はデバウンスを待たず即時永続化し、直後再起動で旧版が HIT 復活しない
      await client2.flushSearchCache();
      upstreamRev = 3;
      client2.invalidateSearchCache("admin-edit");
      await new Promise((r) => setTimeout(r, 80)); // flush 完了待ち（デバウンス 5000ms より十分短い）
      const client3 = createArchiveClient({
        baseUrl: `http://127.0.0.1:${upPort}`,
        searchTimeoutMs: 300,
        cacheFilePath: cacheFile,
      });
      client3.syncContentVersion(fp2);
      const rAfterManualRestart = await client3.search({ q: "おやすみ", kind: "title", limit: 5, offset: 0 });
      ok(
        "invalidateSearchCache() 直後の再起動でも旧版が HIT 復活せず最新（r3）を取得する（NB6）",
        rAfterManualRestart.ok && rAfterManualRestart.cacheStatus === "MISS" && rAfterManualRestart.body.title[0].title.endsWith("-r3"),
        JSON.stringify({ cache: rAfterManualRestart.cacheStatus, first: rAfterManualRestart.body?.title?.[0]?.title })
      );
      client3.stopSearchWarmer();

      // 4. Blocking #1: 0件部分応答（title/comment 0件 + transcript/chat 猶予超過）の明示・UI表示・MCP伝搬
      const clientZeroPartial = createArchiveClient({
        baseUrl: `http://127.0.0.1:${upPort}`,
        searchTimeoutMs: 2000,
        searchSoftDeadlineMs: 120,
        searchEmptyGraceMs: 180,
        cacheFilePath: null,
      });
      zeroHitPartialMode = true;
      const rZero1 = await clientZeroPartial.search({ q: "ゼロ件部分応答", kind: "all", limit: 5, offset: 0 });
      ok(
        "0件の部分応答で partial:true と pending_kinds:[transcript,chat] が明示される（Blocking #1）",
        rZero1.ok
          && rZero1.status === 200
          && rZero1.cacheStatus === "PARTIAL"
          && rZero1.body.partial === true
          && Array.isArray(rZero1.body.pending_kinds)
          && rZero1.body.pending_kinds.join(",") === "transcript,chat"
          && rZero1.body.title.length === 0
          && rZero1.body.comment.length === 0
          && rZero1.body.transcript.length === 0
          && rZero1.body.chat.length === 0,
        JSON.stringify({ cache: rZero1.cacheStatus, partial: rZero1.body?.partial, pending: rZero1.body?.pending_kinds })
      );

      // 裏完了後は全 4 種別が HIT になり partial が外れ、chat/transcript が返る
      await new Promise((r) => setTimeout(r, 380));
      zeroHitPartialMode = false;
      const rZero2 = await clientZeroPartial.search({ q: "ゼロ件部分応答", kind: "all", limit: 5, offset: 0 });
      ok(
        "0件部分応答の裏完了後は全4種別が即 HIT し、partial 無しで transcript/chat が返る",
        rZero2.ok && rZero2.cacheStatus === "HIT" && !rZero2.body.partial && rZero2.body.transcript.length === 5 && rZero2.body.chat.length === 5,
        JSON.stringify({ cache: rZero2.cacheStatus, partial: rZero2.body?.partial, tr: rZero2.body?.transcript?.length, ch: rZero2.body?.chat?.length })
      );

      // Web UI（webui/js/archive.js）が 0 件部分応答を「見つかりませんでした」と断定せず未完了＋再検索案内を出すこと
      let uiSearchCalls = 0;
      const uiEnv = runArchiveUiSandbox(projectDir, {
        search: "?q=%E3%82%BC%E3%83%AD%E4%BB%B6",
        fetchHandler: async (url) => {
          const u = String(url);
          if (u.startsWith("/archive-snapshot.json")) return { ok: true, json: async () => null };
          if (u.startsWith("/api/archive/stats")) return { ok: true, json: async () => ({ categories: {} }) };
          if (u.startsWith("/api/archive/search")) {
            uiSearchCalls += 1;
            if (uiSearchCalls === 1) {
              return { ok: true, json: async () => rZero1.body };
            }
            return { ok: true, json: async () => rZero2.body };
          }
          return { ok: true, json: async () => ({}) };
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      const uiHtml1 = uiEnv.el("ar-results").innerHTML;
      const uiStatus1 = uiEnv.el("ar-status").textContent;
      ok(
        "Web UI は 0 件部分応答を『見つかりませんでした』と断定せず、未完了種別と再検索ボタンを表示する（Blocking #1）",
        !uiHtml1.includes("見つかりませんでした")
          && uiHtml1.includes("まだ完了していません")
          && uiHtml1.includes("文字起こし・チャット")
          && uiHtml1.includes("ar-retry-partial")
          && uiStatus1.includes("未完了"),
        JSON.stringify({ uiHtml1, uiStatus1 })
      );
      // 再検索ボタン押下で再取得され、完了後の結果が表示される
      uiEnv.el("ar-results").listeners.click({ target: { closest: (sel) => (sel === ".ar-retry-partial" ? {} : null) } });
      await new Promise((r) => setTimeout(r, 40));
      ok(
        "Web UI の再検索ボタン押下で再取得し、完了後の結果を描画する",
        uiSearchCalls === 2 && uiEnv.el("ar-status").textContent.includes("件ヒット"),
        JSON.stringify({ uiSearchCalls, status2: uiEnv.el("ar-status").textContent })
      );

      // MCP search_archive が structuredContent に partial:true / pending_kinds を渡すこと
      zeroHitPartialMode = true;
      const hsMcpPartial = createHybridSearch({
        archiveClient: clientZeroPartial,
        embeddings: { isEnabled: () => false },
        vectordb: { isEnabled: () => false },
        getArchiveSnapshot: () => null,
      });
      const appMcp = express();
      appMcp.use(express.json());
      mcp.register(appMcp, null, {
        client: clientZeroPartial,
        hybridSearch: hsMcpPartial,
        searchRateBuckets: new Map(),
        skipSnapshots: true,
      });
      const srvMcp = http.createServer(appMcp);
      const portMcp = await listen(srvMcp);
      try {
        const mcpResp = await fetch(`http://127.0.0.1:${portMcp}/api/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "search_archive", arguments: { q: "MCP部分応答", mode: "hybrid" } },
          }),
        }).then((r) => r.json());
        zeroHitPartialMode = false;
        const sc = mcpResp?.result?.structuredContent;
        ok(
          "MCP search_archive の structuredContent に partial:true と pending_kinds:[transcript,chat] が渡る（Blocking #1）",
          !mcpResp?.result?.isError
            && sc && sc.partial === true
            && Array.isArray(sc.pending_kinds)
            && sc.pending_kinds.join(",") === "transcript,chat",
          JSON.stringify(mcpResp?.result)
        );
      } finally {
        zeroHitPartialMode = false;
        await new Promise((r) => srvMcp.close(r));
      }
      clientZeroPartial.stopSearchWarmer();

      // 5. NB4: 猶予後に最初の成功が 0 件で到着しても残りの遅い種別(900ms)を待たず即返却すること
      const clientNb4 = createArchiveClient({
        baseUrl: `http://127.0.0.1:${upPort}`,
        searchTimeoutMs: 2000,
        searchSoftDeadlineMs: 100,
        searchEmptyGraceMs: 150,
        cacheFilePath: null,
      });
      allSlowStaggeredMode = true;
      const tNb4 = Date.now();
      const rNb4 = await clientNb4.search({ q: "猶予後即返却テスト", kind: "all", limit: 5, offset: 0 });
      const nb4Ms = Date.now() - tNb4;
      allSlowStaggeredMode = false;
      clientNb4.stopSearchWarmer();
      ok(
        "猶予超過後に最初の成功(260ms)が到着したら、遅い残り3種別(900ms)を待たず即 PARTIAL を返す（NB4）",
        rNb4.ok && rNb4.cacheStatus === "PARTIAL" && rNb4.body.partial === true && nb4Ms < 650,
        `nb4Ms=${nb4Ms}, cache=${rNb4.cacheStatus}, pending=${JSON.stringify(rNb4.body?.pending_kinds)}`
      );

      // 6. NB2 & NB3: ウォーマーの失効前リフレッシュ（空白時間解消）＆ 実行中無効化の再ウォーム予約
      const clientWarm = createArchiveClient({
        baseUrl: `http://127.0.0.1:${upPort}`,
        searchTimeoutMs: 500,
        searchCacheTtlMs: 4000,
        cacheFilePath: null,
      });
      clientWarm.startSearchWarmer({
        queries: ["おやすみ"],
        getSnapshot: () => ({ buzzwords: { "2026": { buzzwords: [{ word: "タロット" }] } } }),
        startDelayMs: 60 * 1000,
        stepDelayMs: 0,
        intervalMs: 0,
        refreshAheadMs: 2800,
        rewarmDebounceMs: 20,
      });
      const w1 = await clientWarm.warmOnce();
      const w2 = await clientWarm.warmOnce();
      // 1300ms 待つと残り TTL <= 2700ms (<= refreshAheadMs=2800ms) になり、失効前でも再ウォームされる（NB2）
      await new Promise((r) => setTimeout(r, 1300));
      const w3 = await clientWarm.warmOnce();
      ok(
        "ウォーマーが失効前（refreshAheadMs 以内）のエントリを再取得しコールド空白を作らない（NB2）",
        w1.warmedKinds === 8 && w2.warmedKinds === 0 && w2.skippedKinds === 8 && w3.warmedKinds === 8,
        JSON.stringify({ w1, w2, w3 })
      );

      // NB3: ウォーム実行中に invalidateSearchCache() が呼ばれると再ウォームが予約・再実行されること
      upstreamRev = 4;
      clientWarm.startSearchWarmer({
        queries: ["おやすみ", "タロット"],
        startDelayMs: 60 * 1000,
        stepDelayMs: 10,
        intervalMs: 0,
        refreshAheadMs: 50,
        rewarmDebounceMs: 20,
      });
      const pWarm = clientWarm.warmOnce();
      await new Promise((r) => setTimeout(r, 120));
      upstreamRev = 5;
      clientWarm.invalidateSearchCache("during-warm");
      await pWarm;
      await new Promise((r) => setTimeout(r, 1200)); // 予約された再ウォームの完了待ち
      clientWarm.stopSearchWarmer();
      const rAfterRewarm = await clientWarm.search({ q: "おやすみ", kind: "title", limit: 5, offset: 0 });
      ok(
        "ウォーム実行中に無効化されても再ウォームが実行され、処理済みの語も最新版（r5）で HIT する（NB3）",
        rAfterRewarm.ok && rAfterRewarm.cacheStatus === "HIT" && rAfterRewarm.body.title[0].title.endsWith("-r5"),
        JSON.stringify({ cache: rAfterRewarm.cacheStatus, first: rAfterRewarm.body?.title?.[0]?.title })
      );

      client1.stopSearchWarmer();
      client2.stopSearchWarmer();

      // 7. nginx テンプレートの /wiki ルーティング検証（本番・staging 双方）
      for (const rel of ["scripts/nginx/templates/nginx.conf.tmpl", "scripts/nginx/templates/mai-test.conf.tmpl"]) {
        const text = fs.readFileSync(path.join(projectDir, rel), "utf8");
        const hasWikiExact = /location\s*=\s*\/wiki\s*\{\s*return\s+301\s+\/wiki\.php\$is_args\$args;\s*\}/.test(text);
        const hasWikiSlashExact = /location\s*=\s*\/wiki\/\s*\{\s*return\s+301\s+\/wiki\.php\$is_args\$args;\s*\}/.test(text);
        const hasWikiPhpRewrite = /location\s*=\s*\/wiki\.php\s*\{\s*rewrite\s+\^\s+\/wiki\.html\s+last;\s*\}/.test(text);
        const noPrefixOverride = !/location\s+(?:\^~\s+)?\/wiki\/\s*\{/.test(text);
        ok(
          `${rel} で = /wiki・= /wiki/ が /wiki.php へ 301 し、/wiki/ 配下の静的資産は維持される`,
          hasWikiExact && hasWikiSlashExact && hasWikiPhpRewrite && noPrefixOverride,
          JSON.stringify({ hasWikiExact, hasWikiSlashExact, hasWikiPhpRewrite, noPrefixOverride })
        );
      }
    } finally {
      await new Promise((r) => upstream.close(r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  },
};
