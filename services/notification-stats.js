"use strict";

/**
 * 通知統計のスナップショット JSON 生成・キャッシュ管理
 *
 * 通知統計は「新しい通知が記録されたとき」と「JST の日付が変わったとき」しか変化しない。
 * リクエストごとに SQLite へ 7 本の集計クエリを投げる代わりに、事前集計したスナップショットを
 * webui/notification-stats.json へアトミックに書き出し、フロント・API の両方から参照する。
 */

const ctx = require("./context");
const { writeJsonAtomic, readJsonSyncSafe } = require("./atomic-write");

const DAY = 86400000;
const ROLLING_PRESETS = [1, 2, 0]; // 直近1年 / 直近2年 / 全期間

// 統計から除外する通知（記念日・システム/テスト系）。実配信/投稿の傾向だけを見るため。
const EXCLUDE_SQL =
  "LOWER(COALESCE(platform, '')) NOT LIKE '%milestone%' " +
  "AND COALESCE(platform, '') NOT LIKE '%記念日%' " +
  "AND LOWER(TRIM(COALESCE(platform, ''))) NOT IN ('admin', 'test', 'event')";

const PLAT_SQL = "COALESCE(NULLIF(TRIM(platform), ''), 'unknown')";

// "YYYY-MM-DD" -> UTCミリ秒（日付比較専用・TZ非依存）
const dayMs = (s) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));

// UTC 0時基準のミリ秒 -> "YYYY-MM-DD"
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/** 現在のローカル（Asia/Tokyo）日付を "YYYY-MM-DD" で返す */
function localTodayStr(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function allAsync(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
  });
}

// 連続記録（現在／最長）を日次集計から算出
function calcStreaks(dates, now = new Date()) {
  if (!dates.length) return { current: 0, longest: 0 };
  let longest = 1;
  let run = 1;
  for (let i = 1; i < dates.length; i++) {
    run = dayMs(dates[i]) - dayMs(dates[i - 1]) === DAY ? run + 1 : 1;
    if (run > longest) longest = run;
  }
  // 現在の連続記録は「今日」または「昨日」で終わっている場合のみ有効
  const todayMs = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const lastMs = dayMs(dates[dates.length - 1]);
  const gap = todayMs - lastMs;
  if (gap !== 0 && gap !== DAY) return { current: 0, longest };
  let current = 1;
  for (let i = dates.length - 1; i > 0; i--) {
    if (dayMs(dates[i]) - dayMs(dates[i - 1]) !== DAY) break;
    current++;
  }
  return { current, longest };
}

// 欠損月を0埋めして連続した月配列にする
function fillMonths(rows) {
  if (!rows.length) return [];
  const map = new Map(rows.map((r) => [r.month, r.count]));
  const [sy, sm] = rows[0].month.split("-").map(Number);
  const [ey, em] = rows[rows.length - 1].month.split("-").map(Number);
  const out = [];
  for (let y = sy, m = sm; y < ey || (y === ey && m <= em); ) {
    const key = `${y}-${String(m).padStart(2, "0")}`;
    out.push({ month: key, count: map.get(key) || 0 });
    if (++m > 12) {
      m = 1;
      y++;
    }
  }
  return out;
}

/** ヒートマップ用（直近 N 年の日別件数マップ） */
async function computeHeatmapStats(db, years = 1) {
  const rows = await allAsync(
    db,
    "SELECT strftime('%Y-%m-%d', created_at, 'localtime') as date, COUNT(*) as count FROM notifications WHERE created_at >= date('now', 'localtime', '-' || ? || ' year') GROUP BY date ORDER BY date ASC",
    [years]
  );
  const stats = {};
  for (const row of rows) stats[row.date] = row.count;
  return stats;
}

/** 利用可能な暦年一覧（降順） */
async function fetchAvailableYears(db) {
  const rows = await allAsync(
    db,
    `SELECT DISTINCT CAST(strftime('%Y', created_at, 'localtime') AS INTEGER) AS y FROM notifications WHERE ${EXCLUDE_SQL} ORDER BY y DESC`,
    []
  );
  return rows.map((r) => r.y).filter((y) => Number.isFinite(y));
}

