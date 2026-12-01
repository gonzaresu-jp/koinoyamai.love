"use strict";
/**
 * services/year-recap.js — 1 年のまとめ（/recap/<年>/ ページ用の集計）
 *
 * まいちゃん本人に見せる「その年の活動のまとめ」を、既にあるデータだけから作る。
 * 年ごとに手で作り直さなくてよいよう、年を渡せばいつでも同じ形で返す:
 *   - その年が終わるまでは毎回最新のデータで集計し直す（final: false）
 *   - 年が明けたら数字は動かなくなる（final: true。データ自体がその年で絞られているため）
 *
 * 元データ:
 *   - 配信・動画: アーカイブのスナップショット（services/archive-snapshot.js。nassy の全公開動画）
 *     配信日は stream_date_jst（JST）。kind = live_archive が配信、upload が動画
 *   - X・ツイキャス・Fanbox など: 通知の記録（notifications。記念日・テスト等は除く = notification-stats と同じ）
 *   - 流行語: アーカイブのスナップショットの buzzwords（年別。nassy が字幕から作る）
 *   - 通知を受け取っている端末数: subscriber_daily（その年の最後の日の値）
 *
 * 個人を特定する情報は含めない（集計した数と、公開されている動画のタイトル・URL だけ）。
 */

const { EXCLUDE_SQL } = require("./notification-stats");

const CACHE_TTL_MS = 10 * 60 * 1000;
const MIN_YEAR = 2021; // アーカイブの最も古い年
const TOP_N = 5;

function all(db, sql, params = []) {
  return new Promise((resolve, reject) => db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || []))));
}

/** JST の今日 "YYYY-MM-DD"（サーバーの TZ に依存しない） */
function jstToday(now = new Date()) {
  return new Date(now.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

/** 動画 1 本 → 表示に使う最小限の形 */
function brief(v) {
  return {
    video_id: v.video_id,
    title: v.title || "",
    date: v.stream_date_jst || null,
    sec: Number(v.duration_sec) || 0,
    views: Number(v.view_count) || 0,
    likes: Number(v.like_count) || 0,
    url: v.url || (v.video_id ? `https://www.youtube.com/watch?v=${v.video_id}` : null),
  };
}

function topCounts(values, n = TOP_N) {
  const m = new Map();
  for (const v of values) if (v) m.set(v, (m.get(v) || 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]), "ja")).slice(0, n)
    .map(([name, count]) => ({ name, count }));
}

/** その年の動画だけから配信・動画のまとめを作る（純粋関数） */
function summarizeVideos(videos, year) {
  const ys = String(year);
  const inYear = (Array.isArray(videos) ? videos : []).filter((v) => String(v && v.stream_date_jst || "").startsWith(ys));
  const lives = inYear.filter((v) => v.kind === "live_archive");
  const uploads = inYear.filter((v) => v.kind !== "live_archive");

  const totalSec = lives.reduce((a, v) => a + (Number(v.duration_sec) || 0), 0);
  const monthly = Array.from({ length: 12 }, (_, i) => ({ month: i + 1, count: 0, sec: 0 }));
  const byDow = new Array(7).fill(0);
  const byHour = new Array(24).fill(0);
  for (const v of lives) {
    const mm = Number(String(v.stream_date_jst).slice(5, 7));
    if (mm >= 1 && mm <= 12) {
      monthly[mm - 1].count++;
      monthly[mm - 1].sec += Number(v.duration_sec) || 0;
    }
    const d = String(v.stream_date_jst);
    const dow = new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10))).getUTCDay();
    if (dow >= 0) byDow[dow]++;
    const h = Number(String(v.stream_at_jst || "").slice(11, 13));
    if (Number.isInteger(h) && h >= 0 && h < 24 && /\d{2}:\d{2}/.test(String(v.stream_at_jst || ""))) byHour[h]++;
  }

  // カテゴリは配信の性格を表すものだけ（「お知らせ」「待機」「未分類」は数えない）
  const SKIP_CAT = new Set(["お知らせ", "待機", "未分類"]);
  const categories = topCounts(lives.flatMap((v) => (Array.isArray(v.categories) ? v.categories : []).filter((c) => !SKIP_CAT.has(c))), 8);
  const games = topCounts(lives.map((v) => v.game_title), TOP_N);
  const collaborators = topCounts(lives.flatMap((v) => (Array.isArray(v.collaborators) ? v.collaborators : []).map((c) => (typeof c === "string" ? c : c && c.name))), TOP_N);

  const byViews = [...lives].sort((a, b) => (Number(b.view_count) || 0) - (Number(a.view_count) || 0));
  const longest = lives.reduce((a, v) => ((Number(v.duration_sec) || 0) > (Number(a && a.duration_sec) || 0) ? v : a), null);
  const dates = [...new Set(lives.map((v) => v.stream_date_jst))].sort();

  return {
    streams: {
      count: lives.length,
      days: dates.length,
      totalSec,
      avgSec: lives.length ? Math.round(totalSec / lives.length) : 0,
      totalViews: lives.reduce((a, v) => a + (Number(v.view_count) || 0), 0),
      totalLikes: lives.reduce((a, v) => a + (Number(v.like_count) || 0), 0),
      membersOnly: lives.filter((v) => v.availability === "members_only").length,
      first: dates[0] || null,
      last: dates[dates.length - 1] || null,
      longest: longest ? brief(longest) : null,
      topViewed: byViews.slice(0, 3).filter((v) => Number(v.view_count) > 0).map(brief),
      monthly,
      byDow,
      byHour,
      categories,
      games,
      collaborators,
    },
    uploads: {
      count: uploads.length,
      shorts: uploads.filter((v) => Array.isArray(v.categories) && v.categories.includes("Shorts")).length,
    },
  };
}

