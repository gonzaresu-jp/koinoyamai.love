"use strict";
// 回帰テスト [47]（スケジューラ・GIPT通知）
// MilestoneScheduler の予約行の後始末・再試行制御・start()/stop() の競合を実際に動かして確認する。
const fs = require("fs");
const os = require("os");
const path = require("path");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const tick = () => new Promise((r) => setImmediate(r));

module.exports = {
  id: 47,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    const milestone = fs.readFileSync(path.join(projectDir, "src", "core", "milestone.js"), "utf8");
    const server = fs.readFileSync(path.join(projectDir, "server.js"), "utf8");
    const worker = fs.readFileSync(path.join(projectDir, "main.js"), "utf8");

    console.log("\n[47] scheduler / push regression");
    ok("MilestoneScheduler が VAPID 秘密鍵を DB を開く前に検証して適用する",
      /vapidConfig\?\.vapidPrivateKey/.test(milestone) && /webpush\.setVapidDetails/.test(milestone) &&
      milestone.indexOf("vapidConfig?.vapidPrivateKey") < milestone.indexOf("new sqlite3.Database"));
    ok("マイルストーン起動は server.js に一本化されている",
      /new MilestoneScheduler\(dbPath, ctx\.vapidConfig\)/.test(server) &&
      !/MilestoneScheduler/.test(worker));
    ok("GIPT 通知が共通の署名済み送信経路を使う",
      /const sent = await sendNotifyApi\(payload\)/.test(worker) &&
      !/gipt\.init\([\s\S]*?fetch\(notifyConfig\.apiUrl/.test(worker));

    // ---- ここから挙動テスト（一時 DB・Push はスタブ） ----
    const webpush = require("web-push");
    const MilestoneScheduler = require(path.join(projectDir, "src", "core", "milestone.js"));
    const keys = webpush.generateVAPIDKeys();
    const vapid = { vapidPublicKey: keys.publicKey, vapidPrivateKey: keys.privateKey };

    let threw = false;
    try { new MilestoneScheduler(":memory:", { vapidPublicKey: keys.publicKey }); } catch (_) { threw = true; }
    ok("秘密鍵なしの VAPID 設定は拒否される", threw);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "reg47-"));
    const dbPath = path.join(tmpDir, "milestone.db");
    const schedulers = [];
    const make = async () => {
      const s = new MilestoneScheduler(dbPath, vapid);
      schedulers.push(s);
      await s._dbRun(`CREATE TABLE IF NOT EXISTS notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, body TEXT, url TEXT, icon TEXT,
        platform TEXT, status TEXT DEFAULT 'success', tweet_id TEXT, image TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP, data TEXT)`);
      await s._dbRun(`CREATE TABLE IF NOT EXISTS subscriptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, client_id TEXT NOT NULL UNIQUE,
        endpoint TEXT NOT NULL UNIQUE, subscription_json TEXT, settings_json TEXT DEFAULT '{}',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
      await s._dbRun("INSERT OR IGNORE INTO subscriptions (client_id, endpoint, subscription_json) VALUES (?, ?, ?)",
        ["reg47-client", "https://push.example/reg47", JSON.stringify({ endpoint: "https://push.example/reg47" })]);
      return s;
    };
    const rowsFor = (s, title) => s._dbAll("SELECT id, status FROM notifications WHERE platform = 'milestone' AND title = ?", [title]);
    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;

    try {
      // 出力を静かにする（失敗系のログが大量に出るため）
      console.log = () => {};
      console.warn = () => {};
      console.error = () => {};
      const results = [];
      const check = (name, cond, detail) => results.push([name, cond, detail]);

      // 1) 全件送信失敗 → 予約行は残らず、バックオフ中は再試行しない
      {
        const s = await make();
        let calls = 0;
        s.sendPushNotification = async () => { calls++; return false; };
        const m = { title: "reg47-fail", body: "b" };
        await s.sendMilestoneNotification(m);
        const rows = await rowsFor(s, m.title);
        check("Push 全失敗時に sending/failed 行を残さない", rows.length === 0, JSON.stringify(rows));
        check("Push 全失敗時に失敗回数を記録する", s.failureState.get(m.title)?.attempts === 1);
        await s.sendMilestoneNotification(m);
        check("バックオフ中は再送も INSERT もしない", calls === 1 && (await rowsFor(s, m.title)).length === 0, `calls=${calls}`);
        // バックオフ明けは再試行でき、上限に達したら止まる
        for (let i = 0; i < 10; i++) {
          s.failureState.get(m.title).nextAttemptAt = 0;
          await s.sendMilestoneNotification(m);
        }
        check("1日の試行回数に上限がある", calls === s.maxAttemptsPerDay, `calls=${calls}`);
        check("上限到達後も履歴行は増えない", (await rowsFor(s, m.title)).length === 0);
      }

      // 2) 購読者 SELECT 失敗 → 予約行を削除し、Promise は resolve する
      {
        const s = await make();
        const origAll = s.db.all.bind(s.db);
        s.db.all = (sql, params, cb) => {
          if (/FROM subscriptions/.test(sql)) return cb(new Error("simulated SELECT failure"));
          return origAll(sql, params, cb);
        };
        const m = { title: "reg47-select-fail", body: "b" };
        await s.sendMilestoneNotification(m);
        check("購読者取得失敗時に sending 行を削除する", (await rowsFor(s, m.title)).length === 0);
        s.db.all = origAll;
      }

      // 3) コールバック内で予期しない例外 → resolve し、checkInFlight も戻る
      {
        const s = await make();
        const origAll = s.db.all.bind(s.db);
        s.db.all = (sql, params, cb) => {
          if (/FROM subscriptions/.test(sql)) throw new Error("simulated sync throw");
          return origAll(sql, params, cb);
        };
        s.getDebutMilestones = () => [{ title: "reg47-throw", body: "b" }];
        s.isBirthday = () => false;
        s.isAnniversary = () => false;
        const settled = await Promise.race([
          s.checkMilestones().then(() => "resolved", () => "rejected"),
          new Promise((r) => setTimeout(() => r("timeout"), 3000)),
        ]);
        check("予期しない例外でもチェックが終了する", settled === "resolved", settled);
        check("例外後に checkInFlight が false に戻る", s.checkInFlight === false);
        check("例外後に sending 行が残らない", (await rowsFor(s, "reg47-throw")).length === 0);
        s.db.all = origAll;
      }

      // 4) 成功時は success で1行だけ残り、再送しない
      {
        const s = await make();
        let calls = 0;
        s.sendPushNotification = async () => { calls++; return true; };
        const m = { title: "reg47-ok", body: "b" };
        await s.sendMilestoneNotification(m);
        await s.sendMilestoneNotification(m);
        const rows = await rowsFor(s, m.title);
        check("成功時は success 行が1件だけ残る", rows.length === 1 && rows[0].status === "success", JSON.stringify(rows));
        check("成功後は再送しない", calls === 1, `calls=${calls}`);
        // 別インスタンス（再起動相当）も送信済みとして読み込む
        const s2 = await make();
        let calls2 = 0;
        s2.sendPushNotification = async () => { calls2++; return true; };
        await s2.loadSentMilestones();
        await s2.sendMilestoneNotification(m);
        check("再起動後も success 行を見て再送しない", calls2 === 0 && (await rowsFor(s2, m.title)).length === 1);
      }

      // 5) start()/stop() の競合
      {
        const s = await make();
        s.checkInterval = 60 * 60 * 1000;
        let gate = deferred();
        let checks = 0;
        s.checkMilestones = () => { checks++; return gate.promise; };

        // 二重 start → タイマーは1つ、初回チェックも1回
        const p1 = s.start();
        const p2 = s.start();
        check("二重 start() は同じ Promise を返す", p1 === p2);
        gate.resolve();
        await p1;
        const firstTimer = s.intervalId;
        check("二重 start() でもタイマーは1つ・初回チェックは1回", firstTimer !== null && checks === 1, `checks=${checks}`);
        s.stop();
        check("stop() で intervalId が null になる", s.intervalId === null);

        // stop 後に再 start できる
        gate = deferred();
        const p3 = s.start();
        gate.resolve();
        await p3;
        check("stop() 後に再 start() できる", s.intervalId !== null && s.intervalId !== firstTimer);
        s.stop();

        // 初回チェック中の stop() → タイマーを登録しない
        gate = deferred();
        const p4 = s.start();
        await tick();
        s.stop();
        gate.resolve();
        await p4;
        check("初回チェック中の stop() 後にタイマーが残らない", s.intervalId === null && s.started === false);

        // 初回チェック中に stop() → start() → 古い start は登録せず、新しい start が1つだけ登録
        const g1 = deferred();
        const g2 = deferred();
        const gates = [g1, g2];
        s.checkMilestones = () => gates.shift().promise;
        const p5 = s.start();
        await tick();
        s.stop();
        const p6 = s.start();
        g1.resolve();
        await p5;
        check("古い start() は stop() 後にタイマーを登録しない", s.intervalId === null);
        g2.resolve();
        await p6;
        check("stop() → start() の新しい起動だけがタイマーを登録する", s.intervalId !== null);
        s.stop();

        // 初回チェックが reject してもタイマーは登録される
        s.checkMilestones = () => Promise.reject(new Error("simulated initial failure"));
        let startRejected = false;
        await s.start().catch(() => { startRejected = true; });
        check("初回チェック失敗でも start() は reject せずタイマーを登録する", !startRejected && s.intervalId !== null);
        s.stop();
      }

      // 6) 起動時の送信済み履歴読み込みは1回だけ
      {
        const s = await make();
        let loads = 0;
        const origLoad = s.loadSentMilestones.bind(s);
        s.loadSentMilestones = () => { loads++; return origLoad(); };
        s.getDebutMilestones = () => [];
        s.isBirthday = () => false;
        s.isAnniversary = () => false;
        s.checkInterval = 60 * 60 * 1000;
        await s.start();
        s.stop();
        check("起動時の loadSentMilestones は1回だけ", loads === 1, `loads=${loads}`);
      }

      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
      for (const [name, cond, detail] of results) ok(name, cond, detail);
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
      for (const s of schedulers) {
        try { s.stop(); } catch (_) {}
        try { s.db.close(); } catch (_) {}
      }
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  },
};
