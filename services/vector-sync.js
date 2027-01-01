// vector-sync.js - SQLite -> ベクトルDB(Qdrant) 増分同期
// notifications(通知/ツイート本文) と events(配信スケジュール) を埋め込み、Piのベクトルへ upsert する。
// VECTOR_DB_URL / EMBEDDING_ENDPOINT が未設定なら何もしない（既存機能に影響なし）。

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const ctx = require("./context");
const embeddings = require("./embeddings");
const vectordb = require("./vectordb");

const BATCH = parseInt(process.env.VECTOR_SYNC_BATCH || "100", 10);
const SYNC_INTERVAL_MS = parseInt(process.env.VECTOR_SYNC_INTERVAL_MS || String(5 * 60 * 1000), 10);
const BACKOFF_MAX_MS = parseInt(process.env.VECTOR_SYNC_BACKOFF_MAX_MS || String(60 * 60 * 1000), 10);
const ERROR_LOG_INTERVAL_MS = parseInt(process.env.VECTOR_SYNC_ERROR_LOG_INTERVAL_MS || String(60 * 60 * 1000), 10);
const KNOWLEDGE_FILE = process.env.KNOWLEDGE_FILE || path.join(__dirname, "..", "rag-knowledge.json");

// source 毎に数値IDを衝突しないようオフセットする（Qdrantのpoint idは符号なし整数）
const SOURCE_OFFSET = { notifications: 1_000_000_000, events: 2_000_000_000, knowledge: 3_000_000_000 };
const MINUTES_OFFSET = 4_000_000_000;

function dbAll(sql, params = []) {
  return new Promise((resolve, reject) => ctx.db.all(sql, params, (e, r) => (e ? reject(e) : resolve(r || []))));
}
function dbGet(sql, params = []) {
  return new Promise((resolve, reject) => ctx.db.get(sql, params, (e, r) => (e ? reject(e) : resolve(r || null))));
}
function dbRun(sql, params = []) {
  return new Promise((resolve, reject) => ctx.db.run(sql, params, function (e) { e ? reject(e) : resolve(this); }));
}

async function getLastId(source) {
  const row = await dbGet("SELECT last_id FROM vector_sync_state WHERE source = ?", [source]);
  return row ? Number(row.last_id) : 0;
}
async function setLastId(source, lastId) {
  await dbRun(
    "INSERT INTO vector_sync_state (source, last_id, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) " +
    "ON CONFLICT(source) DO UPDATE SET last_id = excluded.last_id, updated_at = CURRENT_TIMESTAMP",
    [source, lastId]
  );
}

// 1ソース分の1バッチを同期。新規行が無ければ 0 を返す。
async function syncSource(source, loadRows, buildText, buildPayload) {
  const lastId = await getLastId(source);
  const rows = await loadRows(lastId, BATCH);
  if (rows.length === 0) return 0;

  const texts = rows.map(buildText);
  const vectors = await embeddings.embed(texts, "doc");

  const points = rows.map((row, i) => ({
    id: SOURCE_OFFSET[source] + Number(row.id),
    vector: vectors[i],
    payload: { source, ref_id: Number(row.id), ...buildPayload(row) },
  }));

  await vectordb.upsert(points);
  const maxId = rows.reduce((m, r) => Math.max(m, Number(r.id)), lastId);
  await setLastId(source, maxId);
  return rows.length;
}

async function syncNotifications() {
  return syncSource(
    "notifications",
    (lastId, limit) => dbAll(
      "SELECT id, title, body, url, platform, created_at FROM notifications WHERE id > ? ORDER BY id ASC LIMIT ?",
      [lastId, limit]
    ),
    (r) => [r.platform, r.title, r.body].filter(Boolean).join(" / "),
    (r) => ({ title: r.title || "", body: r.body || "", url: r.url || "", platform: r.platform || "", created_at: r.created_at || null })
  );
}

async function syncEvents() {
  return syncSource(
    "events",
    (lastId, limit) => dbAll(
      "SELECT id, title, start_time, platform, url, event_type FROM events WHERE id > ? AND status != 'cancelled' ORDER BY id ASC LIMIT ?",
      [lastId, limit]
    ),
    (r) => [r.platform, r.event_type, r.title, r.start_time].filter(Boolean).join(" / "),
    (r) => ({ title: r.title || "", start_time: r.start_time || "", url: r.url || "", platform: r.platform || "", event_type: r.event_type || "" })
  );
}

