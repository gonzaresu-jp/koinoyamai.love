"use strict";
// 回帰テスト [27] アーカイブのスナップショットが全件を読む（上流が 1 回 100 件に切り詰めても止まらない）
const http = require("http");
const path = require("path");

module.exports = {
  id: 27,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[27] アーカイブのスナップショットの全件取得");

    const TOTAL = 257;
    const pages = [];
    const upstream = http.createServer((req, res) => {
      const u = new URL(req.url, "http://x");
      const limit = Math.min(100, Number(u.searchParams.get("limit")) || 20); // 上流の上限は 100 件
      const offset = Number(u.searchParams.get("offset")) || 0;
      pages.push(offset);
      const videos = [];
      for (let i = offset; i < Math.min(TOTAL, offset + limit); i++) videos.push({ video_id: `v${i}` });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ total: TOTAL, limit, offset, videos }));
    });
    const port = await new Promise((r) => upstream.listen(0, "127.0.0.1", () => r(upstream.address().port)));

    const modPath = require.resolve(path.join(projectDir, "services", "archive-snapshot.js"));
    const saved = process.env.ARCHIVE_API_BASE;
    process.env.ARCHIVE_API_BASE = `http://127.0.0.1:${port}`;
    delete require.cache[modPath];
    try {
      const snap = require(modPath);
      const r = await snap._fetchAllVideosForTest();
      ok("上流が 1 回 100 件でも total（257 件）まで読む", r.videos.length === TOTAL && r.total === TOTAL, `got ${r.videos.length}`);
      ok("100 件ずつ 3 ページ読む", pages.join(",") === "0,100,200", pages.join(","));
      ok("重複なく古い順まで並ぶ", new Set(r.videos.map((v) => v.video_id)).size === TOTAL && r.videos[TOTAL - 1].video_id === `v${TOTAL - 1}`);
    } finally {
      if (saved === undefined) delete process.env.ARCHIVE_API_BASE; else process.env.ARCHIVE_API_BASE = saved;
      delete require.cache[modPath];
      await new Promise((r) => upstream.close(r));
    }
  },
};
