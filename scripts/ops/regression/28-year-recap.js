"use strict";
// 回帰テスト [28] 1 年のまとめ（/recap/<年>/。services/year-recap.js・GET /api/recap/:year）
const fs = require("fs");
const path = require("path");

module.exports = {
  id: 28,
  async run(ctx) {
    const { ok, request, projectDir } = ctx;
    const yr = require(path.join(projectDir, "services", "year-recap.js"));
    console.log("\n[28] 1 年のまとめ");

    const v = (id, date, at, sec, extra = {}) => ({ video_id: id, title: `t-${id}`, kind: "live_archive", stream_date_jst: date, stream_at_jst: `${date} ${at}`, duration_sec: sec, view_count: 0, like_count: 0, categories: [], collaborators: [], availability: "public", ...extra });
    const videos = [
      v("a", "2026-01-05", "21:00:00", 3600, { view_count: 500, like_count: 50, categories: ["雑談", "お知らせ"], game_title: "Minecraft" }),
      v("b", "2026-01-05", "23:30:00", 7200, { view_count: 900, like_count: 70, categories: ["ASMR", "雑談"], collaborators: ["ゆい"] }),
      v("c", "2026-03-10", "12:00:00", 1800, { view_count: 100, categories: ["雑談"] }),
      v("d", "2025-12-31", "23:59:00", 9999, { view_count: 99999 }), // 前の年
      { video_id: "e", kind: "upload", stream_date_jst: "2026-02-01", categories: ["Shorts"] },
      { video_id: "f", kind: "upload", stream_date_jst: null },
    ];
    const s = yr.summarizeVideos(videos, 2026);
    ok("その年の配信だけを数える（前の年・日付の無い動画は入れない）", s.streams.count === 3 && s.uploads.count === 1 && s.uploads.shorts === 1, JSON.stringify({ c: s.streams.count, u: s.uploads }));
    ok("配信時間・配信した日・平均", s.streams.totalSec === 12600 && s.streams.days === 2 && s.streams.avgSec === 4200);
    ok("月別（1 月 2 回・3 月 1 回、12 か月そろう）", s.streams.monthly.length === 12 && s.streams.monthly[0].count === 2 && s.streams.monthly[0].sec === 10800 && s.streams.monthly[2].count === 1);
    ok("曜日（2026-01-05 は月曜）と開始時刻", s.streams.byDow[1] === 2 && s.streams.byHour[21] === 1 && s.streams.byHour[23] === 1 && s.streams.byHour[12] === 1);
    ok("ジャンルは多い順、「お知らせ」は数えない", s.streams.categories[0].name === "雑談" && s.streams.categories[0].count === 3 && !s.streams.categories.some((c) => c.name === "お知らせ"));
    ok("再生数の多い順・最長の配信", s.streams.topViewed.map((x) => x.video_id).join() === "b,a,c" && s.streams.longest.video_id === "b");
    ok("ゲーム・コラボ", s.streams.games[0].name === "Minecraft" && s.streams.collaborators[0].name === "ゆい");
    ok("流行語は上位 10 語", yr.summarizeBuzzwords({ 2026: { buzzwords: Array.from({ length: 12 }, (_, i) => ({ word: `w${i}`, count: i })) } }, 2026).length === 10
      && yr.summarizeBuzzwords({}, 2026).length === 0);

    // 年末までは final: false、年が明けたら true
    const during = await yr.buildRecap(null, 2026, { videos, now: new Date("2026-12-02T03:00:00Z") });
    const after = await yr.buildRecap(null, 2026, { videos, now: new Date("2027-01-01T00:00:00+09:00") });
    ok("年の途中は集計中（final: false・今日まで）", during.final === false && during.rangeEnd === "2026-12-02");
    ok("年が明けたら確定（final: true・12/31 まで）", after.final === true && after.rangeEnd === "2026-12-31");

    // 通知の数は JST の暦年で数える（UTC で保存されている）
    const sqls = [];
    const fakeDb = { all: (sql, p, cb) => { sqls.push([sql, p]); cb(null, sql.includes("subscriber_daily") ? [] : [{ platform: "twitterMain", n: 5 }, { platform: "fanbox", n: 2 }]); } };
    const withPosts = await yr.buildRecap(fakeDb, 2026, { videos, now: new Date("2026-06-01T00:00:00Z") });
    const postSql = sqls.find(([q]) => q.includes("FROM notifications"));
    ok("X・FANBOX の数", withPosts.posts.x === 5 && withPosts.posts.fanbox === 2 && withPosts.posts.total === 7);
    ok("通知は JST の 1/1 0 時〜翌年 1/1 0 時で数える・記念日やテストは除く",
      postSql && postSql[1][0] === "2026-01-01 00:00:00" && /'-9 hours'/.test(postSql[0]) && /milestone/.test(postSql[0]));

    // API
    const cur = Number(yr.jstToday().slice(0, 4));
    const r = await request("GET", `/api/recap/${cur}`);
    ok("GET /api/recap/<今年> → 200", r.status === 200 && r.json && r.json.year === cur && r.json.streams && Array.isArray(r.json.availableYears), `status=${r.status}`);
    ok("年末までは短いキャッシュ", /max-age=300/.test(String(r.headers["cache-control"] || "")));
    const bad = await Promise.all([`/api/recap/${cur + 1}`, "/api/recap/2019", "/api/recap/abcd", "/api/recap/02026"].map((u) => request("GET", u)));
    ok("未来の年・アーカイブより前の年・不正な年は 404", bad.every((x) => x.status === 404), bad.map((x) => x.status).join(","));

    // ページ
    const html = fs.readFileSync(path.join(projectDir, "webui", "recap.html"), "utf8");
    ok("ページは生成済みで /js/recap.js を読む・背景は白", /\/js\/recap\.js\?v=/.test(html) && /class="recap-page"/.test(html)
      && /body\.recap-page \{\s*background: #fff;/.test(fs.readFileSync(path.join(projectDir, "webui", "css", "recap.css"), "utf8")));
  },
};
