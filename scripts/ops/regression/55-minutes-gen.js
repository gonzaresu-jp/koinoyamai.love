"use strict";
// 回帰テスト [55] 要約生成（scripts/ops/minutes-gen.js）の停止経路・状態遷移（PR #352 フォローアップ）
// ネットワーク無し・fetch / minutes-sync スタブ＋実 sqlite-compat・実 ai-client で検証する。
// - B1: 日次枠枯渇による途中終了時に疎配列バグで TypeError にならず、embedMinutes を実行して正常終了すること
// - B2: CF 設定エラー(cfDisabled=true)後に Groq が日次枠枯渇した際、既定では即停止し、
//       MINUTES_WAIT_NEXT_DAY=1 では翌日待機後に CF へ戻らず Groq のまま完走すること（GROQ_API_KEY 無しはエラー）
// - N1: 主経路(cloudflare)が requests per day 等を返しても Groq 枯渇扱いにならず Groq へ切替できること
// - N2: MINUTES_MAX_RUNTIME_MS の厳密整数パース（不正値は警告して既定20時間、0 は無効化、超過時は正常終了＋embed）
// - N3: cfDailyExhausted 後に stopReason が立ったら不要な 5 秒待機をしないこと、
//       MINUTES_WAIT_NEXT_DAY=1 の翌日復帰後に !cfDisabled なら最初のチャンクから CF へ復帰すること

const fs = require("fs");
const Module = require("module");
const os = require("os");
const path = require("path");

function fakeRes(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headers[String(k).toLowerCase()] || null },
    async text() { return typeof body === "string" ? body : JSON.stringify(body); },
    async json() { return typeof body === "string" ? JSON.parse(body) : body; },
  };
}

function makeTranscript(videoId, chunkCount) {
  const segs = [];
  for (let i = 0; i < chunkCount; i++) {
    segs.push({ start_ms: i * 300000, end_ms: i * 300000 + 60000, text: `topic ${i}` });
  }
  return { meta: { title: `Video ${videoId}`, stream_date_jst: "2026-12-29" }, segments: segs };
}

function okSummary(idx, usage) {
  return {
    choices: [{
      message: {
        content: JSON.stringify({
          section: `Sec ${idx}`,
          items: [{ ts: "00:00:00", topic: `Topic ${idx}`, facts: ["fact"], detail: "detail" }],
        }),
      },
    }],
    usage: usage || { total_tokens: 10 },
  };
}

function readDbState(sqliteCompat, dbPath) {
  return new Promise((resolve, reject) => {
    const db = new sqliteCompat.Database(dbPath, (openErr) => {
      if (openErr) return reject(openErr);
      db.all("SELECT video_id FROM video_minutes_done ORDER BY video_id", [], (e1, doneRows) => {
        if (e1) { db.close(); return reject(e1); }
        db.all("SELECT video_id, COUNT(*) AS cnt FROM video_minutes GROUP BY video_id ORDER BY video_id", [], (e2, minRows) => {
          if (e2) { db.close(); return reject(e2); }
          db.all("SELECT name FROM sqlite_master WHERE type='table' AND name='video_minutes_checkpoint'", [], (e3, tbl) => {
            if (e3 || !tbl || !tbl.length) {
              db.close();
              return resolve({
                done: (doneRows || []).map((r) => r.video_id),
                minutes: Object.fromEntries((minRows || []).map((r) => [r.video_id, r.cnt])),
                checkpoints: {},
              });
            }
            db.all("SELECT video_id, COUNT(*) AS cnt FROM video_minutes_checkpoint GROUP BY video_id", [], (e4, ckRows) => {
              db.close();
              if (e4) return reject(e4);
              resolve({
                done: (doneRows || []).map((r) => r.video_id),
                minutes: Object.fromEntries((minRows || []).map((r) => [r.video_id, r.cnt])),
                checkpoints: Object.fromEntries((ckRows || []).map((r) => [r.video_id, r.cnt])),
              });
            });
          });
        });
      });
    });
  });
}