/** 流行語（スナップショットの年別データ）→ 上位 10 語 */
function summarizeBuzzwords(buzzwords, year) {
  const y = buzzwords && buzzwords[String(year)];
  const list = y && Array.isArray(y.buzzwords) ? y.buzzwords : [];
  return list.slice(0, 10).map((b) => ({ word: String(b.word || ""), count: Number(b.count) || 0 })).filter((b) => b.word);
}

/** 通知の記録 → プラットフォームごとの数（その年・JST） */
async function countPosts(db, year) {
  const rows = await all(db,
    `SELECT COALESCE(NULLIF(TRIM(platform), ''), 'unknown') AS platform, COUNT(*) AS n FROM notifications
     WHERE ${EXCLUDE_SQL} AND created_at >= datetime(?, '-9 hours') AND created_at < datetime(?, '-9 hours')
     GROUP BY 1`,
    [`${year}-01-01 00:00:00`, `${year + 1}-01-01 00:00:00`]);
  const by = Object.fromEntries(rows.map((r) => [r.platform, Number(r.n) || 0]));
  return {
    x: by.twitterMain || 0,
    xSub: by.twitterSub || 0,
    twitcasting: by.twitcasting || 0,
    twitch: by.twitch || 0,
    fanbox: by.fanbox || 0,
    bilibili: by.bilibili || 0,
    total: rows.reduce((a, r) => a + (Number(r.n) || 0), 0),
  };
}

/** その年の最後の日（または今日）時点の、通知を受け取っている端末数 */
async function subscribersAt(db, year) {
  try {
    const rows = await all(db,
      "SELECT day, web_push, android FROM subscriber_daily WHERE day <= ? ORDER BY day DESC LIMIT 1", [`${year}-12-31`]);
    const r = rows[0];
    if (!r || !String(r.day).startsWith(String(year))) return null;
    return { day: r.day, count: (Number(r.web_push) || 0) + (Number(r.android) || 0) };
  } catch (_) {
    return null; // 表がまだ無い環境
  }
}

/**
 * 1 年のまとめを組み立てる。
 * @param {any} db
 * @param {number} year
 * @param {{videos?:any[], buzzwords?:any, now?:Date}} src
 */
async function buildRecap(db, year, src = {}) {
  const now = src.now || new Date();
  const today = jstToday(now);
  const final = today > `${year}-12-31`;
  const v = summarizeVideos(src.videos, year);
  const [posts, subscribers] = await Promise.all([
    db ? countPosts(db, year) : null,
    db ? subscribersAt(db, year) : null,
  ]);
  return {
    year,
    final,
    rangeStart: `${year}-01-01`,
    rangeEnd: final ? `${year}-12-31` : today,
    generatedAt: now.toISOString(),
    ...v,
    posts,
    buzzwords: summarizeBuzzwords(src.buzzwords, year),
    subscribers,
  };
}

/** まとめを作れる年（アーカイブの最も古い年〜今年） */
function availableYears(now = new Date()) {
  const cur = Number(jstToday(now).slice(0, 4));
  const out = [];
  for (let y = cur; y >= MIN_YEAR; y--) out.push(y);
  return out;
}

const cache = new Map(); // year -> { at, key, data }

/**
 * キャッシュ付きで返す（アーカイブのスナップショットが更新されたら作り直す）。
 * @param {any} db @param {number} year @param {{getSnapshot?:() => any, now?:Date}} [opt]
 */
async function getRecap(db, year, opt = {}) {
  const snap = (opt.getSnapshot || (() => require("./archive-snapshot").getArchiveSnapshot()))() || {};
  const key = String(snap.generatedAt || "");
  const hit = cache.get(year);
  const nowMs = (opt.now || new Date()).getTime();
  if (hit && hit.key === key && (hit.data.final || nowMs - hit.at < CACHE_TTL_MS)) return hit.data;
  const data = await buildRecap(db, year, { videos: snap.videos, buzzwords: snap.buzzwords, now: opt.now });
  data.availableYears = availableYears(opt.now);
  cache.set(year, { at: nowMs, key, data });
  return data;
}

function _clearCache() { cache.clear(); }

module.exports = { buildRecap, getRecap, summarizeVideos, summarizeBuzzwords, availableYears, jstToday, _clearCache, MIN_YEAR };
