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
    {
      const many = Array.from({ length: 9 }, (_, i) => v(`g${i}`, `2026-04-0${i + 1}`, "21:00:00", 3600, { game_title: `ゲーム${i}` }));
      many.push(v("t1", "2026-05-01", "21:00:00", 3600, { game_title: "トモコレ" }), v("t2", "2026-05-02", "21:00:00", 3600, { game_title: "トモダチコレクション" }));
      const g = yr.summarizeVideos(many, 2026).streams.games;
      ok("遊んだゲームは上位 5 本で切らずに全部出す・略称はまとめる", g.length === 10 && g[0].name === "トモダチコレクション" && g[0].count === 2 && !g.some((x) => x.name === "トモコレ"), JSON.stringify(g));
    }
    ok("流行語は上位 40 語", yr.BUZZ_N === 40 && yr.summarizeBuzzwords({ 2026: { buzzwords: Array.from({ length: 60 }, (_, i) => ({ word: `w${i}`, count: i })) } }, 2026).length === 40
      && yr.summarizeBuzzwords({}, 2026).length === 0);

    // 通知の 1 年のまとめ（YouTube 以外の数字。通知の統計ページと同じ種別のまとめ方）
    const nd = [["2026-01-01", 2], ["2026-01-02", 5], ["2026-01-03", 1], ["2026-01-10", 5], ["2026-01-11", 3]]
      .map(([date, count]) => ({ date, count }));
    const ns = yr.summarizeNotify(nd,
      [{ platform: "twitterMain", n: 6 }, { platform: "twitter", n: 2 }, { platform: "youtube", n: 7 }, { platform: "unknown", n: 99 }],
      [{ dow: 2, h: 23, n: 9 }, { dow: 2, h: 21, n: 1 }, { dow: 5, h: 12, n: 6 }],
      "2026-01-01", "2026-01-16");
    ok("通知のまとめ: 総数・日数・1 日平均（年の途中は今日までの日数で割る）",
      ns.total === 16 && ns.days === 5 && ns.perDay === 1, JSON.stringify(ns));
    ok("通知のまとめ: 最長の連続日数と期間（同じ長さなら早いほう）",
      ns.longestStreak.days === 3 && ns.longestStreak.from === "2026-01-01" && ns.longestStreak.to === "2026-01-03", JSON.stringify(ns.longestStreak));
    ok("通知のまとめ: いちばん多い日（同数なら早い日）", ns.maxDay.date === "2026-01-02" && ns.maxDay.count === 5);
    ok("通知のまとめ: いちばん多い種類は表記ゆれをまとめ、その他は除く",
      ns.topType && ns.topType.key === "twitter-main" && ns.topType.label === "X（メイン）" && ns.topType.count === 8, JSON.stringify(ns.topType));
    ok("通知のまとめ: いちばん多い曜日・時間帯", ns.topDow.dow === 2 && ns.topDow.count === 10 && ns.topHour.hour === 23 && ns.topHour.count === 9);
    ok("通知のまとめ: 通知の無い年は null", yr.summarizeNotify([], [], [], "2026-01-01", "2026-12-31") === null
      && yr.summarizeNotify(null, null, null, "2026-01-01", "2026-12-31") === null);
    ok("通知の種別は通知の統計ページと同じ", yr.notifyType("koinoyamai17") === "unknown" && yr.notifyType("twitter-sub") === "twitter-sub"
      && yr.notifyType("youtube community") === "youtube-community" && yr.notifyType("c:mai") === "twitcasting");
    // 画面: ヒートマップの枠・流行語の「もっと見る」・画像にジャンルを描かない
    {
      const fs = require("fs");
      const path = require("path");
      const js = fs.readFileSync(path.join(ctx.projectDir, "webui/js/recap.js"), "utf8");
      const page = fs.readFileSync(path.join(ctx.projectDir, "webui/pages/recap.html"), "utf8");
      const draw = js.slice(js.indexOf("function drawImage"), js.indexOf("function prepareImage"));
      ok("ページに通知の量のヒートマップと流行語の「もっと見る」がある", /id="recap-heat"/.test(page) && /通知の量/.test(page) && /id="recap-buzz-more"/.test(page) && /renderHeat\(d\)/.test(js));
      ok("保存画像: 通知の量のヒートマップを描き、配信のジャンルは描かない", /calendar\(d\.year, d\.notifyDaily/.test(draw) && !/ジャンル/.test(draw) && !/s\.categories/.test(draw));
      ok("保存画像の背景イラストは同じサイトのファイル（Canvas を汚染しない）", /var BG_SRC = '\/[^/]/.test(js) && !/crossOrigin/.test(js));
    }
    const bw = yr.summarizeBuzzwords({ 2026: { buzzwords: [{ word: "タロット", count: 9, examples: [
      { video_id: "a", title: "t-a", url: "https://www.youtube.com/watch?v=a" },
      { video_id: "zz", title: "bad", url: "javascript:alert(1)" },
      { video_id: "b", title: "t-b", url: "https://www.youtube.com/watch?v=b" },
      { video_id: "c", title: "t-c", url: "https://www.youtube.com/watch?v=c" }] }] } }, 2026, videos);
    ok("流行語から配信へ飛べる（3 本まで・https だけ・配信日つき）", bw[0].videos.length === 2
      && bw[0].videos[0].url === "https://www.youtube.com/watch?v=a" && bw[0].videos[0].date === "2026-01-05"
      && !bw[0].videos.some((x) => /javascript/.test(x.url)), JSON.stringify(bw[0].videos));

    // コラボ: collaborators が空でもカテゴリ「コラボ」の配信は数える
    const cs = yr.summarizeVideos([...videos, v("g", "2026-09-18", "21:00:00", 3600, { categories: ["コラボ", "晩酌"] })], 2026).streams.collabStreams;
    ok("コラボ配信は名前の無いカテゴリ「コラボ」の配信も出す（日付順・名前は分かるときだけ）",
      cs.map((x) => x.video_id).join() === "b,g" && cs[0].with.join() === "ゆい" && cs[1].with.length === 0, JSON.stringify(cs.map((x) => [x.video_id, x.with])));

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

    // 通知数の JST 境界を実際の SQLite で確かめる（created_at は UTC で保存）
    const { DatabaseSync } = require("node:sqlite");
    const mem = new DatabaseSync(":memory:");
    mem.exec("CREATE TABLE notifications (id INTEGER PRIMARY KEY, platform TEXT, created_at DATETIME)");
    const ins = mem.prepare("INSERT INTO notifications (platform, created_at) VALUES (?, ?)");
    [["twitterMain", "2025-12-31 14:59:59"], // JST 2025-12-31 23:59:59 → 前の年
      ["twitterMain", "2025-12-31 15:00:00"], // JST 2026-01-01 00:00:00 → 今年
      ["twitterMain", "2026-12-31 14:59:59"], // JST 2026-12-31 23:59:59 → 今年
      ["twitterMain", "2026-12-31 15:00:00"], // JST 2027-01-01 → 次の年
      ["test", "2026-06-01 00:00:00"], ["milestone", "2026-06-01 00:00:00"]].forEach((r) => ins.run(...r));
    const memDb = { all: (sql, p, cb) => { try { cb(null, mem.prepare(sql).all(...p)); } catch (e) { cb(e); } } };
    const real = await yr.buildRecap(memDb, 2026, { videos: [], now: new Date("2026-06-01T00:00:00Z") });
    ok("実際の SQLite で JST の 1 年分だけ数える（境界の前後・テストや記念日は除く）", real.posts.x === 2 && real.posts.total === 2, JSON.stringify(real.posts));
    ok("日ごとの通知の数（ヒートマップ用）も JST の日付で数える", JSON.stringify(real.notifyDaily) === JSON.stringify([
      { date: "2026-01-01", count: 1 }, { date: "2026-12-31", count: 1 }]), JSON.stringify(real.notifyDaily));
    ok("DB が無いときは通知のヒートマップを出さない", during.notifyDaily === null);
    ok("実際の SQLite で通知のまとめ（曜日・時間帯も JST）", real.notify && real.notify.total === 2 && real.notify.topType.key === "twitter-main"
      && real.notify.topDow.dow === 4 && real.notify.topDow.count === 2 && real.notify.topHour.hour === 0, JSON.stringify(real.notify));
    ok("DB が無いときは通知のまとめを出さない", during.notify === null);
    mem.close();

    // キャッシュ: 10 分以内・同じスナップショットなら作り直さない／スナップショットが変われば作り直す／同時アクセスは 1 回にまとめる
    yr._clearCache();
    let builds = 0;
    // 1 回の集計で通知の問い合わせは 3 本（プラットフォーム別・日別・曜日×時）。プラットフォーム別の 1 本で集計の回数を数える
    const countingDb = { all: (sql, p, cb) => { if (/AS platform,/.test(sql)) builds++; cb(null, []); } };
    let snapObj = { generatedAt: "g1", videos, buzzwords: {} };
    const opt = (iso) => ({ getSnapshot: () => snapObj, now: new Date(iso) });
    await Promise.all([yr.getRecap(countingDb, 2026, opt("2026-06-01T00:00:00Z")), yr.getRecap(countingDb, 2026, opt("2026-06-01T00:00:00Z"))]);
    ok("同時の 2 件は 1 回の集計にまとめる", builds === 1, `builds=${builds}`);
    await yr.getRecap(countingDb, 2026, opt("2026-06-01T00:05:00Z"));
    ok("10 分以内は作り直さない", builds === 1);
    await yr.getRecap(countingDb, 2026, opt("2026-06-01T00:11:00Z"));
    ok("10 分たったら作り直す", builds === 2);
    snapObj = { ...snapObj, generatedAt: "g2" };
    await yr.getRecap(countingDb, 2026, opt("2026-06-01T00:12:00Z"));
    ok("スナップショットが更新されたら作り直す", builds === 3);
    const fin = await yr.getRecap(countingDb, 2025, opt("2027-01-02T00:00:00Z"));
    ok("選べる年はその時点の今年まで（確定した年のページにも新しい年が出る）", fin.availableYears[0] === 2027 && fin.final === true);
    yr._clearCache();

    // 上流の URL は https だけ
    const bad1 = yr.summarizeVideos([v("x1", "2026-02-02", "20:00:00", 60, { url: "javascript:alert(1)", view_count: 1, video_id: "abcdefghijk" })], 2026);
    ok("javascript: の URL は使わず動画 ID から作り直す", bad1.streams.topViewed[0].url === "https://www.youtube.com/watch?v=abcdefghijk");

    // API
    const cur = Number(yr.jstToday().slice(0, 4));
    const r = await request("GET", `/api/recap/${cur}`);
    ok("GET /api/recap/<今年> → 200", r.status === 200 && r.json && r.json.year === cur && r.json.streams && Array.isArray(r.json.availableYears), `status=${r.status}`);
    ok("管理画面限定の端末数は公開 API に出さない", r.json && !("subscribers" in r.json) && !JSON.stringify(r.json).includes("subscriber"));
    const bad = await Promise.all([`/api/recap/${cur + 1}`, "/api/recap/2019", "/api/recap/abcd", "/api/recap/02026"].map((u) => request("GET", u)));
    ok("未来の年・アーカイブより前の年・不正な年は 404", bad.every((x) => x.status === 404), bad.map((x) => x.status).join(","));

    // ページ
    const html = fs.readFileSync(path.join(projectDir, "webui", "recap.html"), "utf8");
    ok("棒グラフは style 属性を使わない（CSP の style-src を締めても崩れない）", !/style="/.test(fs.readFileSync(path.join(projectDir, "webui", "js", "recap.js"), "utf8")));
    ok("配信・動画の数字は YouTube だけだと明記している（ページと保存画像）",
      html.includes("<strong>YouTube</strong> の数です") && html.includes("月ごとの配信（YouTube）") && html.includes("コラボ配信（YouTube）")
      && /YouTube のアーカイブから集計/.test(fs.readFileSync(path.join(projectDir, "webui", "js", "recap.js"), "utf8")));
    ok("ページは生成済みで /js/recap.js を読む・背景は白", /\/js\/recap\.js\?v=/.test(html) && /class="recap-page"/.test(html)
      && /body\.recap-page \{\s*background: #fff;/.test(fs.readFileSync(path.join(projectDir, "webui", "css", "recap.css"), "utf8")));
  },
};
