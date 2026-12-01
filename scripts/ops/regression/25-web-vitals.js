"use strict";
// 回帰テスト [25] 表示速度（実際の利用者の Core Web Vitals）: POST /api/vitals・集計・プライバシー
const fs = require("fs");
const path = require("path");

module.exports = {
  id: 25,
  async run(ctx) {
    const { ok, request, sleep, projectDir, DB_NAME } = ctx;
    const sqlite3 = require(path.join(projectDir, "services", "sqlite-compat.js")).verbose();
    const sdb = new sqlite3.Database(path.join(projectDir, DB_NAME));
    const dbAll = (sql, params = []) => ctx.dbAll(sdb, sql, params);
    const wv = require(path.join(projectDir, "services", "web-vitals.js"));
    console.log("[25] 表示速度（Core Web Vitals）");

    // --- 純粋関数 ---
    ok("値を区間に丸める（1 秒未満 50ms・5 秒未満 100ms・CLS は 5 刻み）",
      wv.bucketOf("lcp", 2345) === 2400 && wv.bucketOf("lcp", 820) === 850 && wv.bucketOf("lcp", 0) === 0
      && wv.bucketOf("lcp", 99999) === 20000 && wv.bucketOf("cls", 123) === 125 && wv.bucketOf("cls", 5000) === 2000);
    ok("ページは既知のものだけ（それ以外は「その他」）",
      wv.pageKey("/") === "/" && wv.pageKey("/archive/abc") === "/archive/" && wv.pageKey("/logs.html") === "/logs/"
      && wv.pageKey("/spam-12345/") === "その他" && wv.pageKey(null) === "/");
    ok("75 パーセンタイル（区間の上端）",
      wv.p75([{ bucket: 100, n: 3 }, { bucket: 200, n: 1 }]) === 100
      && wv.p75([{ bucket: 100, n: 1 }, { bucket: 200, n: 1 }, { bucket: 300, n: 2 }]) === 300
      && wv.p75([]) === null);
    ok("Google の基準で判定する",
      wv.rating("lcp", 2500) === "good" && wv.rating("lcp", 2600) === "needs-improvement" && wv.rating("lcp", 4100) === "poor"
      && wv.rating("cls", 100) === "good" && wv.rating("inp", 600) === "poor" && wv.rating("lcp", null) === null);

    // --- API ---
    const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
    const winChrome = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    const send = (ua, ip, body) => request("POST", "/api/vitals", {
      body: JSON.stringify(body),
      headers: { "user-agent": ua, "cf-connecting-ip": ip },
    });
    const r1 = await send(iphone, "203.0.113.30", { p: "/", t: 1, lcp: 1800, inp: 120, cls: 30, fcp: 900, ttfb: 300 });
    ok("POST /api/vitals → 204", r1.status === 204, `got ${r1.status}`);
    await send(iphone, "203.0.113.31", { p: "/", t: 1, lcp: 3200, cls: 0, fcp: 1500, ttfb: 600 });
    await send(winChrome, "203.0.113.32", { p: "/archive/", lcp: 1200, inp: 80, cls: 0 });
    // 不正な値（負・上限超え・文字列）は捨て、正しい指標だけ残す
    await send(winChrome, "203.0.113.33", { p: "/info/", lcp: -5, inp: 999999, cls: "0", fcp: 700 });
    // ボット・未知のページ
    await send("Mozilla/5.0 (compatible; Googlebot/2.1)", "203.0.113.34", { p: "/wave/", lcp: 1234, cls: 0 });
    await send(winChrome, "203.0.113.35", { p: "/spam-page/", lcp: 1000 });
    await sleep(400);

    const rows = await dbAll("SELECT path, device, metric, bucket, n FROM vitals_daily ORDER BY path, device, metric, bucket");
    const sumOf = (pred) => rows.filter(pred).reduce((a, r) => a + r.n, 0);
    ok("スマホのトップの LCP が 2 件（1800→1800・3200→3200）",
      sumOf((r) => r.path === "/" && r.device === "スマホ" && r.metric === "lcp") === 2
      && rows.some((r) => r.path === "/" && r.metric === "lcp" && r.bucket === 1800)
      && rows.some((r) => r.path === "/" && r.metric === "lcp" && r.bucket === 3200), JSON.stringify(rows));
    ok("PC のアーカイブは PC として数える", sumOf((r) => r.path === "/archive/" && r.device === "PC") === 3);
    ok("不正な値は捨てて、正しい指標（fcp）だけ残す",
      sumOf((r) => r.path === "/info/") === 1 && rows.some((r) => r.path === "/info/" && r.metric === "fcp"));
    ok("ボットは数えない（ボットだけが送ったページの行が無い）", !rows.some((r) => r.path === "/wave/"));
    ok("未知のページは「その他」", sumOf((r) => r.path === "その他") === 1 && !rows.some((r) => /spam/.test(r.path)));
    const cols = (await dbAll("PRAGMA table_info(vitals_daily)")).map((c) => c.name);
    ok("IP・User-Agent を保存しない（列は day / path / device / metric / bucket / n だけ）",
      cols.join(",") === "day,path,device,metric,bucket,n", cols.join(","));

    // NaN / Infinity / 文字列の数字は捨てる（JSON では来ないが、直接呼んだときも守る）
    wv._resetState();
    const fakeDb = { run: (sql, p, cb) => cb(null), all: (s, p, cb) => cb(null, []) };
    const rNaN = await wv.recordVitals(fakeDb, { ip: "198.51.100.1", ua: winChrome, path: "/", values: { lcp: NaN, inp: Infinity, cls: "5", fcp: -1, ttfb: 60001 } });
    ok("NaN・Infinity・文字列・負・上限超えだけなら記録しない", rNaN === "empty", rNaN);
    const routeSrc = fs.readFileSync(path.join(projectDir, "routes", "visitor-stats.js"), "utf8");
    ok("1 日の件数の上限はレート制限と同じ単位（IPv6 は /56）で数える", routeSrc.includes("ip: ipKeyGenerator(vs.clientIp(req)),"));

    // 同じ IP からの件数の上限（直接呼ぶ。API はレート制限が先に効くため）
    wv._resetState();
    let capped = 0;
    for (let i = 0; i < 205; i++) {
      const r = await wv.recordVitals({ run: (sql, p, cb) => cb(null), all: (s, p, cb) => cb(null, []) },
        { ip: "198.51.100.9", ua: winChrome, path: "/", values: { lcp: 1000 } });
      if (r === "capped") capped++;
    }
    ok("同じ IP からは 1 日 200 件まで", capped === 5, `capped=${capped}`);

    // 集計
    const st = await wv.getVitalsStats(sdb, { days: 7 });
    const allPhone = st.items.find((x) => x.path === null && x.device === "スマホ");
    ok("集計: 全ページ × スマホの LCP 75 パーセンタイル = 3200（不良ではなく要改善）",
      allPhone && allPhone.lcp.p75 === 3200 && allPhone.lcp.rating === "needs-improvement" && allPhone.lcp.n === 2,
      JSON.stringify(allPhone && allPhone.lcp));
    ok("集計: 全ページの行が先頭・推移は日数分", st.items[0].path === null && Array.isArray(st.trend["スマホ"]) && st.trend["スマホ"].length === 7);

    // 送信側
    const beacon = fs.readFileSync(path.join(projectDir, "webui", "js", "visit-beacon.js"), "utf8");
    const gpcAt = beacon.indexOf("globalPrivacyControl");
    ok("ビーコンは追跡拒否（GPC / DNT）の確認の後で /api/vitals を送る",
      gpcAt > 0 && beacon.indexOf("'/api/vitals'") > gpcAt && /visibilitychange/.test(beacon));

    sdb.close();
  },
};