function seedExistingMinutes(sqliteCompat, dbPath, videoId) {
  return new Promise((resolve, reject) => {
    const db = new sqliteCompat.Database(dbPath, (openErr) => {
      if (openErr) return reject(openErr);
      db.exec(`
        CREATE TABLE IF NOT EXISTS video_minutes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          video_id TEXT NOT NULL,
          start_ms INTEGER NOT NULL,
          end_ms INTEGER NOT NULL,
          topic TEXT,
          summary TEXT,
          facts TEXT,
          title TEXT,
          stream_date_jst TEXT,
          url TEXT,
          section TEXT,
          chunk_start_ms INTEGER,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS video_minutes_done (
          video_id TEXT PRIMARY KEY,
          completed_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
      `, (e1) => {
        if (e1) { db.close(); return reject(e1); }
        db.run(
          `INSERT INTO video_minutes (video_id, start_ms, end_ms, topic, summary, facts, title, stream_date_jst, url, section, chunk_start_ms)
           VALUES (?, 0, 60000, 'old-topic', 'old-summary', '[]', 'Old', '2026-12-28', 'https://youtu.be/old', 'OldSec', 0)`,
          [videoId],
          (e2) => {
            db.close();
            if (e2) return reject(e2);
            resolve();
          }
        );
      });
    });
  });
}

async function runMinutesGen(projectDir, opts) {
  const minutesGenPath = path.join(projectDir, "scripts", "ops", "minutes-gen.js");
  const aiClientPath = path.join(projectDir, "services", "ai-client.js");
  const sqliteCompatPath = path.join(projectDir, "services", "sqlite-compat.js");
  const sqliteCompat = require(sqliteCompatPath);

  const tmpDir = opts.sharedDir || fs.mkdtempSync(path.join(os.tmpdir(), "reg55-minutes-gen-"));
  const dbPath = path.join(tmpDir, "test.db");
  const neuronStateFile = path.join(tmpDir, "minutes_neurons_state.json");

  if (opts.seedVideoId) {
    await seedExistingMinutes(sqliteCompat, dbPath, opts.seedVideoId);
  }

  const origLoad = Module._load;
  const origFetch = global.fetch;
  const origSetTimeout = global.setTimeout;
  const origArgv = process.argv;
  const origEnv = { ...process.env };
  const origDate = global.Date;
  const origLog = console.log;
  const origErr = console.error;
  const origWarn = console.warn;

  let virtualNow = new origDate("2026-12-29T10:00:00.000Z").getTime();
  class FakeDate extends origDate {
    constructor(...args) {
      if (args.length === 0) super(virtualNow);
      else super(...args);
    }
    static now() { return virtualNow; }
  }

  const logs = [];
  const errs = [];
  const warns = [];
  const sleeps = [];
  const apiCalls = [];
  let embedCalls = 0;
  let caughtErr = null;

  try {
    const initDay = new origDate(virtualNow).toISOString().slice(0, 10);
    fs.writeFileSync(neuronStateFile, JSON.stringify({ day: initDay, used: opts.initialUsed ?? 0 }), "utf8");

    global.Date = FakeDate;
    console.log = (...a) => logs.push(a.join(" "));
    console.error = (...a) => errs.push(a.join(" "));
    console.warn = (...a) => warns.push(a.join(" "));

    global.setTimeout = (fn, ms, ...args) => {
      sleeps.push(ms);
      if (ms >= 60 * 60 * 1000) {
        virtualNow += ms;
      } else if (opts.advanceTimeOnSleepMs) {
        virtualNow += opts.advanceTimeOnSleepMs;
      }
      if (typeof fn === "function") queueMicrotask(() => fn(...args));
      return { unref() {} };
    };

    const cfUrl = "https://cf.mock/v1";
    const groqUrl = "https://groq.mock/v1";
    process.env.RAG_DB_PATH = dbPath;
    process.env.ARCHIVE_API_BASE = "http://archive.mock";
    process.env.MINUTES_API_URL = cfUrl;
    process.env.MINUTES_API_KEY = "cf-key";
    process.env.MINUTES_GROQ_URL = groqUrl;
    process.env.GROQ_API_KEY = opts.groqKey !== undefined ? opts.groqKey : "groq-key";
    process.env.MINUTES_PACE_MS = "10";
    process.env.CF_NEURON_BUDGET = String(opts.neuronBudget ?? 9500);
    process.env.MINUTES_NEURON_STATE_FILE = neuronStateFile;
    process.env.MINUTES_WAIT_NEXT_DAY = opts.waitNextDay ? "1" : "0";
    if (opts.maxRuntimeMs !== undefined) process.env.MINUTES_MAX_RUNTIME_MS = opts.maxRuntimeMs;
    else delete process.env.MINUTES_MAX_RUNTIME_MS;

    const cliArgs = ["node", minutesGenPath, "--vids", opts.videos.map((v) => v.id).join(" ")];
    if (opts.embed !== false) cliArgs.push("--embed");
    if (opts.reset) cliArgs.push("--reset");
    process.argv = cliArgs;

    global.fetch = async (url) => {
      const s = String(url);
      if (s.startsWith("http://archive.mock/api/transcript/")) {
        const vid = s.split("/").pop();
        const v = opts.videos.find((x) => x.id === vid);
        return fakeRes(200, makeTranscript(vid, v.chunks));
      }
      const provider = s === cfUrl ? "cloudflare" : s === groqUrl ? "groq" : "other";
      const day = new FakeDate().toISOString().slice(0, 10);
      apiCalls.push({ provider, day });
      return opts.onApi(provider, apiCalls.length, day);
    };

    Module._load = function (request, parent) {
      if (request === "dotenv") return { config() {} };
      if (request === "../../services/minutes-sync") {
        return { embedMinutes: async () => { embedCalls++; return 1; } };
      }
      if (request === "./ai-quota" && parent && parent.filename === aiClientPath) {
        return { record() {} };
      }
      return origLoad.apply(this, arguments);
    };

    delete require.cache[minutesGenPath];
    delete require.cache[aiClientPath];

    const mod = require(minutesGenPath);
    if (opts.customRun) {
      await opts.customRun(mod);
    } else {
      await mod.main();
    }

    const dbState = fs.existsSync(dbPath) ? await readDbState(sqliteCompat, dbPath) : { done: [], minutes: {} };
    return { err: null, embedCalls, apiCalls, sleeps, logs, errs, warns, dbState, tmpDir };
  } catch (e) {
    caughtErr = e;
    const dbState = fs.existsSync(dbPath) ? await readDbState(sqliteCompat, dbPath).catch(() => ({ done: [], minutes: {} })) : { done: [], minutes: {} };
    return { err: caughtErr, embedCalls, apiCalls, sleeps, logs, errs, warns, dbState, tmpDir };
  } finally {
    Module._load = origLoad;
    global.fetch = origFetch;
    global.setTimeout = origSetTimeout;
    process.argv = origArgv;
    global.Date = origDate;
    console.log = origLog;
    console.error = origErr;
    console.warn = origWarn;
    for (const k of Object.keys(process.env)) { if (!(k in origEnv)) delete process.env[k]; }
    Object.assign(process.env, origEnv);
    if (!opts.sharedDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {} }
  }
}

