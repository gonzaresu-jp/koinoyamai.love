"use strict";
// 回帰テスト [56] TwitCasting API エラー時の間引き（401/403 バックオフ＋ログ抑制）
// 2026-12-30: 401 が 5 秒ごとに連打され worker ログが数千件に膨らんだ事故の再発防止。
// ネットワーク・ブラウザ無し。axios.get / checkPrivateLive / 時刻 / 監視タイマーを差し替えて検証する。
const path = require("path");

const T0 = 1_700_000_000_000;
const WATCH_INTERVAL_MS = 987_654; // 監視ループのタイマーを他の setTimeout と見分けるための値

// 状態（モジュール内 Map）を持ち越さないよう twitcasting.js を読み直し、外部依存を差し替えて fn を実行する。
// 実通知・スケジュール登録が起きないよう環境変数も固定する。console は記録だけして出力しない。
async function withScraper(projectDir, { credentials = true } = {}, fn) {
  const file = require.resolve(path.join(projectDir, "src", "scrapers", "twitcasting.js"));
  const axios = require("axios");
  const env = {
    DISABLE_NOTIFICATIONS: "1",
    INTERNAL_API_TOKEN: "",
    TC_PRIVATE_CHECK_MS: "60000",
    TWITCASTING_CLIENT_ID: credentials ? "dummy-id" : "",
    TWITCASTING_CLIENT_SECRET: credentials ? "dummy-secret" : "",
  };
  const saved = {
    env: Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]])),
    cache: require.cache[file],
    get: axios.get,
    now: Date.now,
    setTimeout: global.setTimeout,
    log: console.log, warn: console.warn, error: console.error,
  };
  const h = { now: T0, logs: [], apiCalls: 0, privateCalls: 0, timers: [], rejections: [], api: null, priv: async () => false };
  const onRejection = (e) => h.rejections.push(e);
  h.count = (re) => h.logs.filter((l) => re.test(l)).length;
  h.last = (re) => h.logs.filter((l) => re.test(l)).pop() || "";
  h.flush = async () => { for (let i = 0; i < 5; i++) await new Promise((res) => setImmediate(res)); };
  // 予約済みの次回ループを1回だけ進める。予約が無ければ（ループ停止）false
  h.tick = async (advanceMs = 0) => {
    const next = h.timers.shift();
    if (!next) return false;
    h.now += advanceMs;
    await next();
    await h.flush();
    return true;
  };
  try {
    Object.assign(process.env, env);
    process.on("unhandledRejection", onRejection);
    for (const k of ["log", "warn", "error"]) console[k] = (...a) => h.logs.push(a.map(String).join(" "));
    Date.now = () => h.now;
    global.setTimeout = (cb, ms, ...rest) => {
      if (ms !== WATCH_INTERVAL_MS) return saved.setTimeout(cb, ms, ...rest);
      h.timers.push(cb);
      return { unref() {} };
    };
    axios.get = async () => { h.apiCalls++; return h.api(); };
    delete require.cache[file];
    h.tc = require(file);
    h.tc.checkPrivateLive = async () => { h.privateCalls++; return h.priv(); };
    await fn(h);
  } finally {
    process.removeListener("unhandledRejection", onRejection);
    axios.get = saved.get;
    Date.now = saved.now;
    global.setTimeout = saved.setTimeout;
    console.log = saved.log; console.warn = saved.warn; console.error = saved.error;
    for (const [k, v] of Object.entries(saved.env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    if (saved.cache) require.cache[file] = saved.cache; else delete require.cache[file];
  }
  return h;
}

const httpStatus = (status) => () => ({ status, data: { error: {} } });
const live = (id) => () => ({ status: 200, data: { movies: [{ id, status: "live", is_live: true, title: "t" }] } });
const noLive = () => ({ status: 200, data: { movies: [] } });
const connError = () => { throw Object.assign(new Error("connect ECONNREFUSED 192.0.2.1:443"), { code: "ECONNREFUSED" }); };

module.exports = {
  id: 56,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[56] TwitCasting API 401/403 バックオフ＋ログ抑制");
    const tc = require(path.join(projectDir, "src", "scrapers", "twitcasting.js"));
    const { noteApiResult, apiBackoffDelayMs, API_BACKOFF_MAX_MS, API_ERROR_LOG_INTERVAL_MS } = tc._test;

    // --- 401 継続: 指数バックオフで最大10分、ログは初回のみ ---
    {
      const state = new Map();
      const t0 = 1_700_000_000_000;
      const r1 = noteApiResult("c:koinoya_mai", 401, t0, state);
      ok("401 初回はログを出す", r1.shouldLog === true && r1.failures === 1);
      ok("401 初回の待機は通常間隔より長い", r1.delayMs > 5000, `delay=${r1.delayMs}`);
      ok("次回 API 呼び出し時刻が待機分だけ先になる", r1.nextApiAt === t0 + r1.delayMs);
      let prev = r1.delayMs;
      let monotonic = true;
      let logs = 0;
      let last = r1;
      for (let i = 0; i < 20; i++) {
        last = noteApiResult("c:koinoya_mai", 401, t0 + (i + 1) * 1000, state);
        if (last.delayMs < prev) monotonic = false;
        prev = last.delayMs;
        if (last.shouldLog) logs++;
      }
      ok("401 継続で待機が単調に伸びる", monotonic);
      ok("401 継続の待機上限は10分", last.delayMs === API_BACKOFF_MAX_MS, `delay=${last.delayMs}`);
      ok("401 継続中（1時間以内）は追加ログを出さない", logs === 0, `logs=${logs}`);
      ok("抑制したログ件数を数えている", last.suppressed > 0, `suppressed=${last.suppressed}`);

      // 1時間経過でサマリログを1回出す
      const rHour = noteApiResult("c:koinoya_mai", 401, t0 + API_ERROR_LOG_INTERVAL_MS + 1000, state);
      ok("1時間経過でサマリログを出す", rHour.shouldLog === true);
      const rNext = noteApiResult("c:koinoya_mai", 401, t0 + API_ERROR_LOG_INTERVAL_MS + 2000, state);
      ok("サマリ直後は再び抑制する", rNext.shouldLog === false);

      // 成功で復帰し、状態が消える
      const rOk = noteApiResult("c:koinoya_mai", 200, t0 + API_ERROR_LOG_INTERVAL_MS + 3000, state);
      ok("成功で recovered になり通常間隔へ戻る", rOk.recovered === true && rOk.failures === 0 && rOk.delayMs === 5000);
      ok("成功後はエラー状態が残らない", state.size === 0);
      const rOk2 = noteApiResult("c:koinoya_mai", 200, t0 + API_ERROR_LOG_INTERVAL_MS + 4000, state);
      ok("正常継続では recovered ログを出さない", rOk2.recovered === false && rOk2.shouldLog === false);
    }

    // --- ステータス変化時はログを出す ---
    {
      const state = new Map();
      const t0 = 1_700_000_100_000;
      noteApiResult("s", 401, t0, state);
      const r = noteApiResult("s", 403, t0 + 1000, state);
      ok("401→403 の変化時はログを出す", r.shouldLog === true && r.failures === 2);
    }

    // --- 429 / 5xx / 接続エラーも高速リトライにならない ---
    {
      ok("429 初回でも最低60秒待つ", apiBackoffDelayMs(429, 1) >= 60 * 1000, `delay=${apiBackoffDelayMs(429, 1)}`);
      ok("429 継続の上限は10分", apiBackoffDelayMs(429, 30) === API_BACKOFF_MAX_MS);
      ok("503 継続の上限は5分", apiBackoffDelayMs(503, 30) === 5 * 60 * 1000);
      ok("接続エラー(status=0)も伸びる", apiBackoffDelayMs(0, 3) > 5000 && apiBackoffDelayMs(0, 30) === 5 * 60 * 1000);
      ok("403 は 401 と同じ扱い", apiBackoffDelayMs(403, 4) === apiBackoffDelayMs(401, 4));
    }

    // --- screenId ごとに独立 ---
    {
      const state = new Map();
      const t0 = 1_700_000_200_000;
      noteApiResult("a", 401, t0, state);
      const rb = noteApiResult("b", 401, t0 + 1000, state);
      ok("別 screenId は初回としてログを出す", rb.shouldLog === true && rb.failures === 1);
    }

    // --- 1時間サマリの境界（ちょうど1時間 / 1ms 手前）と抑制件数 ---
    {
      const state = new Map();
      noteApiResult("s", 401, T0, state);
      noteApiResult("s", 401, T0 + 1000, state);
      const before = noteApiResult("s", 401, T0 + API_ERROR_LOG_INTERVAL_MS - 1, state);
      ok("1時間の1ms手前ではログを出さない", before.shouldLog === false && before.suppressed === 2 && before.suppressedForLog === 0);
      const exact = noteApiResult("s", 401, T0 + API_ERROR_LOG_INTERVAL_MS, state);
      ok("ちょうど1時間でログを出し、抑制件数を返す", exact.shouldLog === true && exact.suppressedForLog === 2, `suppressedForLog=${exact.suppressedForLog}`);
      ok("ログを出したら内部の抑制件数は0に戻る", exact.suppressed === 0);
      const next = noteApiResult("s", 401, T0 + API_ERROR_LOG_INTERVAL_MS + 1000, state);
      ok("サマリ後は1から数え直す", next.suppressed === 1 && next.suppressedForLog === 0);
    }

    // --- ステータスを跨いだ遷移 401→429→503→0 ---
    {
      const state = new Map();
      const seq = [401, 429, 503, 0].map((st, i) => noteApiResult("s", st, T0 + i * 1000, state));
      ok("401→429→503→0 は変化のたびログを出す", seq.every((r) => r.shouldLog));
      ok("ステータスを跨いでも連続失敗回数を引き継ぐ", seq.map((r) => r.failures).join() === "1,2,3,4");
      ok("待機は各ステータスの規則に従う", seq.map((r) => r.delayMs).join() === "10000,60000,40000,80000", seq.map((r) => r.delayMs).join());
      noteApiResult("s", 0, T0 + 5000, state);
      const changed = noteApiResult("s", 401, T0 + 6000, state);
      ok("ステータス変化時も直前までの抑制件数を返す", changed.suppressedForLog === 1 && changed.suppressed === 0);
    }

    // --- checkLiveStatus 結合: 公開ライブ中の一時エラーで重複通知しない ---
    for (const [label, failure] of [["503", httpStatus(503)], ["接続エラー", connError]]) {
      const r = {};
      const h = await withScraper(projectDir, {}, async (h) => {
        h.api = live("m1");
        await h.tc.checkLiveStatus("s");
        h.api = failure;
        h.now += 5000;
        await h.tc.checkLiveStatus("s"); // エラー
        h.now += 5000;
        await h.tc.checkLiveStatus("s"); // バックオフ中
        r.backoffCalls = h.apiCalls;
        r.offline = h.count(/Offline/);
        h.api = live("m1");
        h.now += 5000;
        r.id = await h.tc.checkLiveStatus("s");
        r.sameId = h.count(/notify suppressed/);
        h.api = live("m2");
        await h.tc.checkLiveStatus("s");
        r.newId = h.count(/notify suppressed/);
        h.api = noLive;
        await h.tc.checkLiveStatus("s");
        h.api = live("m2");
        await h.tc.checkLiveStatus("s");
      });
      ok(`${label}: バックオフ中は API を呼ばない`, r.backoffCalls === 2, `calls=${r.backoffCalls}`);
      ok(`${label}: エラー中は公開ライブを Offline 扱いにしない`, r.offline === 0);
      ok(`${label}: 復旧後に同じ movie.id で重複通知しない`, r.id === "m1" && r.sameId === 1, `notify=${r.sameId}`);
      ok(`${label}: 復旧後の別 movie.id は通知する`, r.newId === 2, `notify=${r.newId}`);
      ok(`${label}: API 正常時の配信なしでは従来どおり状態を消す`, h.count(/notify suppressed/) === 3 && h.count(/Offline.*previous=m2/) === 1);
    }

    // --- checkLiveStatus 結合: API エラー中でも private の開始・終了は追跡する ---
    {
      const r = {};
      const h = await withScraper(projectDir, {}, async (h) => {
        h.api = httpStatus(401);
        h.priv = async () => true;
        r.start = await h.tc.checkLiveStatus("s");
        h.priv = async () => false;
        h.now += 60_000;
        r.end = await h.tc.checkLiveStatus("s");
        r.offline = h.count(/Offline.*previous=private/);
        h.priv = async () => true;
        h.now += 60_000;
        await h.tc.checkLiveStatus("s");
      });
      ok("API エラー中も private を検知する", r.start === "private");
      ok("API エラー中の private 終了は Offline として記録する", r.end === null && r.offline === 1);
      ok("private 終了後の再開は改めて通知する", h.count(/notify suppressed/) === 2);
    }

    // --- 抑制件数がログ本文に出る（HTTP エラー・接続エラー・復旧） ---
    for (const [label, failure] of [["401", httpStatus(401)], ["接続エラー", connError]]) {
      const h = await withScraper(projectDir, {}, async (h) => {
        h.api = failure;
        await h.tc.checkLiveStatus("s");
        for (let i = 0; i < 2; i++) { h.now += API_BACKOFF_MAX_MS; await h.tc.checkLiveStatus("s"); }
        h.now = T0 + API_ERROR_LOG_INTERVAL_MS;
        await h.tc.checkLiveStatus("s");
        h.now += API_BACKOFF_MAX_MS;
        await h.tc.checkLiveStatus("s");
        h.api = noLive;
        h.now += API_BACKOFF_MAX_MS;
        await h.tc.checkLiveStatus("s");
      });
      ok(`${label}: エラーログは初回と1時間サマリの2件だけ`, h.count(/returned status/) === 2, `logs=${h.count(/returned status/)}`);
      ok(`${label}: サマリに抑制件数を出す`, /suppressed 2 logs/.test(h.last(/returned status/)), h.last(/returned status/));
      ok(`${label}: 復旧ログに残りの抑制件数を出す`, /suppressed 1 logs/.test(h.last(/API recovered/)), h.last(/API recovered/));
    }

    // --- startWatcher 結合: コールバックが失敗してもループが続く ---
    for (const [label, fail] of [["同期 throw", () => { throw new Error("cb-fail"); }], ["async reject", async () => { throw new Error("cb-fail"); }]]) {
      let errors = 0, recoveries = 0, alive = true;
      const h = await withScraper(projectDir, {}, async (h) => {
        h.api = httpStatus(401);
        h.tc.startWatcher("s", WATCH_INTERVAL_MS, () => { errors++; return fail(); }, () => { recoveries++; return fail(); });
        await h.flush();
        alive = (await h.tick(1000)) && alive; // バックオフ中
        h.api = noLive;
        alive = (await h.tick(API_BACKOFF_MAX_MS)) && alive; // 復旧
        alive = alive && h.timers.length === 1;
      });
      ok(`onError/onRecovery の${label}でも監視ループが続く`, alive);
      ok(`onError の${label}で二重発火しない`, errors === 1, `errors=${errors}`);
      ok(`onRecovery の${label}は1回だけ呼ばれ、onError を誘発しない`, recoveries === 1, `recoveries=${recoveries}`);
      ok(`コールバックの${label}で未処理 rejection を出さずログに残す`, h.rejections.length === 0 && h.count(/callback error:.*cb-fail/) === 2);
    }

    // --- startWatcher 結合: status=0 は原因付きで通知し、初回から private チェックへ進む ---
    for (const [label, credentials, reason] of [["接続エラー", true, /status 0: ECONNREFUSED \(/], ["認証情報未設定", false, /status 0: .*未設定/]]) {
      const msgs = [];
      const h = await withScraper(projectDir, { credentials }, async (h) => {
        h.api = connError;
        h.priv = async () => true;
        h.tc.startWatcher("s", WATCH_INTERVAL_MS, (m) => msgs.push(m));
        await h.flush();
      });
      ok(`${label}: onError に短い原因が付く`, msgs.length === 1 && reason.test(msgs[0]), msgs.join(" / "));
      ok(`${label}: 初回から private チェックを行い検知する`, h.privateCalls === 1 && h.count(/notify suppressed/) === 1);
    }

    // --- startWatcher 結合: API と private チェックが同じ回に失敗しても両方の原因を1件で通知する ---
    {
      const msgs = [];
      const h = await withScraper(projectDir, {}, async (h) => {
        h.api = connError;
        h.priv = async () => { throw new Error("browser-fail"); };
        h.tc.startWatcher("s", WATCH_INTERVAL_MS, (m) => msgs.push(m));
        await h.flush();
      });
      ok("API と private の同時失敗は1件にまとめて通知し、ループも続く",
        msgs.length === 1 && /ECONNREFUSED/.test(msgs[0]) && /browser-fail/.test(msgs[0]) && h.timers.length === 1, msgs.join(" / "));
    }
  },
};
