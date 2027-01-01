"use strict";
// 回帰テスト [24] アーカイブ検索プロキシ（routes/archive.js）の障害時の挙動（#178）
//
// 上流（単一プロセスの検索 API）を偽サーバーで立て、次を確かめる:
//   - 重い検索 1 件のタイムアウトで、上流全体を「ダウン」扱い（以後 503）にしない
//   - 接続できないときは従来どおりダウン扱いになり、cooldown 中は 503 を即返す
//   - 同じ URL への同時の問い合わせは上流へ 1 本にまとめる
const http = require("http");
const path = require("path");

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

module.exports = {
  id: 24,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[24] アーカイブ検索プロキシの障害時の挙動");

    let searchHits = 0;
    const upstream = http.createServer((req, res) => {
      const u = new URL(req.url, "http://x");
      if (u.pathname === "/api/health") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end('{"status":"ok"}');
      }
      if (u.pathname === "/api/search") {
        searchHits++;
        const wait = u.searchParams.get("q") === "slow" ? 800 : u.searchParams.get("q") === "shared" ? 150 : 0;
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ total: 1, results: [{ q: u.searchParams.get("q") }] }));
        }, wait);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const upPort = await listen(upstream);

    // 環境変数を差し替えた状態で routes/archive.js を新しく読み込む（他のテストと状態を共有しない）
    const modPath = require.resolve(path.join(projectDir, "routes", "archive.js"));
    const saved = { base: process.env.ARCHIVE_API_BASE, timeout: process.env.ARCHIVE_SEARCH_TIMEOUT_MS };
    process.env.ARCHIVE_API_BASE = `http://127.0.0.1:${upPort}`;
    process.env.ARCHIVE_SEARCH_TIMEOUT_MS = "300";
    delete require.cache[modPath];
    const archive = require(modPath);
    const express = require(path.join(projectDir, "node_modules", "express"));
    const app = express();
    archive.register(app);
    const proxy = http.createServer(app);
    const port = await listen(proxy);
    const get = async (q, extra = "") => {
      const r = await fetch(`http://127.0.0.1:${port}/api/archive/search?q=${encodeURIComponent(q)}${extra}`);
      return { status: r.status, cache: r.headers.get("x-archive-cache") };
    };

    try {
      const slow = await get("slow");
      ok("重い検索はタイムアウトで 504", slow.status === 504, JSON.stringify(slow));
      await new Promise((r) => setTimeout(r, 100)); // 裏で走る /api/health の確認を待つ
      ok("タイムアウト 1 件では上流をダウン扱いにしない", archive.isUpstreamDown() === false);
      const fast = await get("fast");
      ok("直後の別の検索は 503 にならず通る", fast.status === 200, JSON.stringify(fast));

      // 単一種別の同時検索: 上流へ 1 本にまとめる
      searchHits = 0;
      const [s1, s2] = await Promise.all([get("shared-single", "&kind=transcript"), get("shared-single", "&kind=transcript")]);
      ok("単一種別の同時の同じ検索は両方 200", s1.status === 200 && s2.status === 200, JSON.stringify([s1, s2]));
      ok("単一種別の同時の同じ検索は上流へ 1 本にまとめる", searchHits === 1, `上流への問い合わせ ${searchHits} 回`);
      ok("単一種別のまとめられた側は X-Archive-Cache: SHARED", [s1.cache, s2.cache].sort().join(",") === "MISS,SHARED", JSON.stringify([s1, s2]));

      // kind=all の同時検索: 4 種別並列ファンアウトを 1 回分（4 本）にまとめる（8 本に増えない）
      searchHits = 0;
      const [a, b] = await Promise.all([get("shared"), get("shared")]);
      ok("同時の同じ検索は両方 200", a.status === 200 && b.status === 200, JSON.stringify([a, b]));
      ok("同時の同じ検索（kind=all）は上流へ 1 組（4 種別）にまとめる", searchHits === 4, `上流への問い合わせ ${searchHits} 回`);
      ok("まとめられた側は X-Archive-Cache: SHARED", [a.cache, b.cache].sort().join(",") === "MISS,SHARED", JSON.stringify([a, b]));

      // 上流を止める → 接続できない → ダウン扱い → cooldown 中は 503
      await new Promise((r) => upstream.close(r));
      const down = await get("after-down");
      ok("上流に接続できないと 502", down.status === 502, JSON.stringify(down));
      ok("接続できないときはダウン扱いになる", archive.isUpstreamDown() === true);
      const cooled = await get("during-cooldown");
      ok("cooldown 中は 503 を即返す", cooled.status === 503, JSON.stringify(cooled));
    } finally {
      await new Promise((r) => proxy.close(r));
      if (upstream.listening) await new Promise((r) => upstream.close(r));
      delete require.cache[modPath];
      if (saved.base === undefined) delete process.env.ARCHIVE_API_BASE; else process.env.ARCHIVE_API_BASE = saved.base;
      if (saved.timeout === undefined) delete process.env.ARCHIVE_SEARCH_TIMEOUT_MS; else process.env.ARCHIVE_SEARCH_TIMEOUT_MS = saved.timeout;
    }
  },
};
