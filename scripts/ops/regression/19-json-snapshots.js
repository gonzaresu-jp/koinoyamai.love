"use strict";

/**
 * 回帰テスト [19]: 通知統計・アーカイブの JSON スナップショット機能
 *
 * - services/atomic-write.js: writeJsonAtomic が原子的に書き出し、一時ファイルを残さないこと
 * - services/archive-snapshot.js: querySnapshotVideos のカテゴリ絞込・ソート・ページング
 * - /api/notifications/stats & /api/notifications/stats/detail:
 *     スナップショット JSON が生成され、X-Stats-Source: snapshot で応答すること
 * - POST /api/internal/archive/refresh: 認証無し 401（fail-closed）
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

module.exports = {
  id: 19,
  async run(ctx) {
    const { ok, request, sleep, projectDir, DB_NAME } = ctx;
    console.log("\n[19] JSON スナップショット（通知統計 / アーカイブ）");

    const { writeJsonAtomic, readJsonSyncSafe } = require(path.join(projectDir, "services/atomic-write"));
    const { querySnapshotVideos } = require(path.join(projectDir, "services/archive-snapshot"));

    // 1. アトミック書き込みの検証
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mai-snap-test-"));
    try {
      const target = path.join(tmpDir, "sample.json");
      await writeJsonAtomic(target, { a: 1, b: "ok" });
      const loaded = readJsonSyncSafe(target);
      ok("writeJsonAtomic で JSON が正しく読み戻せる", loaded && loaded.a === 1 && loaded.b === "ok");
      const leftover = fs.readdirSync(tmpDir).filter((f) => f.includes(".tmp."));
      ok("writeJsonAtomic 後に一時ファイルが残らない", leftover.length === 0, leftover.join(","));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 2. querySnapshotVideos の絞込・ソート・ページング検証
    const sampleSnap = {
      videos: [
        { video_id: "aaaaaaaaaaa", title: "A", stream_at_jst: "2026-11-03 20:00:00", view_count: 100, like_count: 10, duration_sec: 3600, categories: ["雑談"] },
        { video_id: "bbbbbbbbbbb", title: "B", stream_at_jst: "2026-11-02 20:00:00", view_count: 500, like_count: 50, duration_sec: 1800, categories: ["ASMR", "雑談"] },
        { video_id: "ccccccccccc", title: "C", stream_at_jst: "2026-11-01 20:00:00", view_count: 300, like_count: 30, duration_sec: 7200, categories: ["ASMR"] },
      ],
    };
    const byCat = querySnapshotVideos(sampleSnap, { category: "ASMR", sort: "view_desc", limit: 10, offset: 0 });
    ok("querySnapshotVideos: カテゴリ絞込 + 再生数降順", byCat.total === 2 && byCat.videos[0].video_id === "bbbbbbbbbbb" && byCat.videos[1].video_id === "ccccccccccc");

    const paged = querySnapshotVideos(sampleSnap, { sort: "duration_desc", limit: 1, offset: 1 });
    ok("querySnapshotVideos: 配信時間降順 + ページング", paged.total === 3 && paged.videos.length === 1 && paged.videos[0].video_id === "aaaaaaaaaaa");

    // 3. 通知統計スナップショット JSON が一時 DB 名で分離生成され API が snapshot から返すこと
    const histBase = path.basename(DB_NAME, path.extname(DB_NAME));
    const statsJsonPath = path.join(projectDir, "webui", `notification-stats-${histBase}.json`);
    let exists = false;
    for (let i = 0; i < 20; i++) {
      if (fs.existsSync(statsJsonPath)) { exists = true; break; }
      await sleep(200);
    }
    ok("起動後に分離された notification-stats JSON が生成される", exists, statsJsonPath);

    const statsRes = await request("GET", "/api/notifications/stats?years=1");
    ok("GET /api/notifications/stats?years=1 -> 200 & snapshot 返却", statsRes.status === 200 && statsRes.headers["x-stats-source"] === "snapshot", `status=${statsRes.status} src=${statsRes.headers["x-stats-source"]}`);

    const detailRes = await request("GET", "/api/notifications/stats/detail?years=1");
    ok("GET /api/notifications/stats/detail?years=1 -> 200 & snapshot 返却", detailRes.status === 200 && detailRes.headers["x-stats-source"] === "snapshot" && detailRes.json && detailRes.json.summary != null, `status=${detailRes.status} src=${detailRes.headers["x-stats-source"]}`);

    // 4. 内部リフレッシュ API の認証ガード（トークンなし -> 401）
    const unauthRefresh = await request("POST", "/api/internal/archive/refresh");
    ok("POST /api/internal/archive/refresh 認証なし -> 401", unauthRefresh.status === 401, `status=${unauthRefresh.status}`);
  },
};