module.exports = {
  id: 55,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[55] 要約生成（scripts/ops/minutes-gen.js）の停止経路・状態遷移");

    // --- B1-1: 動画途中で Groq 日次枠枯渇 → 疎配列 TypeError にならず embed 実行・正常終了 ---
    {
      let g = 0;
      const r = await runMinutesGen(projectDir, {
        initialUsed: 9500,
        seedVideoId: "vid1",
        reset: true,
        videos: [{ id: "vid1", chunks: 2 }],
        onApi() {
          g++;
          if (g === 1) return fakeRes(200, okSummary(0));
          return fakeRes(429, "Rate limit reached on requests per day (RPD): Limit 100, Used 100");
        },
      });
      ok("B1-1: 動画途中の日次枠枯渇で TypeError にならず正常終了し embedMinutes が実行される",
        r.err === null && r.embedCalls === 1 && r.logs.some((l) => l.includes("stop=dailyExhausted")),
        `err=${r.err && r.err.message}, embedCalls=${r.embedCalls}`);
      ok("B1-1: 途中停止した動画は done 未記録のまま既存要約が保持される",
        !r.dbState.done.includes("vid1") && r.dbState.minutes.vid1 === 1,
        JSON.stringify(r.dbState));
    }

    // --- B1-2: 1動画目完了後に 2動画目の先頭チャンクで枯渇 → 1動画目保存＋embed 実行・正常終了 ---
    {
      let g = 0;
      const r = await runMinutesGen(projectDir, {
        initialUsed: 9500,
        videos: [{ id: "vid1", chunks: 1 }, { id: "vid2", chunks: 2 }],
        onApi() {
          g++;
          if (g === 1) return fakeRes(200, okSummary(0));
          return fakeRes(429, "Rate limit reached on requests per day (RPD)");
        },
      });
      ok("B1-2: 2動画目先頭チャンク枯渇でも 1動画目が完了・embed 実行され正常終了する",
        r.err === null && r.embedCalls === 1 && r.dbState.done.includes("vid1") && !r.dbState.done.includes("vid2"),
        `err=${r.err && r.err.message}, embed=${r.embedCalls}, db=${JSON.stringify(r.dbState)}`);
    }

    // --- B2-1: cfDisabled=true 後に Groq 枯渇（既定 WAIT_NEXT_DAY=0）→ CF へ戻らず即停止 ---
    {
      let g = 0;
      const r = await runMinutesGen(projectDir, {
        initialUsed: 0,
        videos: [{ id: "vid1", chunks: 3 }, { id: "vid2", chunks: 2 }],
        onApi(provider) {
          if (provider === "cloudflare") return fakeRes(410, "model deprecated");
          g++;
          if (g === 1) return fakeRes(200, okSummary(0));
          return fakeRes(429, "Rate limit reached on requests per day (RPD)");
        },
      });
      const cfCount = r.apiCalls.filter((c) => c.provider === "cloudflare").length;
      const groqCount = r.apiCalls.filter((c) => c.provider === "groq").length;
      ok("B2-1: cfDisabled 後の Groq 枯渇で CF 復帰せず連打もせず即停止・embed 実行する",
        r.err === null && cfCount === 1 && groqCount === 2 && r.embedCalls === 1 && r.logs.some((l) => l.includes("stop=dailyExhausted")),
        `err=${r.err && r.err.message}, cf=${cfCount}, groq=${groqCount}, embed=${r.embedCalls}`);
    }

    // --- B2-2: cfDisabled=true 後に Groq 枯渇（MINUTES_WAIT_NEXT_DAY=1）→ 翌日待機後に Groq のまま完走 ---
    {
      let gDay1 = 0;
      const r = await runMinutesGen(projectDir, {
        initialUsed: 0,
        waitNextDay: true,
        videos: [{ id: "vid1", chunks: 2 }],
        onApi(provider, _n, day) {
          if (provider === "cloudflare") return fakeRes(410, "model deprecated");
          if (day === "2026-12-29") {
            gDay1++;
            if (gDay1 === 1) return fakeRes(200, okSummary(0));
            return fakeRes(429, "Rate limit reached on requests per day (RPD)");
          }
          return fakeRes(200, okSummary(1));
        },
      });
      const cfCallsAfterDay1 = r.apiCalls.filter((c) => c.provider === "cloudflare" && c.day !== "2026-12-29").length;
      const waitedNextDay = r.sleeps.some((ms) => ms >= 60 * 60 * 1000);
      ok("B2-2: cfDisabled + MINUTES_WAIT_NEXT_DAY=1 で翌日待機し、翌日も CF へ戻らず Groq で完走する",
        r.err === null && waitedNextDay && cfCallsAfterDay1 === 0 && r.dbState.done.includes("vid1") && r.embedCalls === 1,
        `err=${r.err && r.err.message}, waited=${waitedNextDay}, cfAfter=${cfCallsAfterDay1}, done=${JSON.stringify(r.dbState.done)}`);
    }

    // --- B2-3: cfDisabled=true で GROQ_API_KEY 無しは従来通りエラー（embed 未実行） ---
    {
      const r = await runMinutesGen(projectDir, {
        initialUsed: 0,
        groqKey: "",
        videos: [{ id: "vid1", chunks: 1 }],
        onApi() {
          return fakeRes(410, "model deprecated");
        },
      });
      ok("B2-3: CF 設定エラーかつ GROQ_API_KEY 無しは異常終了し embedMinutes を実行しない",
        r.err !== null && r.embedCalls === 0,
        `err=${r.err && r.err.message}, embed=${r.embedCalls}`);
    }

    // --- N1: 主経路(cloudflare)が requests per day を返しても Groq 枯渇扱いにならず Groq へ切替 ---
    {
      const r = await runMinutesGen(projectDir, {
        initialUsed: 0,
        videos: [{ id: "vid1", chunks: 1 }],
        onApi(provider) {
          if (provider === "cloudflare") return fakeRes(429, "requests per day limit reached");
          return fakeRes(200, okSummary(0));
        },
      });
      ok("N1: 主経路の requests per day で Groq へフォールバックして完走する",
        r.err === null && r.apiCalls.length === 2 && r.apiCalls[0].provider === "cloudflare" && r.apiCalls[1].provider === "groq"
        && r.dbState.done.includes("vid1") && r.embedCalls === 1,
        `err=${r.err && r.err.message}, calls=${JSON.stringify(r.apiCalls)}`);
    }

    // --- N2: MINUTES_MAX_RUNTIME_MS 厳密整数パース＋上限超過時の正常終了 ---
    {
      const parsed = {};
      const warnCases = [];
      const rParse = await runMinutesGen(projectDir, {
        videos: [],
        customRun(mod) {
          const origW = console.warn;
          const runCase = (label, val) => {
            const w = [];
            console.warn = (...a) => w.push(a.join(" "));
            parsed[label] = mod.parseMaxRuntimeMs(val);
            if (w.length > 0) warnCases.push(label);
            console.warn = origW;
          };
          runCase("undef", undefined);
          runCase("empty", "");
          runCase("valid", "60000");
          runCase("zero", "0");
          runCase("unit", "20h");
          runCase("alpha", "abc");
          runCase("spaces", "   ");
          runCase("neg", "-1");
          runCase("float", "12.5");
          parsed.def = mod.DEFAULT_MAX_RUNTIME_MS;
        },
      });
      ok("N2-1: MINUTES_MAX_RUNTIME_MS は非負整数のみ採用し、0 は無効化、不正値は警告して既定20時間にフォールバックする",
        rParse.err === null
        && parsed.undef === parsed.def && parsed.empty === parsed.def
        && parsed.valid === 60000 && parsed.zero === 0
        && parsed.unit === parsed.def && parsed.alpha === parsed.def
        && parsed.spaces === parsed.def && parsed.neg === parsed.def && parsed.float === parsed.def
        && ["unit", "alpha", "spaces", "neg", "float"].every((k) => warnCases.includes(k))
        && ["undef", "empty", "valid", "zero"].every((k) => !warnCases.includes(k)),
        `parsed=${JSON.stringify(parsed)}, warns=${JSON.stringify(warnCases)}`);

      // 不正値 "20h" で 20ms 解釈されず 2動画とも完走する
      const rBadUnit = await runMinutesGen(projectDir, {
        initialUsed: 0,
        maxRuntimeMs: "20h",
        advanceTimeOnSleepMs: 100,
        videos: [{ id: "vid1", chunks: 1 }, { id: "vid2", chunks: 1 }],
        onApi() { return fakeRes(200, okSummary(0)); },
      });
      ok("N2-2: MINUTES_MAX_RUNTIME_MS='20h' でも 20ms 誤解釈にならず警告して完走する",
        rBadUnit.err === null && rBadUnit.warns.some((w) => w.includes("MINUTES_MAX_RUNTIME_MS"))
        && rBadUnit.dbState.done.includes("vid1") && rBadUnit.dbState.done.includes("vid2"),
        `warns=${JSON.stringify(rBadUnit.warns)}, done=${JSON.stringify(rBadUnit.dbState.done)}`);

      // 正当な短い上限（50ms）で 1動画目完了後に 2動画目へ入らず正常終了＋embed
      const rLimit = await runMinutesGen(projectDir, {
        initialUsed: 0,
        maxRuntimeMs: "50",
        advanceTimeOnSleepMs: 100,
        videos: [{ id: "vid1", chunks: 1 }, { id: "vid2", chunks: 1 }],
        onApi() { return fakeRes(200, okSummary(0)); },
      });
      ok("N2-3: MINUTES_MAX_RUNTIME_MS 超過時は runtimeLimit で正常終了し embedMinutes を実行する",
        rLimit.err === null && rLimit.embedCalls === 1
        && rLimit.logs.some((l) => l.includes("stop=runtimeLimit"))
        && rLimit.dbState.done.includes("vid1") && !rLimit.dbState.done.includes("vid2"),
        `err=${rLimit.err && rLimit.err.message}, embed=${rLimit.embedCalls}, done=${JSON.stringify(rLimit.dbState.done)}`);
    }

    // --- N3-1: cfDailyExhausted 後に stopReason が立ったら不要 5 秒待機をしない ---
    {
      const r = await runMinutesGen(projectDir, {
        initialUsed: 0,
        groqKey: "",
        videos: [{ id: "vid1", chunks: 1 }],
        onApi() {
          return fakeRes(429, "you have used up your daily free allocation");
        },
      });
      ok("N3-1: cfDailyExhausted で stopReason が立った直後に 5000ms の不要待機をしない",
        r.err === null && r.embedCalls === 1 && !r.sleeps.includes(5000)
        && r.logs.some((l) => l.includes("stop=dailyExhausted")),
        `sleeps=${JSON.stringify(r.sleeps)}, err=${r.err && r.err.message}`);
    }

    // --- N3-2: MINUTES_WAIT_NEXT_DAY=1 で翌日待機後に !cfDisabled なら最初のチャンクから CF へ復帰 ---
    {
      const r = await runMinutesGen(projectDir, {
        initialUsed: 9500,
        waitNextDay: true,
        videos: [{ id: "vid1", chunks: 1 }],
        onApi(provider, _n, day) {
          if (day === "2026-12-29" && provider === "groq") {
            return fakeRes(429, "Rate limit reached on requests per day (RPD)");
          }
          return fakeRes(200, okSummary(0, { total_tokens: 10, neurons: 50 }));
        },
      });
      const day2Calls = r.apiCalls.filter((c) => c.day !== "2026-12-29");
      ok("N3-2: MINUTES_WAIT_NEXT_DAY=1 の翌日復帰直後に Cloudflare へ戻し最初のチャンクから CF を使う",
        r.err === null && day2Calls.length === 1 && day2Calls[0].provider === "cloudflare"
        && r.logs.some((l) => l.includes("UTC 日跨ぎ待機後に Cloudflare へ戻す"))
        && r.dbState.done.includes("vid1") && r.embedCalls === 1,
        `calls=${JSON.stringify(r.apiCalls)}, err=${r.err && r.err.message}`);
    }
    // --- C1: 途中停止でチェックポイント保存、再実行で保存済みチャンクを再生成せず完走 ---
    {
      const sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), "reg55-ckpt-"));
      try {
        let g = 0;
        const r1 = await runMinutesGen(projectDir, {
          sharedDir, initialUsed: 9500,
          videos: [{ id: "vid1", chunks: 3 }],
          onApi() {
            g++;
            if (g <= 2) return fakeRes(200, okSummary(g - 1));
            return fakeRes(429, "Rate limit reached on requests per day (RPD)");
          },
        });
        ok("C1-1: 途中停止時は video_minutes/done に書かれずチェックポイントのみ保存される",
          r1.err === null && !r1.dbState.done.includes("vid1") && !r1.dbState.minutes.vid1
          && r1.dbState.checkpoints.vid1 === 2,
          JSON.stringify(r1.dbState));
        let g2 = 0;
        const r2 = await runMinutesGen(projectDir, {
          sharedDir, initialUsed: 9500,
          videos: [{ id: "vid1", chunks: 3 }],
          onApi() { g2++; return fakeRes(200, okSummary(2)); },
        });
        ok("C1-2: 再実行では保存済み2チャンクを再生成せず残り1チャンクのみ生成して完走し、チェックポイントは削除される",
          r2.err === null && g2 === 1 && r2.dbState.done.includes("vid1")
          && r2.dbState.minutes.vid1 === 3 && !r2.dbState.checkpoints.vid1
          && r2.logs.some((l) => l.includes("checkpoint resumed: 2/3")),
          `g2=${g2}, db=${JSON.stringify(r2.dbState)}`);
      } finally {
        try { fs.rmSync(sharedDir, { recursive: true, force: true }); } catch (_) {}
      }
    }

  },
};