// 知識ファイル（プロフィール等）を埋め込み→upsert。内容が変わった時だけ実行（ハッシュ比較）。
async function syncKnowledge() {
  if (!fs.existsSync(KNOWLEDGE_FILE)) return 0;
  let docs;
  try { docs = JSON.parse(fs.readFileSync(KNOWLEDGE_FILE, "utf8")); } catch { return 0; }
  if (!Array.isArray(docs) || docs.length === 0) return 0;
  const hashNum = parseInt(crypto.createHash("md5").update(JSON.stringify(docs)).digest("hex").slice(0, 12), 16) % 2_000_000_000;
  if ((await getLastId("knowledge")) === hashNum) return 0; // 変更なし
  const texts = docs.map(d => [d.title, d.text].filter(Boolean).join(" / "));
  const vectors = await embeddings.embed(texts, "doc");
  const points = docs.map((d, i) => ({
    id: SOURCE_OFFSET.knowledge + Number(d.id),
    vector: vectors[i],
    payload: { source: "knowledge", ref_id: Number(d.id), title: d.title || "", body: d.text || "" },
  }));
  await vectordb.upsert(points);
  await setLastId("knowledge", hashNum);
  return docs.length;
}

let running = false;
let errorState = null;
let minutesErrorState = null;

function describeSyncError(e) {
  if (!e) return { key: "unknown", message: "unknown error" };
  const msg = String(e.message || e).split("\n")[0].slice(0, 240);
  const code = (e.code || (e.cause && e.cause.code) || (Number.isInteger(e.status) ? `HTTP_${e.status}` : "") || "").toString();
  const key = code ? `${code}:${msg}` : msg;
  return { key, message: msg };
}

// 失敗時のみ指数バックオフ（通常5分 → 10分 → 20分 → 40分 → 上限60分）。
// 成功時は即座に通常間隔へ復帰し、正常時の同期鮮度を落とさない。
function backoffDelayMs(consecutiveFailures, baseIntervalMs = SYNC_INTERVAL_MS, maxBackoffMs = BACKOFF_MAX_MS) {
  const base = Number.isFinite(baseIntervalMs) && baseIntervalMs > 0 ? baseIntervalMs : 5 * 60 * 1000;
  const maxMs = Math.max(base, Number.isFinite(maxBackoffMs) && maxBackoffMs > 0 ? maxBackoffMs : 60 * 60 * 1000);
  const failures = Math.max(0, consecutiveFailures | 0);
  if (failures === 0) return base;
  return Math.min(maxMs, base * Math.pow(2, failures));
}

// 同期結果を記録し、次回待機時間とログ要否を返す。
// 同一エラー継続中は初回・原因変化時・前回ログから1時間経過時のみログ出力（抑制件数を集計）。
function noteSyncResult(ok, err = null, now = Date.now(), opts = {}) {
  const baseIntervalMs = opts.baseIntervalMs ?? SYNC_INTERVAL_MS;
  const maxBackoffMs = opts.maxBackoffMs ?? BACKOFF_MAX_MS;
  const logIntervalMs = opts.logIntervalMs ?? ERROR_LOG_INTERVAL_MS;
  const prev = "state" in opts ? opts.state : errorState;

  if (ok) {
    const recovered = !!(prev && prev.failures > 0);
    const prevFailures = prev ? prev.failures : 0;
    const suppressedForLog = prev ? prev.suppressed : 0;
    if (!("state" in opts)) errorState = null;
    return {
      ok: true,
      failures: 0,
      delayMs: backoffDelayMs(0, baseIntervalMs, maxBackoffMs),
      shouldLog: recovered,
      recovered,
      prevFailures,
      suppressedForLog,
      nextState: null,
    };
  }

  const info = describeSyncError(err);
  const failures = (prev ? prev.failures : 0) + 1;
  const reasonChanged = !prev || prev.errorKey !== info.key;
  const logDue = !prev || reasonChanged || (now - prev.lastLogAt >= logIntervalMs);
  const delayMs = backoffDelayMs(failures, baseIntervalMs, maxBackoffMs);
  const nextState = {
    failures,
    errorKey: info.key,
    message: info.message,
    lastLogAt: logDue ? now : prev.lastLogAt,
    suppressed: logDue ? 0 : (prev.suppressed + 1),
    nextRetryAt: now + delayMs,
  };
  if (!("state" in opts)) errorState = nextState;
  return {
    ok: false,
    failures,
    delayMs,
    shouldLog: logDue,
    recovered: false,
    message: info.message,
    suppressedForLog: logDue && prev ? prev.suppressed : 0,
    nextState,
  };
}