/** 詳細統計を 1 パターン分集計する */
async function computeDetailStats(db, { mode = "rolling", year = null, years = 1, availableYears = null, now = new Date() } = {}) {
  const todayMs = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());

  let cond = null;
  let p = [];
  if (mode === "year") {
    cond = "strftime('%Y', created_at, 'localtime') = ?";
    p = [String(year)];
  } else if (years > 0) {
    cond = "created_at >= date('now', 'localtime', '-' || ? || ' year')";
    p = [years];
  }
  const where = "WHERE " + EXCLUDE_SQL + (cond ? " AND " + cond : "");

  const [daily, monthlyRaw, byType, byDowRaw, byHourRaw, monthlyByType, availYears] = await Promise.all([
    allAsync(db, `SELECT strftime('%Y-%m-%d', created_at, 'localtime') AS date, COUNT(*) AS count FROM notifications ${where} GROUP BY date ORDER BY date ASC`, p),
    allAsync(db, `SELECT strftime('%Y-%m', created_at, 'localtime') AS month, COUNT(*) AS count FROM notifications ${where} GROUP BY month ORDER BY month ASC`, p),
    allAsync(db, `SELECT ${PLAT_SQL} AS platform, COUNT(*) AS count FROM notifications ${where} GROUP BY platform ORDER BY count DESC`, p),
    allAsync(db, `SELECT CAST(strftime('%w', created_at, 'localtime') AS INTEGER) AS dow, COUNT(*) AS count FROM notifications ${where} GROUP BY dow ORDER BY dow ASC`, p),
    allAsync(db, `SELECT CAST(strftime('%H', created_at, 'localtime') AS INTEGER) AS hour, COUNT(*) AS count FROM notifications ${where} GROUP BY hour ORDER BY hour ASC`, p),
    allAsync(db, `SELECT strftime('%Y-%m', created_at, 'localtime') AS month, ${PLAT_SQL} AS platform, COUNT(*) AS count FROM notifications ${where} GROUP BY month, platform ORDER BY month ASC`, p),
    availableYears ? Promise.resolve(availableYears) : fetchAvailableYears(db),
  ]);

  const dates = daily.map((r) => r.date);
  const total = daily.reduce((s, r) => s + r.count, 0);
  const activeDays = daily.length;
  const busiest = daily.reduce((a, r) => (r.count > (a?.count || 0) ? r : a), null);
  const { current, longest } = calcStreaks(dates, now);

  let startMs;
  let endMs;
  if (mode === "year") {
    startMs = Date.UTC(year, 0, 1);
    endMs = Math.min(Date.UTC(year, 11, 31), todayMs);
  } else if (years > 0) {
    endMs = todayMs;
    startMs = endMs - (Math.round(years * 365) - 1) * DAY;
  } else {
    startMs = dates.length ? dayMs(dates[0]) : todayMs;
    endMs = dates.length ? dayMs(dates[dates.length - 1]) : todayMs;
  }
  if (endMs < startMs) endMs = startMs;
  const spanDays = Math.floor((endMs - startMs) / DAY) + 1;

  const dowCount = new Array(7).fill(0);
  for (let t = startMs; t <= endMs; t += DAY) dowCount[new Date(t).getUTCDay()]++;
  const dowMap = new Map(byDowRaw.map((r) => [r.dow, r.count]));
  const byDayOfWeek = Array.from({ length: 7 }, (_, i) => ({
    dow: i,
    count: dowMap.get(i) || 0,
    days: dowCount[i],
    avg: dowCount[i] ? +((dowMap.get(i) || 0) / dowCount[i]).toFixed(2) : 0,
  }));

  const hourMap = new Map(byHourRaw.map((r) => [r.hour, r.count]));
  const byHour = Array.from({ length: 24 }, (_, h) => ({ hour: h, count: hourMap.get(h) || 0 }));

  const includesToday = mode !== "year" || year === now.getFullYear();

  return {
    mode,
    year,
    years,
    availableYears: availYears,
    summary: {
      total,
      activeDays,
      spanDays,
      rangeStart: isoDay(startMs),
      rangeEnd: isoDay(endMs),
      avgPerDay: spanDays ? +(total / spanDays).toFixed(2) : 0,
      avgPerActiveDay: activeDays ? +(total / activeDays).toFixed(2) : 0,
      busiestDay: busiest ? { date: busiest.date, count: busiest.count } : null,
      currentStreak: includesToday ? current : null,
      longestStreak: longest,
      firstDate: dates[0] || null,
      lastDate: dates[dates.length - 1] || null,
      typeCount: byType.length,
    },
    monthly: fillMonths(monthlyRaw),
    monthlyByType,
    byType,
    byDayOfWeek,
    byHour,
  };
}

