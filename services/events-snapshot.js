"use strict";

/**
 * 週間・月間スケジュール（events + weekly_messages）のスナップショット JSON 生成・キャッシュ管理
 *
 * 予定は 5 分周期の weekly/ 更新または管理画面・内部 API の編集時しか変わらない。
 * 直近前後（過去 60 日〜未来 90 日）の予定と週間メッセージを webui/events-snapshot.json（+.gz）へ
 * アトミック書き出しし、トップページの週間/月間表示および /api/events/weekly の DB アクセスを削減する。
 */

const ctx = require("./context");
const { writeJsonAtomic, readJsonSyncSafe } = require("./atomic-write");

const PAST_DAYS = 60;
const FUTURE_DAYS = 90;
const DEBOUNCE_MS = 2000;
const DAY_NAMES = ["日", "月", "火", "水", "木", "金", "土"];

function toLocalDateString(date) {
  const d = new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function formatLocalDate(date) {
  const d = new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

function getWeekBoundsByDate(dateInput) {
  const targetDate = new Date(dateInput || toLocalDateString(new Date()));
  const dayOfWeek = targetDate.getDay();
  const sunday = new Date(targetDate);
  sunday.setDate(targetDate.getDate() - dayOfWeek);
  const nextSunday = new Date(sunday);
  nextSunday.setDate(sunday.getDate() + 7);
  return {
    sunday,
    nextSunday,
    from: formatLocalDate(sunday),
    to: formatLocalDate(nextSunday),
    weekStart: toLocalDateString(sunday),
  };
}

function allAsync(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
  });
}

async function buildEventsSnapshot(db, now = new Date()) {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - PAST_DAYS, 0, 0, 0);
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + FUTURE_DAYS + 1, 0, 0, 0);
  const rangeFrom = formatLocalDate(start);
  const rangeTo = formatLocalDate(end);
  const msgFrom = toLocalDateString(start);
  const msgTo = toLocalDateString(end);

  const [events, messages] = await Promise.all([
    allAsync(
      db,
      "SELECT * FROM events WHERE start_time >= ? AND start_time < ? AND status != \x27cancelled\x27 ORDER BY start_time ASC",
      [rangeFrom, rangeTo]
    ),
    allAsync(
      db,
      "SELECT week_start, message, updated_at FROM weekly_messages WHERE week_start >= ? AND week_start <= ?",
      [msgFrom, msgTo]
    ),
  ]);

  const weeklyMessages = {};
  for (const m of messages) {
    if (m && m.week_start) {
      weeklyMessages[m.week_start] = {
        weekStart: m.week_start,
        message: m.message,
        updatedAt: m.updated_at,
      };
    }
  }

  return {
    version: 1,
    generatedAt: Math.floor(now.getTime() / 1000),
    generatedDateJst: toLocalDateString(now),
    rangeFrom,
    rangeTo,
    events,
    weeklyMessages,
  };
}

/**
 * スナップショットから /api/events/weekly と同一形式のレスポンスを組み立てる。
 * 対象週がスナップショットの範囲外なら null を返す（呼び出し側は DB にフォールバック）。
 */
function buildWeeklyResponseFromSnapshot(snapshot, dateInput) {
  if (!snapshot || !Array.isArray(snapshot.events) || !snapshot.rangeFrom || !snapshot.rangeTo) return null;
  const { sunday, from, to, weekStart } = getWeekBoundsByDate(dateInput);
  if (from < snapshot.rangeFrom || to > snapshot.rangeTo) return null;

  const weekData = Array(7).fill(null).map((_, i) => {
    const d = new Date(sunday);
    d.setDate(sunday.getDate() + i);
    return { date: toLocalDateString(d), dayOfWeek: DAY_NAMES[i], events: [] };
  });

  for (const ev of snapshot.events) {
    if (!ev || !ev.start_time) continue;
    if (ev.start_time >= from && ev.start_time < to) {
      const dow = new Date(ev.start_time).getDay();
      if (dow >= 0 && dow < 7) weekData[dow].events.push(ev);
    }
  }

  const weekMessage = (snapshot.weeklyMessages && snapshot.weeklyMessages[weekStart]) || null;
  return { week: weekData, from, to, weekMessage };
}

let cachedSnapshot = null;
let debounceTimer = null;
let inFlight = null;
let dirty = false;

async function updateEventsSnapshotJson() {
  const db = ctx.db;
  if (!db) return null;
  if (inFlight) {
    dirty = true;
    return inFlight;
  }
  inFlight = (async () => {
    try {
      const snapshot = await buildEventsSnapshot(db);
      cachedSnapshot = snapshot;
      await writeJsonAtomic(ctx.EVENTS_SNAPSHOT_JSON_PATH, snapshot);
      console.log(`[events-snapshot] JSON updated (events=${snapshot.events.length})`);
      return snapshot;
    } catch (e) {
      console.error("[events-snapshot] error:", e && e.message ? e.message : e);
      return null;
    } finally {
      inFlight = null;
      if (dirty) {
        dirty = false;
        scheduleEventsSnapshotUpdate();
      }
    }
  })();
  return inFlight;
}

function scheduleEventsSnapshotUpdate() {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    updateEventsSnapshotJson().catch(console.error);
  }, DEBOUNCE_MS);
  if (typeof debounceTimer.unref === "function") debounceTimer.unref();
}

function getCachedEventsSnapshot() {
  if (!cachedSnapshot) {
    const disk = readJsonSyncSafe(ctx.EVENTS_SNAPSHOT_JSON_PATH);
    if (disk && Array.isArray(disk.events) && disk.rangeFrom && disk.rangeTo) {
      cachedSnapshot = disk;
    }
  }
  if (cachedSnapshot && cachedSnapshot.generatedDateJst !== toLocalDateString(new Date())) {
    scheduleEventsSnapshotUpdate();
  }
  return cachedSnapshot;
}

function checkDailyEventsRollover() {
  const snap = getCachedEventsSnapshot();
  if (!snap || snap.generatedDateJst !== toLocalDateString(new Date())) {
    updateEventsSnapshotJson().catch(console.error);
  }
}

const startupTimer = setTimeout(() => {
  if (ctx.db) updateEventsSnapshotJson().catch(console.error);
}, 1500);
if (typeof startupTimer.unref === "function") startupTimer.unref();

module.exports = {
  buildEventsSnapshot,
  buildWeeklyResponseFromSnapshot,
  updateEventsSnapshotJson,
  scheduleEventsSnapshotUpdate,
  getCachedEventsSnapshot,
  checkDailyEventsRollover,
};
