"use strict";

/**
 * 回帰テスト [19]: 通知統計・アーカイブ・スケジュールの JSON スナップショット＆事前 gzip 圧縮
 *
 * - services/atomic-write.js: writeJsonAtomic が原子的に .json と .json.gz を書き出し、一時ファイルを残さないこと
 * - services/archive-snapshot.js: querySnapshotVideos のカテゴリ絞込・ソート・ページング
 * - /api/notifications/stats & /api/notifications/stats/detail: X-Stats-Source: snapshot 返却
 * - /api/events/weekly: 分離された events-snapshot JSON が生成され X-Events-Source: snapshot 返却
 * - /api/history: LEFT JOIN 最適化後も 200 OK で履歴構造を返すこと
 * - POST /api/internal/archive/refresh: 認証無し 401（fail-closed）
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");

module.exports = {
  id: 19,
  async run(ctx) {
    const { ok, request, sleep, projectDir, DB_NAME } = ctx;
    console.log("\n[19] JSON スナップショット（通知統計 / アーカイブ / スケジュール / gzip）");

    const { writeJsonAtomic, readJsonSyncSafe } = require(path.join(projectDir, "services/atomic-write"));
    const { querySnapshotVideos, badgeFlagFromStatus } = require(path.join(projectDir, "services/archive-snapshot"));

    // 1. アトミック書き込み + 事前 gzip 圧縮の検証
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mai-snap-test-"));
    try {
      const target = path.join(tmpDir, "sample.json");
      await writeJsonAtomic(target, { a: 1, b: "ok" });
      const loaded = readJsonSyncSafe(target);
      ok("writeJsonAtomic で JSON が正しく読み戻せる", loaded && loaded.a === 1 && loaded.b === "ok");
      const gzExists = fs.existsSync(`${target}.gz`);
      const gzParsed = gzExists ? JSON.parse(zlib.gunzipSync(fs.readFileSync(`${target}.gz`)).toString("utf8")) : null;
      ok("writeJsonAtomic で .json.gz も同時生成され展開一致する", gzExists && gzParsed && gzParsed.a === 1 && gzParsed.b === "ok");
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
    ok("badgeFlagFromStatus: 200=true / 404=false / 500・429=null（一時障害を false 扱いしない）",
      badgeFlagFromStatus(200) === true && badgeFlagFromStatus(404) === false && badgeFlagFromStatus(500) === null && badgeFlagFromStatus(429) === null);

    // 3. 通知統計・スケジュールスナップショット JSON の分離生成と snapshot 返却
    const histBase = path.basename(DB_NAME, path.extname(DB_NAME));
    const statsJsonPath = path.join(projectDir, "webui", `notification-stats-${histBase}.json`);
    const eventsJsonPath = path.join(projectDir, "webui", `events-snapshot-${histBase}.json`);
    let statsExists = false;
    let eventsExists = false;
    for (let i = 0; i < 25; i++) {
      statsExists = fs.existsSync(statsJsonPath);
      eventsExists = fs.existsSync(eventsJsonPath);
      if (statsExists && eventsExists) break;
      await sleep(200);
    }
    ok("起動後に分離された notification-stats JSON が生成される", statsExists, statsJsonPath);
    ok("起動後に分離された events-snapshot JSON が生成される", eventsExists, eventsJsonPath);

    const statsRes = await request("GET", "/api/notifications/stats?years=1");
    ok("GET /api/notifications/stats?years=1 -> 200 & snapshot 返却", statsRes.status === 200 && statsRes.headers["x-stats-source"] === "snapshot", `status=${statsRes.status} src=${statsRes.headers["x-stats-source"]}`);

    const detailRes = await request("GET", "/api/notifications/stats/detail?years=1");
    ok("GET /api/notifications/stats/detail?years=1 -> 200 & snapshot 返却", detailRes.status === 200 && detailRes.headers["x-stats-source"] === "snapshot" && detailRes.json && detailRes.json.summary != null, `status=${detailRes.status} src=${detailRes.headers["x-stats-source"]}`);

    const weeklyRes = await request("GET", "/api/events/weekly");
    ok("GET /api/events/weekly -> 200 & snapshot 返却", weeklyRes.status === 200 && weeklyRes.headers["x-events-source"] === "snapshot" && Array.isArray(weeklyRes.json && weeklyRes.json.week) && weeklyRes.json.week.length === 7, `status=${weeklyRes.status} src=${weeklyRes.headers["x-events-source"]}`);

    // 4. /api/history の LEFT JOIN 最適化後の正常応答
    const histRes = await request("GET", "/api/history?limit=5&offset=0");
    ok("GET /api/history -> 200 & logs 配列を返す", histRes.status === 200 && histRes.json && Array.isArray(histRes.json.logs), `status=${histRes.status}`);

    // 5. 内部リフレッシュ API の認証ガード（トークンなし -> 401）
    const unauthRefresh = await request("POST", "/api/internal/archive/refresh");
    ok("POST /api/internal/archive/refresh 認証なし -> 401", unauthRefresh.status === 401, `status=${unauthRefresh.status}`);
  },
};
