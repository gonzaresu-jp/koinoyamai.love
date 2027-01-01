"use strict";
// 回帰テスト [63] アーカイブ検索コールド高速化（並列種別取得・永続キャッシュ・無効化・hybrid サーキットブレーカー）＆ /wiki ルーティング（#375）
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

module.exports = {
  id: 63,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[63] アーカイブ検索コールド高速化 ＆ /wiki ルーティング（#375）");

    const { createArchiveClient } = require(path.join(projectDir, "services", "archive-client.js"));
    const { createHybridSearch } = require(path.join(projectDir, "services", "hybrid-search.js"));
    const { computeSnapshotFingerprint } = require(path.join(projectDir, "services", "archive-snapshot.js"));

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "archive-search-perf-63-"));
    const cacheFile = path.join(tmpDir, "archive-search-cache.json");

    // 疑似 nassy サーバー: 種別ごとに遅延を発生させ、並列ファンアウト・部分応答・スライス・永続キャッシュを検証する
    const upstreamCalls = [];
    let upstreamRev = 1;
    let slowTranscript = false;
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

        const delayMs = (slowTranscript && kind === "transcript") ? 600 : 90;
        setTimeout(() => {
          const items = [];
          const videos = {};
          const n = Math.min(limit, 30);
          for (let i = 0; i < n; i++) {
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
            truncated: kind === "transcript",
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
      // 1. 並列 4 種別ファンアウトが直列（4 * 90ms = 360ms）より速く返り、統合形式が正しいこと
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
        "kind=all が 4 種別を並列取得して統合し、直列合計(>=360ms)より高速に返る",
        rAll.ok
          && rAll.status === 200
          && rAll.cacheStatus === "MISS"
          && elapsedMs < 280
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

      // 2. キャッシュ共有: limit 変更（10 -> 25）、単一種別（transcript）、mode=hybrid すべて 0 上流呼び出しで HIT
      const beforeCalls = upstreamCalls.length;
      const rLimit25 = await client1.search({ q: "おやすみ", kind: "all", limit: 25, offset: 0 });
      const rTranscript = await client1.search({ q: "おやすみ", kind: "transcript", limit: 5, offset: 0 });
      let embedCalls = 0;
      const hs = createHybridSearch({
        archiveClient: client1,
        semanticCooldownMs: 500,
        embeddings: {
          isEnabled: () => true,
          embedQuery: async () => {
            embedCalls += 1;
            throw new Error("vector backend down");
          },
        },
        vectordb: { isEnabled: () => true, search: async () => [] },
        getArchiveSnapshot: () => null,
      });
      const rHybrid1 = await hs.search({ q: "おやすみ", mode: "hybrid", limit: 10, offset: 0 });
      const rHybrid2 = await hs.search({ q: "おやすみ", mode: "hybrid", limit: 10, offset: 0 });
      ok(
        "limit 変更・単一種別・mode=hybrid が同一キャッシュを共有し上流を一切再呼び出ししない",
        upstreamCalls.length === beforeCalls
          && rLimit25.ok && rLimit25.cacheStatus === "HIT" && rLimit25.body.chat.length === 25
          && rTranscript.ok && rTranscript.cacheStatus === "HIT" && rTranscript.body.transcript.length === 5 && Object.keys(rTranscript.body.videos).length === 5
          && rHybrid1.ok && rHybrid1.cacheStatus === "HIT" && rHybrid1.effective_mode === "keyword" && rHybrid1.fallback === true
          && rHybrid2.ok && rHybrid2.cacheStatus === "HIT",
        JSON.stringify({ deltaCalls: upstreamCalls.length - beforeCalls, rLimit25: rLimit25.cacheStatus, rTranscript: rTranscript.cacheStatus, rHybrid1: rHybrid1.cacheStatus })
      );

      // 3. hybrid 意味検索サーキットブレーカー: クールダウン中は embedQuery を再実行しない、経過後に自動再試行
      ok(
        "意味検索失敗後のクールダウン中は embedQuery を再呼び出ししない",
        embedCalls === 1 && rHybrid2.semantic_status === "unavailable",
        `embedCalls=${embedCalls}, status=${rHybrid2.semantic_status}`
      );
      await new Promise((r) => setTimeout(r, 550));
      await hs.search({ q: "おやすみ", mode: "hybrid", limit: 10, offset: 0 });
      ok(
        "クールダウン経過後は自動で意味検索を再試行する",
        embedCalls === 2,
        `embedCalls=${embedCalls}`
      );

      // 4. ディスク永続化とプロセス再起動後のキャッシュ復元 ＋ コンテンツバージョン無効化
      await client1.flushSearchCache();
      const callsBeforeRestart = upstreamCalls.length;
      const client2 = createArchiveClient({
        baseUrl: `http://127.0.0.1:${upPort}`,
        searchTimeoutMs: 300,
        cacheFilePath: cacheFile,
      });
      // 同一スナップショット指紋で同期しても永続キャッシュは維持される
      client2.syncContentVersion("817:817:700:VidLatest01:2027-01-01");
      const rAfterRestart = await client2.search({ q: "おやすみ", kind: "all", limit: 10, offset: 0 });
      ok(
        "プロセス再起動相当の新規クライアントでも同一コンテンツバージョンならディスクキャッシュから即 HIT する",
        rAfterRestart.ok && rAfterRestart.cacheStatus === "HIT" && upstreamCalls.length === callsBeforeRestart,
        JSON.stringify({ cache: rAfterRestart.cacheStatus, delta: upstreamCalls.length - callsBeforeRestart })
      );

      // スナップショット指紋が変わったら無効化され上流から最新を取得する
      upstreamRev = 2;
      const fp1 = computeSnapshotFingerprint({ total: 817, videos: [{ video_id: "A", has_transcript: true, stream_at_jst: "2027-01-01" }] });
      const fp2 = computeSnapshotFingerprint({ total: 818, videos: [{ video_id: "B", has_transcript: true, stream_at_jst: "2027-01-02" }] });
      client2.syncContentVersion(fp1);
      client2.syncContentVersion(fp2);
      const rAfterBump = await client2.search({ q: "おやすみ", kind: "all", limit: 5, offset: 0 });
      ok(
        "スナップショット指紋が変化するとキャッシュが無効化され最新（r2）を取得する",
        fp1 !== fp2
          && rAfterBump.ok
          && rAfterBump.cacheStatus === "MISS"
          && rAfterBump.body.title[0].title.endsWith("-r2"),
        JSON.stringify({ fp1, fp2, cache: rAfterBump.cacheStatus, first: rAfterBump.body?.title?.[0]?.title })
      );

      // 手動 invalidateSearchCache() でも即時無効化される
      upstreamRev = 3;
      client2.invalidateSearchCache("test-refresh");
      const rAfterManual = await client2.search({ q: "おやすみ", kind: "title", limit: 5, offset: 0 });
      ok(
        "invalidateSearchCache() 呼び出しで即座に無効化され最新（r3）を取得する",
        rAfterManual.ok && rAfterManual.cacheStatus === "MISS" && rAfterManual.body.title[0].title.endsWith("-r3"),
        JSON.stringify({ cache: rAfterManual.cacheStatus, first: rAfterManual.body?.title?.[0]?.title })
      );

      // 5. 部分応答フォールバック: 1 種別だけタイムアウトしても他 3 種別を truncated:true / PARTIAL で返す
      slowTranscript = true;
      const rPartial = await client2.search({ q: "部分応答テスト", kind: "all", limit: 5, offset: 0 });
      slowTranscript = false;
      ok(
        "1 種別がタイムアウトしても残り 3 種別を 200 PARTIAL + truncated:true で返す",
        rPartial.ok
          && rPartial.status === 200
          && rPartial.cacheStatus === "PARTIAL"
          && rPartial.body.truncated === true
          && rPartial.body.title.length === 5
          && rPartial.body.comment.length === 5
          && rPartial.body.chat.length === 5
          && rPartial.body.transcript.length === 0,
        JSON.stringify({ status: rPartial.status, cache: rPartial.cacheStatus, trunc: rPartial.body?.truncated, trLen: rPartial.body?.transcript?.length })
      );

      // 5b. ソフトデッドライン: 遅い種別を待たずに PARTIAL を即返却しつつ、裏で完了して次回は全 4 種別 HIT になること
      const clientSoft = createArchiveClient({
        baseUrl: `http://127.0.0.1:${upPort}`,
        searchTimeoutMs: 2000,
        searchSoftDeadlineMs: 180,
        searchEmptyGraceMs: 250,
        cacheFilePath: null,
      });
      slowTranscript = true;
      const tSoft0 = Date.now();
      const rSoft1 = await clientSoft.search({ q: "ソフト締切テスト", kind: "all", limit: 5, offset: 0 });
      const softMs = Date.now() - tSoft0;
      slowTranscript = false;
      // 裏で走り続けていた transcript（600ms）の完了を待つ
      await new Promise((r) => setTimeout(r, 550));
      const tSoft2 = Date.now();
      const rSoft2 = await clientSoft.search({ q: "ソフト締切テスト", kind: "all", limit: 5, offset: 0 });
      const softHitMs = Date.now() - tSoft2;
      clientSoft.stopSearchWarmer();
      ok(
        "ソフトデッドライン超過時は揃った種別を 200 PARTIAL で即返却し、裏完了後は全 4 種別が即 HIT する",
        rSoft1.ok && rSoft1.cacheStatus === "PARTIAL" && rSoft1.body.truncated === true
          && softMs < 400
          && rSoft1.body.chat.length === 5 && rSoft1.body.transcript.length === 0
          && rSoft2.ok && rSoft2.cacheStatus === "HIT" && softHitMs < 50
          && rSoft2.body.transcript.length === 5 && rSoft2.body.chat.length === 5,
        JSON.stringify({ softMs, softHitMs, c1: rSoft1.cacheStatus, c2: rSoft2.cacheStatus, tr2: rSoft2.body?.transcript?.length })
      );

      // 6. 低負荷ウォーマー: 代表語＋最新年流行語を 1 種別ずつウォームし、既にキャッシュ済みはスキップする
      const clientWarm = createArchiveClient({
        baseUrl: `http://127.0.0.1:${upPort}`,
        searchTimeoutMs: 500,
        cacheFilePath: null,
      });
      clientWarm.startSearchWarmer({
        queries: ["おやすみ"],
        getSnapshot: () => ({ buzzwords: { "2026": { buzzwords: [{ word: "タロット" }] } } }),
        startDelayMs: 60 * 1000,
        stepDelayMs: 0,
        intervalMs: 0,
      });
      const w1 = await clientWarm.warmOnce();
      const w2 = await clientWarm.warmOnce();
      clientWarm.stopSearchWarmer();
      const warmHit = await clientWarm.search({ q: "タロット", kind: "all", limit: 5, offset: 0 });
      ok(
        "バックグラウンドウォーマーが代表語＋流行語を事前キャッシュし、2回目はスキップする",
        w1.warmedKinds === 8 && w2.warmedKinds === 0 && w2.skippedKinds === 8 && warmHit.ok && warmHit.cacheStatus === "HIT",
        JSON.stringify({ w1, w2, warmHit: warmHit.cacheStatus })
      );

      client1.stopSearchWarmer();
      client2.stopSearchWarmer();

      // 7. nginx テンプレートの /wiki ルーティング検証（本番・staging 双方）
      for (const rel of ["scripts/nginx/templates/nginx.conf.tmpl", "scripts/nginx/templates/mai-test.conf.tmpl"]) {
        const text = fs.readFileSync(path.join(projectDir, rel), "utf8");
        const hasWikiExact = /location\s*=\s*\/wiki\s*\{\s*return\s+301\s+\/wiki\.php\$is_args\$args;\s*\}/.test(text);
        const hasWikiSlashExact = /location\s*=\s*\/wiki\/\s*\{\s*return\s+301\s+\/wiki\.php\$is_args\$args;\s*\}/.test(text);
        const hasWikiPhpRewrite = /location\s*=\s*\/wiki\.php\s*\{\s*rewrite\s+\^\s+\/wiki\.html\s+last;\s*\}/.test(text);
        // プレフィックス /wiki/ を上書きしていないこと（/wiki/zh-yu.mp3 等の静的資産配信を守る）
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
