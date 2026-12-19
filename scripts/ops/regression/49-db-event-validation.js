"use strict";
// 回帰テスト [49]（DBイベントの confirmed 正規化・旧スキーマ移行・週間 upsert の排他）
const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

function dbAll(db, sql, params = []) {
  return new Promise((resolve, reject) => db.all(sql, params, (e, r) => (e ? reject(e) : resolve(r))));
}
function dbRun(db, sql, params = []) {
  return new Promise((resolve, reject) => db.run(sql, params, function (e) { e ? reject(e) : resolve(this); }));
}

module.exports = {
  id: 49,
  async run(ctx) {
    const { ok, request, projectDir, ADMIN_SECRET } = ctx;
    console.log("\n[49] DBイベントの confirmed 正規化・旧スキーマ移行・週間 upsert の排他");

    // 49-1: /api/admin/events の POST / PUT が confirmed を 1/0 に正規化する
    const adminHeaders = { "x-tailnet-admin": ADMIN_SECRET };
    const confirmedCases = [
      [true, 1], [1, 1], ["true", 1], ["1", 1],
      [false, 0], [0, 0], ["false", 0], ["0", 0], ["TRUE", 0], ["", 0], [null, 0], [2, 0],
    ];
    let postConfirmedOk = true;
    const postFailures = [];
    for (const [value, expected] of confirmedCases) {
      const res = await request("POST", "/api/admin/events", {
        headers: adminHeaders,
        body: { title: "reg49-post", start_time: "2099-01-01T12:00", platform: "other", confirmed: value },
      });
      const got = res.json && res.json.confirmed;
      if (res.status !== 200 || got !== expected) {
        postConfirmedOk = false;
        postFailures.push(`${JSON.stringify(value)} -> status=${res.status}, confirmed=${got}`);
      }
    }
    ok("POST /api/admin/events が confirmed を true/1/\"true\"/\"1\" のみ 1 に正規化する", postConfirmedOk, postFailures.join("; "));

    const createRes = await request("POST", "/api/admin/events", {
      headers: adminHeaders,
      body: { title: "reg49-put", start_time: "2099-01-01T12:00", platform: "other", confirmed: 1 },
    });
    const eventId = createRes.json && createRes.json.id;
    let putConfirmedOk = Number.isInteger(eventId);
    const putFailures = [];
    if (Number.isInteger(eventId)) {
      for (const [value, expected] of confirmedCases) {
        const res = await request("PUT", `/api/admin/events/${eventId}`, {
          headers: adminHeaders,
          body: { confirmed: value },
        });
        const got = res.json && res.json.confirmed;
        if (res.status !== 200 || got !== expected) {
          putConfirmedOk = false;
          putFailures.push(`${JSON.stringify(value)} -> status=${res.status}, confirmed=${got}`);
        }
      }
    }
    ok("PUT /api/admin/events/:id が confirmed を true/1/\"true\"/\"1\" のみ 1 に正規化する", putConfirmedOk, putFailures.join("; "));

    // 49-2: 旧 events テーブル（confirmed 列なし / confirmed NULL あり）の初期化移行
    const sqlite3 = require(path.join(projectDir, "services", "sqlite-compat"));
    const context = require(path.join(projectDir, "services", "context.js"));
    const { initDatabase } = require(path.join(projectDir, "services", "database.js"));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "reg49-"));
    const prevContextDb = context.db;
    const baseColumns = `
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL, start_time DATETIME, end_time DATETIME,
      url TEXT, thumbnail_url TEXT, platform TEXT,
      event_type TEXT DEFAULT 'live', description TEXT,
      status TEXT DEFAULT 'scheduled', external_id TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP`;
    try {
      const oldPath = path.join(tmpDir, "old-no-confirmed.db");
      let db = new sqlite3.Database(oldPath);
      await dbRun(db, `CREATE TABLE events (${baseColumns})`);
      await dbRun(db, "INSERT INTO events (title, start_time) VALUES (?, ?)", ["old-row", "2026-12-20T12:00:00"]);
      db.close();
      db = new sqlite3.Database(oldPath);
      context.db = db;
      initDatabase();
      const cols = await dbAll(db, "PRAGMA table_info(events)");
      const rows = await dbAll(db, "SELECT confirmed FROM events WHERE title = ?", ["old-row"]);
      ok("旧スキーマ（confirmed 列なし）でも初期化で confirmed 列が追加され既存行は 0 になる",
        cols.some((c) => c.name === "confirmed") && rows.length === 1 && rows[0].confirmed === 0,
        `cols=${cols.map((c) => c.name).join(",")} rows=${JSON.stringify(rows)}`);
      db.close();

      const nullPath = path.join(tmpDir, "old-null-confirmed.db");
      db = new sqlite3.Database(nullPath);
      await dbRun(db, `CREATE TABLE events (${baseColumns}, confirmed INTEGER, time_period TEXT)`);
      await dbRun(db, "INSERT INTO events (title, start_time, confirmed) VALUES (?, ?, NULL)", ["null-row", "2026-12-20T12:00:00"]);
      context.db = db;
      initDatabase();
      const nullRows = await dbAll(db, "SELECT confirmed FROM events WHERE title = ?", ["null-row"]);
      ok("旧スキーマ（confirmed が NULL）でも初期化後に confirmed が 0 へ正規化される",
        nullRows.length === 1 && nullRows[0].confirmed === 0, JSON.stringify(nullRows));
      db.close();
    } finally {
      context.db = prevContextDb;
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }

    // 49-3: weekly upsert は BEGIN IMMEDIATE で排他し、失敗時は ROLLBACK する
    const weeklySrc = fs.readFileSync(path.join(projectDir, "weekly", "index.js"), "utf8");
    const upsertStart = weeklySrc.indexOf("async function upsertEventUnsafe");
    const preNoticeStart = weeklySrc.indexOf("function hasSentPreNotice");
    const upsertSrc = upsertStart >= 0 && preNoticeStart > upsertStart ? weeklySrc.slice(upsertStart, preNoticeStart) : "";
    ok("weekly upsert は BEGIN IMMEDIATE で書き込みロックを取り、COMMIT / ROLLBACK で終了する",
      /BEGIN IMMEDIATE TRANSACTION/.test(upsertSrc) &&
      /db\.run\("COMMIT"/.test(upsertSrc) &&
      /db\.run\("ROLLBACK"/.test(upsertSrc) &&
      /fail\(err\)/.test(upsertSrc) && /done\(\)/.test(upsertSrc));

    const weeklyTmp = fs.mkdtempSync(path.join(os.tmpdir(), "reg49-weekly-"));
    try {
      const weeklyDbPath = path.join(weeklyTmp, "weekly.db");
      const relDb = path.relative(projectDir, weeklyDbPath).replace(/\\/g, "/");
      const script = `
        const path = require("path");
        const sqlite3 = require(${JSON.stringify(path.join(projectDir, "services", "sqlite-compat"))});
        const dbPath = path.join(${JSON.stringify(projectDir)}, "weekly", "..", process.env.DB_FILE_NAME);
        const db = new sqlite3.Database(dbPath);
        db.run("CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, start_time DATETIME, end_time DATETIME, url TEXT, thumbnail_url TEXT, platform TEXT, event_type TEXT DEFAULT 'live', description TEXT, status TEXT DEFAULT 'scheduled', external_id TEXT, time_period TEXT, confirmed INTEGER NOT NULL DEFAULT 1 CHECK (confirmed IN (0,1)), created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)");
        db.run("CREATE TRIGGER reg49_fail BEFORE INSERT ON events WHEN NEW.external_id = 'fail-49' BEGIN SELECT RAISE(ABORT, 'forced-fail'); END");
        const weekly = require(${JSON.stringify(path.join(projectDir, "weekly", "index.js"))});
        const query = (sql, params = []) => new Promise((resolve, reject) => db.get(sql, params, (e, r) => (e ? reject(e) : resolve(r))));
        (async () => {
          const ev = { title: "reg49", start_time: "2099-01-01T12:00:00", platform: "twitch", event_type: "live", status: "scheduled", external_id: "race-49", url: "https://example.com/reg49" };
          await Promise.all([weekly.upsertEvent({ ...ev }), weekly.upsertEvent({ ...ev })]);
          let rejected = false;
          try {
            await weekly.upsertEvent({ ...ev, start_time: "2099-01-02T12:00:00", external_id: "fail-49", url: "https://example.com/fail49" });
          } catch (e) {
            rejected = /forced-fail/.test(String(e && e.message));
          }
          const row = await query("SELECT COUNT(*) AS c FROM events WHERE external_id = ?", ["race-49"]);
          db.close();
          process.stdout.write(JSON.stringify({ rejected, count: row.c }));
          process.exit(0);
        })().catch((e) => { console.error(e); process.exit(1); });
      `;
      const childRes = spawnSync(process.execPath, ["-e", script], {
        cwd: projectDir,
        env: { ...process.env, DB_FILE_NAME: relDb },
        encoding: "utf8",
        timeout: 15000,
      });
      let parsed = null;
      try { parsed = JSON.parse((childRes.stdout || "").trim().split(/\r?\n/).pop()); } catch (_) {}
      ok("weekly upsert は同時呼び出しでも重複を作らず、失敗時にロールバックして次の処理を継続できる",
        childRes.status === 0 && parsed && parsed.count === 1 && parsed.rejected === true,
        `status=${childRes.status} stdout=${childRes.stdout} stderr=${childRes.stderr}`);
    } finally {
      try { fs.rmSync(weeklyTmp, { recursive: true, force: true }); } catch (_) {}
    }
  },
};
