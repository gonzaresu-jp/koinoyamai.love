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
 *     日ごとの通知の数（notifyDaily）は通知量のヒートマップに使う
 *   - 流行語: アーカイブのスナップショットの buzzwords（年別。nassy が字幕から作る）
 *   ※ 通知を受け取っている端末数（subscriber_daily）は管理画面限定の数字なので、この公開 API には入れない
 *
 * 個人を特定する情報は含めない（集計した数と、公開されている動画のタイトル・URL だけ）。
 */

const { EXCLUDE_SQL } = require("./notification-stats");

const CACHE_TTL_MS = 10 * 60 * 1000;
const MIN_YEAR = 2021; // アーカイブの最も古い年
const TOP_N = 5;
const GAMES_N = 50; // 遊んだゲームは全部出す（上限は念のため）
// 同じゲームの別名（上流のゲーム名は配信タイトルから取るので略称がまざる）
const GAME_ALIASES = { "トモコレ": "トモダチコレクション" };
const BUZZ_N = 40; // 流行語の数（スナップショットには年ごとに最大 100 語ある）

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
    // 上流の URL は https:// のものだけ使う（javascript: などは捨てて動画 ID から作り直す）
    url: /^https:\/\//.test(String(v.url || "")) ? v.url : (/^[A-Za-z0-9_-]{11}$/.test(String(v.video_id || "")) ? `https://www.youtube.com/watch?v=${v.video_id}` : null),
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
  const games = topCounts(lives.map((v) => GAME_ALIASES[v.game_title] || v.game_title), GAMES_N);
  const collaborators = topCounts(lives.flatMap((v) => (Array.isArray(v.collaborators) ? v.collaborators : []).map((c) => (typeof c === "string" ? c : c && c.name))), TOP_N);

  const byViews = [...lives].sort((a, b) => (Number(b.view_count) || 0) - (Number(a.view_count) || 0));
  const longest = lives.reduce((a, v) => ((Number(v.duration_sec) || 0) > (Number(a && a.duration_sec) || 0) ? v : a), null);
  const dates = [...new Set(lives.map((v) => v.stream_date_jst))].sort();
  // コラボ配信: 上流の collaborators は付いていない配信が多いので、カテゴリ「コラボ」の配信も数える（日付順）
  const collabNames = (v) => (Array.isArray(v.collaborators) ? v.collaborators : []).map((c) => (typeof c === "string" ? c : c && c.name)).filter(Boolean);
  const collabStreams = lives
    .filter((v) => (Array.isArray(v.categories) && v.categories.includes("コラボ")) || collabNames(v).length)
    .sort((a, b) => String(a.stream_at_jst || a.stream_date_jst).localeCompare(String(b.stream_at_jst || b.stream_date_jst)))
    .map((v) => ({ ...brief(v), with: collabNames(v) }));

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
      collabStreams,
    },
    uploads: {
      count: uploads.length,
      shorts: uploads.filter((v) => Array.isArray(v.categories) && v.categories.includes("Shorts")).length,
    },
  };
}

/**
 * 流行語（スナップショットの年別データ）→ 上位 BUZZ_N 語。
 * nassy が付ける examples（その言葉が出てきた配信）は 3 本まで、URL は https だけにして配信日を足す。
 * @param {any} buzzwords @param {number} year @param {any[]} [videos] 配信日を引くための動画一覧
 */
function summarizeBuzzwords(buzzwords, year, videos) {
  const y = buzzwords && buzzwords[String(year)];
  const list = y && Array.isArray(y.buzzwords) ? y.buzzwords : [];
  const byId = new Map((Array.isArray(videos) ? videos : []).filter((v) => v && v.video_id).map((v) => [v.video_id, v]));
  return list.slice(0, BUZZ_N).map((b) => ({
    word: String(b.word || ""),
    count: Number(b.count) || 0,
    videos: (Array.isArray(b.examples) ? b.examples : []).slice(0, 3)
      .map((e) => {
        const known = byId.get(e && e.video_id);
        const x = brief({ ...(known || {}), ...e });
        return { video_id: x.video_id, title: x.title || (known && known.title) || "", date: known ? known.stream_date_jst || null : null, url: x.url };
      })
      .filter((x) => x.url),
  })).filter((b) => b.word);
}

