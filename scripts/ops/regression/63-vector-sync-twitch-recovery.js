"use strict";
// 回帰テスト [63] vector-sync / minutes-sync / weekly/twitch の障害耐性・自動回復（issue #375）
// - vectordb / embeddings: 接続失敗時にホスト・ポート・エラーコードを可視化し秘密を出さない
// - vector-sync: 失敗時のみ指数バックオフ（上限60分）・ログ抑制（初回/原因変化/1時間ごと）・成功で即リセット
// - vector-sync: minutes 同期エラーを握り潰さずバックオフ対象にし、復旧後に未同期要約が自動で追いつく
// - minutes-sync: embedMinutes(..., { incremental: true }) が増分のみ upsert して vector_sync_state を更新する
// - weekly/twitch: 401 時に TWITCH_CLIENT_SECRET で OAuth2 client_credentials トークンを自動再取得＆リトライ、
//   キャッシュ再利用、連続失敗時は指数バックオフ＋ログ抑制・成功で即復帰、秘密値を URL/ログに出さない

const fs = require("fs");
const os = require("os");
const path = require("path");

function makeJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return body; },
    async text() { return typeof body === "string" ? body : JSON.stringify(body); },
  };
}

module.exports = {
  id: 63,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[63] vector-sync / minutes-sync / weekly/twitch の障害耐性・自動回復");

    const vectordb = require(path.join(projectDir, "services", "vectordb.js"));
    const embeddings = require(path.join(projectDir, "services", "embeddings.js"));
    const vectorSync = require(path.join(projectDir, "services", "vector-sync.js"));
    const minutesSync = require(path.join(projectDir, "services", "minutes-sync.js"));
    const weeklyTwitch = require(path.join(projectDir, "weekly", "twitch.js"));
    const sqlite3 = require(path.join(projectDir, "services", "sqlite-compat.js")).verbose();

    // ---- 1. vectordb / embeddings のエラー詳細化（秘密非露出） ----
    {
      const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:6333"), {
        code: "ECONNREFUSED",
        address: "127.0.0.1",
        port: 6333,
      });
      const fetchErr = Object.assign(new TypeError("fetch failed"), { cause });
      const vMsg = vectordb._test.formatFetchError(fetchErr, "POST", "http://127.0.0.1:6333/collections/mai?secret=TOPSECRET", 15000);
      ok(
        "vectordb.formatFetchError は接続先と ECONNREFUSED を含みクエリ文字列を含めない",
        vMsg.includes("http://127.0.0.1:6333/collections/mai") && vMsg.includes("ECONNREFUSED") && !vMsg.includes("TOPSECRET"),
        vMsg
      );

      const abortErr = Object.assign(new Error("aborted"), { name: "AbortError" });
      const eMsg = embeddings._test.formatFetchError(abortErr, "http://127.0.0.1:8082/v1/embeddings?api_key=SECRET123", 30000);
      ok(
        "embeddings.formatFetchError はタイムアウトと接続先を含みクエリ文字列を含めない",
        eMsg.includes("http://127.0.0.1:8082/v1/embeddings") && eMsg.includes("timeout (30000ms)") && !eMsg.includes("SECRET123"),
        eMsg
      );
    }

    // ---- 2. vector-sync の指数バックオフ・ログ抑制・復旧・minutes 追いつき ----
    {
      const base = 5 * 60 * 1000;
      const max = 60 * 60 * 1000;
      const { backoffDelayMs, resetStateForTest } = vectorSync._test;
      ok(
        "vector-sync バックオフ: 0→5m, 1→10m, 2→20m, 3→40m, 4→60m上限",
        backoffDelayMs(0, base, max) === 5 * 60 * 1000 &&
          backoffDelayMs(1, base, max) === 10 * 60 * 1000 &&
          backoffDelayMs(2, base, max) === 20 * 60 * 1000 &&
          backoffDelayMs(3, base, max) === 40 * 60 * 1000 &&
          backoffDelayMs(4, base, max) === 60 * 60 * 1000 &&
          backoffDelayMs(10, base, max) === 60 * 60 * 1000
      );

      resetStateForTest();
      let nowMs = 1_700_000_000_000;
      const logs = [];
      const errs = [];
      let failMode = "conn";
      const fakeVdb = {
        isEnabled: () => true,
        async ensureCollection() {
          if (failMode === "conn") {
            const e = new Error("vectordb POST http://127.0.0.1:6333/collections/mai failed: ECONNREFUSED 127.0.0.1:6333");
            e.code = "ECONNREFUSED";
            throw e;
          }
          if (failMode === "http503") {
            const e = new Error("vectordb POST http://127.0.0.1:6333/collections/mai -> 503");
            e.status = 503;
            throw e;
          }
        },
        async upsert() {},
      };
      const fakeEmb = {
        isEnabled: () => true,
        getDim: () => 4,
        async embed(texts) { return texts.map(() => [0.1, 0.2, 0.3, 0.4]); },
      };

      const callOpts = (extra = {}) => ({
        vectordb: fakeVdb,
        embeddings: fakeEmb,
        skipDefaultSources: true,
        db: null,
        now: () => nowMs,
        log: (m) => logs.push(m),
        logError: (m) => errs.push(m),
        baseIntervalMs: base,
        maxBackoffMs: max,
        logIntervalMs: 60 * 60 * 1000,
        ...extra,
      });

      const r1 = await vectorSync.syncVectors(callOpts());
      nowMs += 10 * 60 * 1000;
      const r2 = await vectorSync.syncVectors(callOpts());
      nowMs += 20 * 60 * 1000;
      const r3 = await vectorSync.syncVectors(callOpts());
      ok(
        "vector-sync: 初回失敗はログ出力し、同一エラー継続中は1時間未満で抑制＆指数バックオフが進む",
        !r1.ok && r1.logged === true && r1.delayMs === 10 * 60 * 1000 &&
          !r2.ok && r2.logged === false && r2.delayMs === 20 * 60 * 1000 &&
          !r3.ok && r3.logged === false && r3.delayMs === 40 * 60 * 1000 &&
          errs.length === 1 && errs[0].includes("ECONNREFUSED"),
        JSON.stringify({ r1, r2, r3, errs })
      );

      // 原因変化時は抑制件数付きで即ログ出力
      failMode = "http503";
      nowMs += 5 * 60 * 1000;
      const r4 = await vectorSync.syncVectors(callOpts());
      ok(
        "vector-sync: エラー原因が変化したら抑制件数(2件)付きで即ログ出力し上限60分に達する",
        !r4.ok && r4.logged === true && r4.delayMs === 60 * 60 * 1000 &&
          errs.length === 2 && errs[1].includes("suppressed 2 logs") && errs[1].includes("503"),
        JSON.stringify({ r4, lastErr: errs[errs.length - 1] })
      );

      // 1時間経過後は同一エラーでもサマリ出力
      nowMs += 30 * 60 * 1000;
      await vectorSync.syncVectors(callOpts()); // suppressed = 1
      nowMs += 31 * 60 * 1000; // 前回ログから 61 分
      const r6 = await vectorSync.syncVectors(callOpts());
      ok(
        "vector-sync: 1時間経過後に抑制件数(1件)付きでサマリ出力する",
        !r6.ok && r6.logged === true && errs.length === 3 && errs[2].includes("suppressed 1 logs"),
        JSON.stringify({ r6, lastErr: errs[errs.length - 1] })
      );

      // NB4: minutes だけの失敗ではコア系統は通常5分間隔を維持しつつ、minutes 側だけ独立バックオフ＆ログ抑制になる
      failMode = "ok";
      nowMs += 5 * 60 * 1000;
      let minutesFailCalls = 0;
      const minErrOpts = () => callOpts({
        db: {},
        minutesSync: {
          async syncMinutesIncremental() {
            minutesFailCalls++;
            const e = new Error("vectordb PUT http://127.0.0.1:6333/points -> 500");
            e.status = 500;
            throw e;
          },
        },
      });
      const rMinErr1 = await vectorSync.syncVectors(minErrOpts());
      // 5分後に再実行しても、コアは通常5分間隔(delayMs===base)で走り、minutes 側は10分バックオフ中なのでスキップされる
      nowMs += 5 * 60 * 1000;
      const rMinErr2 = await vectorSync.syncVectors(minErrOpts());
      // さらに5分後（計10分経過）で minutes 側が再試行→2回目失敗（1時間未満なのでログ抑制、次は20分バックオフ）
      nowMs += 5 * 60 * 1000;
      const rMinErr3 = await vectorSync.syncVectors(minErrOpts());
      ok(
        "vector-sync: minutes 単独失敗時はコア通常間隔(5分)を維持し minutes 側のみ独立バックオフ＆ログ抑制する（NB4）",
        rMinErr1.ok && rMinErr1.delayMs === base && rMinErr1.recovered === true &&
          rMinErr1.minutes && !rMinErr1.minutes.ok && rMinErr1.minutes.logged === true && rMinErr1.minutes.delayMs === 10 * 60 * 1000 &&
          rMinErr2.ok && rMinErr2.delayMs === base && rMinErr2.minutes && rMinErr2.minutes.skipped === true &&
          rMinErr3.ok && rMinErr3.minutes && !rMinErr3.minutes.ok && rMinErr3.minutes.logged === false && rMinErr3.minutes.delayMs === 20 * 60 * 1000 &&
          minutesFailCalls === 2 && errs.length === 4 && errs[3].includes("[vector-sync] minutes error:") && errs[3].includes("500"),
        JSON.stringify({ rMinErr1, rMinErr2, rMinErr3, minutesFailCalls, lastErr: errs[errs.length - 1] })
      );

      // 一時 SQLite DB を使って復旧後に未同期の video_minutes（25件）が自動で追いつくことを検証
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vsync-rt-"));
      const dbPath = path.join(tmpDir, "test.db");
      const db = new sqlite3.Database(dbPath);
      const dbRun = (sql, params = []) => new Promise((res, rej) => db.run(sql, params, function (e) { e ? rej(e) : res(this); }));
      const dbGet = (sql, params = []) => new Promise((res, rej) => db.get(sql, params, (e, r) => (e ? rej(e) : res(r || null))));
      try {
        await dbRun(`CREATE TABLE vector_sync_state (source TEXT PRIMARY KEY, last_id INTEGER NOT NULL DEFAULT 0, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
        await dbRun(`CREATE TABLE video_minutes (id INTEGER PRIMARY KEY AUTOINCREMENT, video_id TEXT, start_ms INTEGER, end_ms INTEGER, topic TEXT, summary TEXT, facts TEXT, title TEXT, stream_date_jst TEXT, url TEXT, section TEXT)`);
        for (let i = 1; i <= 30; i++) {
          await dbRun(
            `INSERT INTO video_minutes (video_id, start_ms, end_ms, topic, summary, facts, title, stream_date_jst, url, section) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [`vid${Math.ceil(i / 5)}`, i * 1000, (i + 1) * 1000, `topic${i}`, `summary${i}`, "[]", "title", "2026-12-20", "https://example.com", "sec"]
          );
        }
        // id=5 まで同期済み → 25件が未同期
        await dbRun(`INSERT INTO vector_sync_state (source, last_id) VALUES ('minutes', 5)`);

        const upsertedIds = [];
        const vdbRecord = {
          isEnabled: () => true,
          async ensureCollection() {},
          async upsert(points) { for (const p of points) upsertedIds.push(p.payload.ref_id); },
        };

        nowMs += 20 * 60 * 1000; // minutes 20分バックオフ経過後に復旧
        const rRec = await vectorSync.syncVectors(callOpts({
          db,
          batch: 10,
          vectordb: vdbRecord,
          minutesSync: {
            syncMinutesIncremental: (d, lim) => minutesSync.syncMinutesIncremental(d, lim, { vectordb: vdbRecord, embeddings: fakeEmb }),
          },
        }));
        const stateRow = await dbGet(`SELECT last_id FROM vector_sync_state WHERE source='minutes'`);
        ok(
          "vector-sync: minutes 復旧時に回復ログを出し未同期要約25件を自動同期する",
          rRec.ok && rRec.delayMs === base && rRec.total === 25 &&
            rRec.minutes && rRec.minutes.ok && rRec.minutes.recovered === true &&
            upsertedIds.length === 25 && upsertedIds[0] === 6 && upsertedIds[24] === 30 &&
            stateRow && Number(stateRow.last_id) === 30 &&
            logs.some((l) => l.includes("[vector-sync] recovered after 6 failures")) &&
            logs.some((l) => l.includes("[vector-sync] minutes recovered after 2 failures")),
          JSON.stringify({ rRec, count: upsertedIds.length, stateRow, logs })
        );

        // ---- 3. minutes-sync の embedMinutes({ incremental: true }) ----
        await dbRun(
          `INSERT INTO video_minutes (video_id, start_ms, end_ms, topic, summary, facts, title, stream_date_jst, url, section) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ["vid_new", 1000, 2000, "new_topic", "new_sum", "[]", "new_title", "2027-01-01", "https://example.com", "sec"]
        );
        const incIds = [];
        const vdbInc = {
          isEnabled: () => true,
          async ensureCollection() {},
          async upsert(points) { for (const p of points) incIds.push(p.payload.ref_id); },
        };
        const n1 = await minutesSync.embedMinutes(db, 10, { incremental: true, vectordb: vdbInc, embeddings: fakeEmb });
        const n2 = await minutesSync.embedMinutes(db, 10, { incremental: true, vectordb: vdbInc, embeddings: fakeEmb });
        const stateAfterInc = await dbGet(`SELECT last_id FROM vector_sync_state WHERE source='minutes'`);
        ok(
          "minutes-sync: embedMinutes(incremental:true) は新規1件だけ upsert し2回目は0件になる（肥大化防止）",
          n1 === 1 && n2 === 0 && incIds.length === 1 && incIds[0] === 31 && stateAfterInc && Number(stateAfterInc.last_id) === 31,
          JSON.stringify({ n1, n2, incIds, stateAfterInc })
        );
      } finally {
        await new Promise((r) => db.close(() => r()));
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
        resetStateForTest();
      }
    }

    // ---- 4. weekly/twitch の 401 自動リフレッシュ・キャッシュ・バックオフ・ログ抑制 ----
    {
      const { resetStateForTest, getStateForTest } = weeklyTwitch._test;
      resetStateForTest();

      const SECRET = "super-secret-twitch-value-12345";
      const EXPIRED_TOKEN = "expired-static-token-99999";
      const FRESH_TOKEN = "fresh-oauth-token-77777";
      let nowMs = 1_700_000_000_000;
      const calls = [];
      const logs = [];
      const errs = [];

      const fetchRefreshOk = async (url, init = {}) => {
        calls.push({ url: String(url), method: init.method || "GET", headers: init.headers || {}, body: init.body || "" });
        if (String(url).startsWith("https://id.twitch.tv/oauth2/token")) {
          return makeJsonResponse(200, { access_token: FRESH_TOKEN, expires_in: 3600, token_type: "bearer" });
        }
        const auth = init.headers && init.headers.Authorization;
        if (auth === `Bearer ${EXPIRED_TOKEN}`) {
          return makeJsonResponse(401, { error: "Unauthorized", status: 401, message: "Invalid OAuth token" });
        }
        if (auth === `Bearer ${FRESH_TOKEN}`) {
          return makeJsonResponse(200, {
            data: [{
              id: "stream_42",
              title: "テスト配信",
              started_at: "2027-01-01T12:00:00Z",
              thumbnail_url: "https://example.com/{width}x{height}.jpg",
            }],
          });
        }
        return makeJsonResponse(401, { error: "Unauthorized" });
      };

      const envWithSecret = {
        TWITCH_CLIENT_ID: "cid_test_123",
        TWITCH_CLIENT_SECRET: SECRET,
        TWITCH_APP_ACCESS_TOKEN: EXPIRED_TOKEN,
      };

      const ev1 = await weeklyTwitch.fetchLatest({
        env: envWithSecret,
        fetchImpl: fetchRefreshOk,
        now: () => nowMs,
        log: (m) => logs.push(m),
        logError: (m) => errs.push(m),
      });
      const oauthCall = calls.find((c) => c.url.startsWith("https://id.twitch.tv/oauth2/token"));
      ok(
        "weekly/twitch: 失効トークンの 401 を自動検知し OAuth2 再取得→リトライで成功・エラーログ0件",
        ev1.length === 1 && ev1[0].external_id === "stream_42" && ev1[0].thumbnail_url === "https://example.com/320x180.jpg" &&
          errs.length === 0 && calls.length === 3 &&
          oauthCall && oauthCall.method === "POST" && !oauthCall.url.includes(SECRET) && oauthCall.body.includes("grant_type=client_credentials"),
        JSON.stringify({ ev1, errs, calls: calls.map((c) => ({ url: c.url, method: c.method })) })
      );

      // 2回目はキャッシュ済みトークンを使い、OAuth 再取得や失効トークン送信を行わない
      nowMs += 5 * 60 * 1000;
      const ev2 = await weeklyTwitch.fetchLatest({
        env: envWithSecret,
        fetchImpl: fetchRefreshOk,
        now: () => nowMs,
        log: (m) => logs.push(m),
        logError: (m) => errs.push(m),
      });
      ok(
        "weekly/twitch: 2回目以降はキャッシュ済みトークンを再利用し 1 リクエストで成功する",
        ev2.length === 1 && calls.length === 4 && calls[3].headers.Authorization === `Bearer ${FRESH_TOKEN}`,
        JSON.stringify({ totalCalls: calls.length, state: getStateForTest() })
      );

      // 連続失敗時のバックオフ・ログ抑制・復旧リセット・秘密非露出
      resetStateForTest();
      const failLogs = [];
      const failErrs = [];
      let failFetchCount = 0;
      let shouldFail = true;
      const fetchFailing = async (url) => {
        failFetchCount++;
        if (String(url).startsWith("https://id.twitch.tv/oauth2/token")) {
          if (shouldFail) return makeJsonResponse(403, { message: "invalid client" });
          return makeJsonResponse(200, { access_token: FRESH_TOKEN, expires_in: 3600 });
        }
        return makeJsonResponse(200, { data: [] });
      };
      const baseOpts = () => ({
        env: { TWITCH_CLIENT_ID: "cid_test", TWITCH_CLIENT_SECRET: SECRET },
        fetchImpl: fetchFailing,
        now: () => nowMs,
        log: (m) => failLogs.push(m),
        logError: (m) => failErrs.push(m),
      });

      await weeklyTwitch.fetchLatest(baseOpts()); // failure 1 -> nextRetryAt = +10m, log 1
      nowMs += 5 * 60 * 1000;
      await weeklyTwitch.fetchLatest(baseOpts()); // バックオフ中なのでスキップ (failFetchCount 増えない)
      ok(
        "weekly/twitch: バックオフ期間中は API を叩かずログも出さない",
        failFetchCount === 1 && failErrs.length === 1 && failErrs[0].includes("403") && !failErrs[0].includes(SECRET),
        JSON.stringify({ failFetchCount, failErrs })
      );

      // 10分経過で再試行 → failure 2 (nextRetryAt = +20m)、1時間未満なのでログ抑制
      nowMs += 5 * 60 * 1000;
      await weeklyTwitch.fetchLatest(baseOpts());
      // 20分経過で再試行 → failure 3 (nextRetryAt = +40m)、まだ1時間未満なのでログ抑制
      nowMs += 20 * 60 * 1000;
      await weeklyTwitch.fetchLatest(baseOpts());
      ok(
        "weekly/twitch: 同一エラー継続中は1時間未満でログ抑制される",
        failFetchCount === 3 && failErrs.length === 1,
        JSON.stringify({ failFetchCount, failErrs })
      );

      // さらに40分経過（前回ログから70分）→ failure 4 で抑制件数(2件)付きサマリ出力
      nowMs += 40 * 60 * 1000;
      await weeklyTwitch.fetchLatest(baseOpts());
      ok(
        "weekly/twitch: 1時間経過後に抑制件数(2件)付きでサマリを1件だけ出力する",
        failFetchCount === 4 && failErrs.length === 2 && failErrs[1].includes("suppressed 2 logs"),
        JSON.stringify({ failFetchCount, failErrs })
      );

      // 60分後に復旧 → 回復ログ＋即通常間隔復帰
      shouldFail = false;
      nowMs += 60 * 60 * 1000;
      await weeklyTwitch.fetchLatest(baseOpts());
      const stAfterRec = getStateForTest();
      nowMs += 5 * 60 * 1000; // 5分後に即通常実行できる
      const beforeNormal = failFetchCount;
      await weeklyTwitch.fetchLatest(baseOpts());
      ok(
        "weekly/twitch: 復旧時に状態リセット＆回復ログ出力し、次の5分間隔で即通常実行に復帰する",
        stAfterRec.errorState === null &&
          failLogs.some((l) => l.includes("[Schedule Update] Twitch recovered after 4 failures")) &&
          failFetchCount === beforeNormal + 1,
        JSON.stringify({ stAfterRec, failLogs, beforeNormal, failFetchCount })
      );

      resetStateForTest();
    }
  },
};