// 各ソースを新規が尽きるまで（または安全上限まで）流す。
async function syncVectors(opts = {}) {
  const vdb = opts.vectordb || vectordb;
  const emb = opts.embeddings || embeddings;
  const db = opts.db || ctx.db;
  const now = typeof opts.now === "function" ? opts.now : Date.now;
  const log = opts.log || console.log;
  const logError = opts.logError || console.error;

  if (!vdb.isEnabled() || !emb.isEnabled()) {
    return { ok: true, skipped: true, total: 0, delayMs: SYNC_INTERVAL_MS };
  }
  if (running) {
    return { ok: true, skipped: true, total: 0, delayMs: SYNC_INTERVAL_MS };
  }
  running = true;
  try {
    await vdb.ensureCollection(emb.getDim());
    let total = 0;
    let remaining = false;
    if (!opts.skipDefaultSources) {
      total += await syncKnowledge();
      for (const fn of [syncNotifications, syncEvents]) {
        // 1ティックあたり最大 20 バッチで打ち切り（Piへの負荷とループ暴走防止）
        for (let i = 0; i < 20; i++) {
          const n = await fn();
          total += n;
          if (n < BATCH) break;
          if (i === 19) remaining = true;
        }
      }
    }
    // minutes(要約) の増分同期は notifications/events と独立してバックオフ・ログ抑制する。
    // minutes 固有の障害で notifications/events の 5 分間隔同期まで遅延させないため。
    let minutesResult = { ok: true, skipped: false, total: 0 };
    if (db) {
      const curNow = now();
      if (minutesErrorState && curNow < minutesErrorState.nextRetryAt) {
        minutesResult = { ok: false, skipped: true, total: 0, failures: minutesErrorState.failures, delayMs: minutesErrorState.nextRetryAt - curNow };
      } else {
        try {
          const minutesSync = opts.minutesSync || require("./minutes-sync");
          let minutesTotal = 0;
          for (let i = 0; i < 20; i++) {
            const n = await minutesSync.syncMinutesIncremental(db, opts.batch || BATCH);
            minutesTotal += n;
            total += n;
            if (n < (opts.batch || BATCH)) break;
            if (i === 19) remaining = true;
          }
          const mRes = noteSyncResult(true, null, now(), { ...opts, state: minutesErrorState });
          minutesErrorState = mRes.nextState;
          if (mRes.recovered) {
            const sup = mRes.suppressedForLog ? `, suppressed ${mRes.suppressedForLog} logs` : "";
            log(`[vector-sync] minutes recovered after ${mRes.prevFailures} failures${sup}`);
          }
          minutesResult = { ok: true, skipped: false, total: minutesTotal, recovered: mRes.recovered };
        } catch (me) {
          const mRes = noteSyncResult(false, me, now(), { ...opts, state: minutesErrorState });
          minutesErrorState = mRes.nextState;
          if (mRes.shouldLog) {
            const sup = mRes.suppressedForLog ? `, suppressed ${mRes.suppressedForLog} logs` : "";
            logError(`[vector-sync] minutes error: ${mRes.message} (consecutive ${mRes.failures}, next retry in ${Math.round(mRes.delayMs / 1000)}s${sup})`);
          }
          minutesResult = { ok: false, skipped: false, total: 0, error: mRes.message, failures: mRes.failures, delayMs: mRes.delayMs, logged: mRes.shouldLog };
        }
      }
    }
    const res = noteSyncResult(true, null, now(), opts);
    if (res.recovered) {
      const sup = res.suppressedForLog ? `, suppressed ${res.suppressedForLog} logs` : "";
      log(`[vector-sync] recovered after ${res.prevFailures} failures${sup}`);
    }
    if (total > 0) log(`[vector-sync] upserted ${total} points${remaining ? " (more pending)" : ""}`);
    return { ok: true, total, remaining, delayMs: res.delayMs, recovered: res.recovered, minutes: minutesResult };
  } catch (e) {
    const res = noteSyncResult(false, e, now(), opts);
    if (res.shouldLog) {
      const sup = res.suppressedForLog ? `, suppressed ${res.suppressedForLog} logs` : "";
      logError(`[vector-sync] error: ${res.message} (consecutive ${res.failures}, next retry in ${Math.round(res.delayMs / 1000)}s${sup})`);
    }
    return { ok: false, total: 0, error: res.message, failures: res.failures, delayMs: res.delayMs, logged: res.shouldLog };
  } finally {
    running = false;
  }
}

function startVectorSync() {
  if (!vectordb.isEnabled() || !embeddings.isEnabled()) {
    console.log("[vector-sync] disabled (VECTOR_DB_URL / EMBEDDING_ENDPOINT 未設定)");
    return;
  }
  console.log(`[vector-sync] enabled (interval ${SYNC_INTERVAL_MS / 1000}s, max backoff ${BACKOFF_MAX_MS / 1000}s)`);
  const scheduleNext = (delayMs) => {
    const t = setTimeout(async () => {
      let nextDelay = SYNC_INTERVAL_MS;
      try {
        const r = await syncVectors();
        if (r && Number.isFinite(r.delayMs) && r.delayMs > 0) nextDelay = r.delayMs;
      } catch (e) {
        console.error("[vector-sync] loop err:", e?.message || e);
      }
      scheduleNext(nextDelay);
    }, delayMs);
    if (t && typeof t.unref === "function") t.unref();
  };
  scheduleNext(20 * 1000);
}

function resetStateForTest() {
  errorState = null;
  minutesErrorState = null;
  running = false;
}

module.exports = {
  syncVectors,
  startVectorSync,
  _test: { backoffDelayMs, noteSyncResult, describeSyncError, resetStateForTest, SYNC_INTERVAL_MS, BACKOFF_MAX_MS, ERROR_LOG_INTERVAL_MS },
};