/** 全プリセット＋全暦年のスナップショットを生成する */
async function buildNotificationStatsSnapshot(db) {
  const now = new Date();
  const availableYears = await fetchAvailableYears(db);
  const heatmap = await computeHeatmapStats(db, 1);

  const rolling = {};
  for (const years of ROLLING_PRESETS) {
    rolling[String(years)] = await computeDetailStats(db, {
      mode: "rolling",
      year: null,
      years,
      availableYears,
      now,
    });
  }

  const byYear = {};
  for (const y of availableYears) {
    byYear[String(y)] = await computeDetailStats(db, {
      mode: "year",
      year: y,
      years: 1,
      availableYears,
      now,
    });
  }

  return {
    version: 1,
    generatedAt: Math.floor(now.getTime() / 1000),
    generatedDateJst: localTodayStr(now),
    availableYears,
    heatmap,
    detail: {
      rolling,
      byYear,
    },
  };
}

let cachedSnapshot = null;
let debounceTimer = null;
let inFlight = null;
let dirty = false;

async function updateNotificationStatsJson() {
  const db = ctx.db;
  if (!db) return null;
  if (inFlight) {
    dirty = true;
    return inFlight;
  }
  inFlight = (async () => {
    try {
      const snapshot = await buildNotificationStatsSnapshot(db);
      cachedSnapshot = snapshot;
      await writeJsonAtomic(ctx.NOTIFICATION_STATS_JSON_PATH, snapshot);
      console.log(`[updateNotificationStatsJson] JSON updated (years=${snapshot.availableYears.length})`);
      return snapshot;
    } catch (e) {
      console.error("[updateNotificationStatsJson] error:", e && e.message ? e.message : e);
      return null;
    } finally {
      inFlight = null;
      if (dirty) {
        dirty = false;
        scheduleNotificationStatsUpdate();
      }
    }
  })();
  return inFlight;
}

function scheduleNotificationStatsUpdate() {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    updateNotificationStatsJson().catch(console.error);
  }, ctx.HISTORY_JSON_DEBOUNCE_MS);
  if (typeof debounceTimer.unref === "function") debounceTimer.unref();
}

/** メモリまたはディスクからスナップショットを返す。JST 日付が変わっていれば裏で再生成を予約する。 */
function getCachedNotificationStatsSnapshot() {
  if (!cachedSnapshot) {
    const disk = readJsonSyncSafe(ctx.NOTIFICATION_STATS_JSON_PATH);
    if (disk && disk.detail && disk.heatmap) cachedSnapshot = disk;
  }
  if (cachedSnapshot && cachedSnapshot.generatedDateJst !== localTodayStr()) {
    // 日付を跨いだのでバックグラウンドで最新化（応答自体は止めない）
    scheduleNotificationStatsUpdate();
  }
  return cachedSnapshot;
}

/** 日替わり検知（scheduler.js の定期タスクから呼ばれる） */
function checkDailyStatsRollover() {
  const snap = getCachedNotificationStatsSnapshot();
  if (!snap || snap.generatedDateJst !== localTodayStr()) {
    updateNotificationStatsJson().catch(console.error);
  }
}

// 起動直後に初回スナップショットを生成する（services/history.js と同じ流儀）
const startupTimer = setTimeout(() => {
  if (ctx.db) updateNotificationStatsJson().catch(console.error);
}, 1500);
if (typeof startupTimer.unref === "function") startupTimer.unref();

module.exports = {
  EXCLUDE_SQL,
  calcStreaks,
  fillMonths,
  computeHeatmapStats,
  computeDetailStats,
  buildNotificationStatsSnapshot,
  updateNotificationStatsJson,
  scheduleNotificationStatsUpdate,
  getCachedNotificationStatsSnapshot,
  checkDailyStatsRollover,
};