/** 通知の記録 → プラットフォームごとの数（その年・JST） */
async function platformRows(db, year) {
  return all(db,
    `SELECT COALESCE(NULLIF(TRIM(platform), ''), 'unknown') AS platform, COUNT(*) AS n FROM notifications
     WHERE ${EXCLUDE_SQL} AND created_at >= datetime(?, '-9 hours') AND created_at < datetime(?, '-9 hours')
     GROUP BY 1`,
    [`${year}-01-01 00:00:00`, `${year + 1}-01-01 00:00:00`]);
}
function postsFrom(rows) {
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

/** 通知の記録 → 曜日 × 時（JST）ごとの数（いちばん多い曜日・時間帯を出すため） */
async function countDowHour(db, year) {
  return all(db,
    `SELECT CAST(strftime('%w', created_at, '+9 hours') AS INTEGER) AS dow, CAST(strftime('%H', created_at, '+9 hours') AS INTEGER) AS h, COUNT(*) AS n
     FROM notifications
     WHERE ${EXCLUDE_SQL} AND created_at >= datetime(?, '-9 hours') AND created_at < datetime(?, '-9 hours')
     GROUP BY 1, 2`,
    [`${year}-01-01 00:00:00`, `${year + 1}-01-01 00:00:00`]);
}

// 通知の種別（通知の統計ページ webui/js/notification-stats.js と同じまとめ方・表示名）
const NOTIFY_TYPE_LABEL = {
  twitcasting: "ツイキャス", youtube: "YouTube", "youtube-community": "YTコミュニティ",
  "twitter-main": "X（メイン）", "twitter-sub": "X（サブ）", fanbox: "FANBOX", twitch: "Twitch",
  bilibili: "bilibili", schedule: "スケジュール", gipt: "GIPT", unknown: "その他",
};
function notifyType(platform) {
  const s = String(platform || "").toLowerCase().trim();
  if (!s) return "unknown";
  if (s.includes("twitcasting") || s.startsWith("c:")) return "twitcasting";
  if ((s.includes("youtube") && s.includes("community")) || s.includes("ytcommunity")) return "youtube-community";
  if (s.includes("youtube")) return "youtube";
  if (s.includes("fanbox") || s.includes("pixiv")) return "fanbox";
  if (s.includes("twitter") || s.includes("x.com")) return (s.includes("koinoyamai17") || s.includes("sub")) ? "twitter-sub" : "twitter-main";
  if (s.includes("schedule") || s.includes("スケジュール")) return "schedule";
  if (s.includes("gipt")) return "gipt";
  if (s.includes("twitch")) return "twitch";
  if (s.includes("bilibili")) return "bilibili";
  return "unknown";
}

const DAY_MS = 86400000;
const dayNum = (d) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / DAY_MS;

/**
 * 通知の 1 年のまとめ（純粋関数）。通知の記録が無い年は null。
 * @param {{date:string,count:number}[]} daily 日ごとの数（日付順）
 * @param {{platform:string,n:number}[]} platformRows プラットフォームごとの数
 * @param {{dow:number,h:number,n:number}[]} dowHourRows 曜日 × 時ごとの数
 * @param {string} rangeStart @param {string} rangeEnd 集計の期間（1 日平均の分母。年の途中は今日まで）
 */
function summarizeNotify(daily, platformRows, dowHourRows, rangeStart, rangeEnd) {
  const days = Array.isArray(daily) ? daily.filter((d) => d && d.count > 0) : [];
  if (!days.length) return null;
  const total = days.reduce((a, d) => a + d.count, 0);
  // いちばん多い日（同数なら早い日）
  const maxDay = days.reduce((a, d) => (d.count > a.count ? d : a), days[0]);
  // 最長の連続日数（通知が 1 件以上あった日が続いた長さ。同じ長さなら早いほう）
  let best = { days: 1, from: days[0].date, to: days[0].date };
  let cur = { days: 1, from: days[0].date };
  for (let i = 1; i < days.length; i++) {
    if (dayNum(days[i].date) - dayNum(days[i - 1].date) === 1) cur.days++;
    else cur = { days: 1, from: days[i].date };
    if (cur.days > best.days) best = { days: cur.days, from: cur.from, to: days[i].date };
  }
  // 種別ごと（表記ゆれをまとめてから多い順）
  const byType = new Map();
  for (const r of Array.isArray(platformRows) ? platformRows : []) {
    const k = notifyType(r.platform);
    byType.set(k, (byType.get(k) || 0) + (Number(r.n) || 0));
  }
  const topTypeEntry = [...byType].filter(([k]) => k !== "unknown").sort((a, b) => b[1] - a[1])[0];
  // 曜日・時間帯
  const byDow = new Array(7).fill(0);
  const byHour = new Array(24).fill(0);
  for (const r of Array.isArray(dowHourRows) ? dowHourRows : []) {
    const dow = Number(r.dow), h = Number(r.h), n = Number(r.n) || 0;
    if (dow >= 0 && dow < 7) byDow[dow] += n;
    if (h >= 0 && h < 24) byHour[h] += n;
  }
  const argmax = (arr) => arr.reduce((bi, v, i) => (v > arr[bi] ? i : bi), 0);
  const elapsed = Math.max(1, dayNum(rangeEnd) - dayNum(rangeStart) + 1);
  const topDow = argmax(byDow), topHour = argmax(byHour);
  return {
    total,
    days: days.length,
    perDay: Math.round((total / elapsed) * 100) / 100,
    longestStreak: best,
    maxDay: { date: maxDay.date, count: maxDay.count },
    topType: topTypeEntry ? { key: topTypeEntry[0], label: NOTIFY_TYPE_LABEL[topTypeEntry[0]] || topTypeEntry[0], count: topTypeEntry[1] } : null,
    topDow: byDow[topDow] ? { dow: topDow, count: byDow[topDow] } : null,
    topHour: byHour[topHour] ? { hour: topHour, count: byHour[topHour] } : null,
  };
}

/** 通知の記録 → 日ごとの数（その年・JST。ヒートマップ用）。通知の無い日は入れない */
async function countDaily(db, year) {
  const rows = await all(db,
    `SELECT date(created_at, '+9 hours') AS d, COUNT(*) AS n FROM notifications
     WHERE ${EXCLUDE_SQL} AND created_at >= datetime(?, '-9 hours') AND created_at < datetime(?, '-9 hours')
     GROUP BY 1 ORDER BY 1`,
    [`${year}-01-01 00:00:00`, `${year + 1}-01-01 00:00:00`]);
  return rows
    .filter((r) => /^\d{4}-\d{2}-\d{2}$/.test(String(r.d || "")) && String(r.d).startsWith(String(year)))
    .map((r) => ({ date: r.d, count: Number(r.n) || 0 }));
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
  const [platRows, notifyDaily, dowHour] = db
    ? await Promise.all([platformRows(db, year), countDaily(db, year), countDowHour(db, year)])
    : [null, null, null];
  const posts = platRows ? postsFrom(platRows) : null;
  const rangeEnd = final ? `${year}-12-31` : today;
  return {
    year,
    final,
    rangeStart: `${year}-01-01`,
    rangeEnd,
    generatedAt: now.toISOString(),
    ...v,
    posts,
    notifyDaily,
    notify: notifyDaily ? summarizeNotify(notifyDaily, platRows, dowHour, `${year}-01-01`, rangeEnd) : null,
    buzzwords: summarizeBuzzwords(src.buzzwords, year, src.videos),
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
const inflight = new Map(); // year -> Promise（キャッシュが切れた瞬間の同時アクセスを 1 回の集計にまとめる）

/**
 * キャッシュ付きで返す。10 分たつか、アーカイブのスナップショットが更新されたら作り直す。
 * 年が明けた後も再生数・高評価・流行語はスナップショットの更新で少しずつ動くので、確定した年も同じ扱い。
 * @param {any} db @param {number} year @param {{getSnapshot?:() => any, now?:Date}} [opt]
 */
async function getRecap(db, year, opt = {}) {
  const snap = (opt.getSnapshot || (() => require("./archive-snapshot").getArchiveSnapshot()))() || {};
  const key = String(snap.generatedAt || "");
  const nowMs = (opt.now || new Date()).getTime();
  const hit = cache.get(year);
  let data;
  if (hit && hit.key === key && nowMs - hit.at < CACHE_TTL_MS) {
    data = hit.data;
  } else {
    if (!inflight.has(year)) {
      const p = buildRecap(db, year, { videos: snap.videos, buzzwords: snap.buzzwords, now: opt.now })
        .then((d) => { cache.set(year, { at: nowMs, key, data: d }); return d; })
        .finally(() => inflight.delete(year));
      inflight.set(year, p);
    }
    data = await inflight.get(year);
  }
  // 選べる年は毎回その時点で作る（年明け直後に前の年のページへ新しい年が出ない、を防ぐ）
  return { ...data, availableYears: availableYears(opt.now) };
}

function _clearCache() { cache.clear(); inflight.clear(); }

module.exports = { summarizeNotify, notifyType, GAMES_N, GAME_ALIASES, BUZZ_N, buildRecap, getRecap, summarizeVideos, summarizeBuzzwords, availableYears, jstToday, _clearCache, MIN_YEAR };
