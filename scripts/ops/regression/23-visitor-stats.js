"use strict";
// 回帰テスト [23] 訪問者統計（POST /api/visit・集計・管理 API の認証・プライバシー）
const path = require("path");

module.exports = {
  id: 23,
  async run(ctx) {
    const { ok, request, sleep, projectDir, DB_NAME } = ctx;
    const sqlite3 = require(path.join(projectDir, "services", "sqlite-compat.js")).verbose();
    const sdb = new sqlite3.Database(path.join(projectDir, DB_NAME));
    const dbAll = (sql, params = []) => ctx.dbAll(sdb, sql, params);
    const vs = require(path.join(projectDir, "services", "visitor-stats.js"));
    console.log("[23] 訪問者統計");

    // --- 分類（純粋関数） ---
    const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
    const winChrome = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    const androidTab = "Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    const ipadOs = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
    const c1 = vs.classifyUa(iphone);
    ok("iPhone Safari → スマホ / iOS / Safari", c1.device === "スマホ" && c1.os === "iOS" && c1.browser === "Safari", JSON.stringify(c1));
    const c2 = vs.classifyUa(winChrome);
    ok("Windows Chrome → PC / Windows / Chrome", c2.device === "PC" && c2.os === "Windows" && c2.browser === "Chrome", JSON.stringify(c2));
    const c3 = vs.classifyUa(androidTab);
    ok("Android（Mobile なし）→ タブレット", c3.device === "タブレット" && c3.os === "Android", JSON.stringify(c3));
    const c4 = vs.classifyUa(ipadOs, { touch: true });
    ok("Mac UA でもタッチ対応なら iPad（タブレット / iOS）", c4.device === "タブレット" && c4.os === "iOS", JSON.stringify(c4));
    ok("ボット UA を除外", vs.isBot("Mozilla/5.0 (compatible; Googlebot/2.1)") && vs.isBot("curl/8.0") && vs.isBot("") && !vs.isBot(winChrome));
    ok("パスを丸める", vs.normalizePath("/") === "/" && vs.normalizePath("/archive/abc?x=1") === "/archive/" && vs.normalizePath("/logs.html") === "/logs/" && vs.normalizePath("javascript:alert(1)") === "その他" && vs.normalizePath(null) === "/");
    ok("流入元はドメインだけ・自サイト内は数えない",
      vs.referrerOf("https://t.co/abc", "koinoyamai.love") === "x.com"
      && vs.referrerOf("https://www.google.co.jp/search?q=secret", "koinoyamai.love") === "google"
      && vs.referrerOf("https://example.com/path?token=abc", "koinoyamai.love") === "example.com"
      && vs.referrerOf("https://koinoyamai.love/archive/", "koinoyamai.love") === null
      && vs.referrerOf("", "koinoyamai.love") === "（直接・不明）");
    ok("CF-IPCountry の検証", vs.countryOf({ headers: { "cf-ipcountry": "jp" } }) === "JP" && vs.countryOf({ headers: { "cf-ipcountry": "XX" } }) === "??" && vs.countryOf({ headers: { "cf-ipcountry": "<script>" } }) === "??" && vs.countryOf({ headers: {} }) === "??");
    ok("created_at（UTC）を JST の日付にする", vs.createdDay("2026-11-29 16:00:00") === "2026-11-30" && vs.createdDay("2026-11-29 14:59:59") === "2026-11-29");

    // --- API ---
    const send = (ua, ip, body, extra = {}) => request("POST", "/api/visit", {
      body: JSON.stringify(body),
      headers: { "user-agent": ua, "cf-connecting-ip": ip, ...extra },
    });
    const r1 = await send(iphone, "203.0.113.10", { p: "/", r: "https://t.co/x", s: 0, t: 1 }, { "cf-ipcountry": "JP" });
    ok("POST /api/visit → 204", r1.status === 204, `got ${r1.status}`);
    await send(iphone, "203.0.113.10", { p: "/archive/", r: "https://koinoyamai.love/" }, { "cf-ipcountry": "JP" });
    await send(winChrome, "203.0.113.11", { p: "/logs/", r: "" }, { "cf-ipcountry": "US" });
    const rb = await send("Mozilla/5.0 (compatible; bingbot/2.0)", "203.0.113.12", { p: "/" });
    ok("ボットにも 204 を返す", rb.status === 204);
    await sleep(400);

    const daily = await dbAll("SELECT uniques, pageviews FROM visit_daily");
    ok("ユニーク 2・PV 3（同じ人の 2 回目は PV だけ・ボットは数えない）",
      daily.length === 1 && daily[0].uniques === 2 && daily[0].pageviews === 3, JSON.stringify(daily));
    const dims = await dbAll("SELECT dim, key, n FROM visit_dim_daily ORDER BY dim, key");
    const get = (dim, key) => (dims.find((d) => d.dim === dim && d.key === key) || {}).n || 0;
    ok("国の内訳（JP 1・US 1）", get("country", "JP") === 1 && get("country", "US") === 1, JSON.stringify(dims));
    ok("端末の内訳（スマホ 1・PC 1）", get("device", "スマホ") === 1 && get("device", "PC") === 1);
    ok("流入元はその日の最初のアクセスだけ（x.com 1・直接 1）", get("referrer", "x.com") === 1 && get("referrer", "（直接・不明）") === 1 && !dims.some((d) => d.dim === "referrer" && /koinoyamai/.test(d.key)));
    ok("ページ別 PV（/・/archive/・/logs/）", get("path", "/") === 1 && get("path", "/archive/") === 1 && get("path", "/logs/") === 1);

    // プライバシー: IP・UA を平文で保存していない
    const tables = (await dbAll("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'visit%'")).map((r) => r.name);
    ok("salt・既訪問ハッシュの表を DB に作らない（バックアップから IP を逆算されない）", !tables.includes("visit_salt") && !tables.includes("visit_seen") && tables.includes("visit_daily"), JSON.stringify(tables));
    let leaked = false;
    for (const t of tables) {
      const rows = await dbAll(`SELECT * FROM ${t}`);
      const s = JSON.stringify(rows);
      if (s.includes("203.0.113") || s.includes("iPhone") || s.includes("Windows NT")) leaked = true;
    }
    ok("IP アドレス・User-Agent を保存していない", !leaked);

    // 日付が変わると前日の salt と既訪問ハッシュは消える
    const tomorrow = new Date(Date.now() + 24 * 3600 * 1000);
    const mem = new sqlite3.Database(":memory:");
    vs.createTables(mem);
    await new Promise((r) => mem.run("SELECT 1", [], r));
    const now1 = new Date();
    const a = await vs.recordVisit(mem, { ip: "198.51.100.1", ua: winChrome, country: "JP", path: "/", referrer: "", now: now1 });
    const b = await vs.recordVisit(mem, { ip: "198.51.100.1", ua: winChrome, country: "JP", path: "/", referrer: "", now: tomorrow });
    ok("翌日は同じ人も新しいユニーク（日ごとに別人扱い）", a === "new" && b === "new", `${a} ${b}`);

    // 1 人あたりの PV 上限
    let last = "";
    for (let i = 0; i < 305; i++) last = await vs.recordVisit(mem, { ip: "198.51.100.2", ua: winChrome, country: "JP", path: "/", referrer: "", now: tomorrow });
    ok("1 人・1 日の PV は上限で止まる", last === "capped", last);

    // 同じ IP から UA を変えて「新しい人」を量産しても、1 日の上限で止まる
    const results = [];
    for (let i = 0; i < 30; i++) results.push(await vs.recordVisit(mem, { ip: "198.51.100.3", ua: `${winChrome} X/${i}`, country: "JP", path: "/", referrer: `https://spam${i}.example/`, now: tomorrow }));
    ok("同じ IP の新規ユニークは 1 日 20 まで", results.filter((r) => r === "new").length === 20 && results[29] === "capped", results.join(","));
    const refs = await new Promise((r) => mem.all("SELECT key FROM visit_dim_daily WHERE dim = 'referrer' AND key LIKE 'spam%'", [], (e, rows) => r(rows || [])));
    ok("同じ IP が作れる流入元の種類は上限まで（残りは「その他」）", refs.length <= 10, `${refs.length}`);

    // 再起動（メモリが空）しても、その日の種類数の上限は DB から復元する
    const day2 = vs.dayOf(tomorrow);
    for (let i = 0; i < 200; i++) await new Promise((r) => mem.run("INSERT OR IGNORE INTO visit_dim_daily (day, dim, key, n) VALUES (?, 'referrer', ?, 1)", [day2, `fill${i}.example`], r));
    vs._resetState();
    await vs.recordVisit(mem, { ip: "198.51.100.4", ua: winChrome, country: "JP", path: "/", referrer: "https://after-restart.example/", now: tomorrow });
    const after = await new Promise((r) => mem.all("SELECT key FROM visit_dim_daily WHERE day = ? AND dim = 'referrer' AND key = 'after-restart.example'", [day2], (e, rows) => r(rows || [])));
    ok("再起動後も 1 日の種類数の上限が効く", after.length === 0);

    // 購読者数: 推定の埋め戻しとスナップショット
    await new Promise((r) => mem.run(`CREATE TABLE subscriptions (id INTEGER PRIMARY KEY, created_at DATETIME)`, [], r));
    await new Promise((r) => mem.run(`CREATE TABLE android_devices (id INTEGER PRIMARY KEY, created_at DATETIME, is_debug INTEGER DEFAULT 0)`, [], r));
    const ago = (d) => new Date(Date.now() - d * 86400000).toISOString().replace("T", " ").slice(0, 19);
    for (const d of [10, 5, 5, 1]) await new Promise((r) => mem.run("INSERT INTO subscriptions (created_at) VALUES (?)", [ago(d)], r));
    await new Promise((r) => mem.run("INSERT INTO android_devices (created_at) VALUES (?)", [ago(3)], r));
    // デバッグ端末は購読者統計に数えない
    await new Promise((r) => mem.run("INSERT INTO android_devices (created_at, is_debug) VALUES (?, 1)", [ago(2)], r));
    const filled = await vs.backfillSubscribers(mem);
    const again = await vs.backfillSubscribers(mem);
    ok("過去の購読者数を推定で埋める（2 回目は何もしない）", filled >= 10 && again === 0, `${filled} ${again}`);
    await vs.snapshotSubscribers(mem);
    const stats = await vs.getStats(mem, { days: 30 });
    const todaySub = stats.subscribers[stats.subscribers.length - 1];
    ok("今日の購読者数は実測（Web Push 4・Android 1）", todaySub.webPush === 4 && todaySub.android === 1 && todaySub.estimated === false, JSON.stringify(todaySub));
    ok("集計 API の形（30 日分・内訳あり）", stats.daily.length === 30 && Array.isArray(stats.dims.country) && stats.currentSubscribers.webPush === 4);
    mem.close();
    sdb.close();

    // 管理 API は認証必須
    const adm = await request("GET", "/api/admin/visitor-stats");
    ok("GET /api/admin/visitor-stats は未認証で 401/403", adm.status === 401 || adm.status === 403, `got ${adm.status}`);
  },
};
