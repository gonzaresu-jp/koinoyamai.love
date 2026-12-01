"use strict";
/**
 * services/web-vitals.js — 実際の利用者の表示速度（Core Web Vitals）の自前集計
 *
 * 各ページの visit-beacon.js が、ページを離れるときに 1 回だけ POST /api/vitals へ送る。
 *   LCP（メインが表示されるまで）/ INP（操作への反応）/ CLS（表示のずれ）/ FCP / TTFB
 * Lighthouse の数値は「遅い 4G・遅い CPU」を想定した計算値で、実際の体感とずれるため、
 * 評価基準（docs/EVALUATION-CRITERIA.md カテゴリ 4）はこの実測の 75 パーセンタイルを主に使う。
 *
 * プライバシー（訪問者統計と同じ方針。services/visitor-stats.js の先頭コメント参照）:
 *   - IP・User-Agent・Cookie は保存しない。残すのは「日 × ページ × 端末 × 指標 × 値の区間」の件数だけ。
 *   - 水増し対策の「同じ IP からの件数」は、日ごとの乱数で作るハッシュでメモリにだけ数える（DB に書かない）。
 *   - ページは既知のページだけ（それ以外は「その他」）。種類が無限に増えない。
 *
 * 75 パーセンタイルは、値を区間（ヒストグラム）に丸めて数え、区間の上端で近似する
 * （生の値を 1 件ずつ持たないため。誤差は区間の幅: 1 秒未満なら 50ms）。
 */

// @ts-check
const crypto = require("crypto");
const { classifyUa, isBot, dayOf, addDays } = require("./visitor-stats");

/** Google の判定基準（良好の上限・不良の下限）。cls は 1000 倍した整数で持つ */
const THRESHOLDS = {
  lcp: [2500, 4000],
  inp: [200, 500],
  cls: [100, 250],
  fcp: [1800, 3000],
  ttfb: [800, 1800],
};
const METRICS = Object.keys(THRESHOLDS);
/** 受け付ける値の上限（これを超える値は計測の誤り・改ざんとして捨てる） */
const MAX_VALUE = { lcp: 60000, inp: 30000, cls: 10000, fcp: 60000, ttfb: 60000 };
const KNOWN_PATHS = new Set([
  "/", "/archive/", "/info/", "/logs/", "/guide/", "/status/", "/download/",
  "/twitter-media/", "/wiki/", "/future/", "/wave/",
]);
const MAX_PER_IP_PER_DAY = 200; // 同じ IP から 1 日に受け付ける件数（1 ページビュー 1 件なので普通は届かない）
const MAX_IPS_PER_DAY = 200000;   // メモリに持つ IP ハッシュの上限
const RETENTION_DAYS = 400;

/** 値を区間に丸める（区間の上端を返す）。ms の指標と、cls（×1000）で刻みを変える */
function bucketOf(metric, v) {
  if (metric === "cls") {
    if (v <= 0) return 0;
    if (v < 300) return Math.ceil(v / 5) * 5;
    if (v < 2000) return Math.ceil(v / 50) * 50;
    return 2000;
  }
  if (v <= 0) return 0;
  if (v < 1000) return Math.ceil(v / 50) * 50;
  if (v < 5000) return Math.ceil(v / 100) * 100;
  if (v < 20000) return Math.ceil(v / 500) * 500;
  return 20000;
}

/** ページのパス → 集計用のキー（既知のページ以外は「その他」） */
function pageKey(p) {
  const s = typeof p === "string" ? p : "";
  if (s === "" || s === "/" || s === "/index.html") return "/";
  const m = s.match(/^\/([a-z0-9][a-z0-9_-]{0,31})(?:[/.]|$)/i);
  const k = m ? `/${m[1].toLowerCase().replace(/\.html$/, "")}/` : "";
  return KNOWN_PATHS.has(k) ? k : "その他";
}

function createTables(db) {
  db.run(`CREATE TABLE IF NOT EXISTS vitals_daily (
    day TEXT NOT NULL, path TEXT NOT NULL, device TEXT NOT NULL, metric TEXT NOT NULL,
    bucket INTEGER NOT NULL, n INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, path, device, metric, bucket)
  ) WITHOUT ROWID`, (err) => { if (err) console.error("[web-vitals] create err:", err.message); });
}

/** @type {{day:string, salt:Buffer, perIp:Map<string, number>} | null} */
let state = null;
function stateFor(day) {
  if (!state || state.day !== day) state = { day, salt: crypto.randomBytes(32), perIp: new Map() };
  return state;
}
function _resetState() { state = null; }

function run(db, sql, params) {
  return new Promise((resolve, reject) => db.run(sql, params, (err) => (err ? reject(err) : resolve())));
}
function all(db, sql, params) {
  return new Promise((resolve, reject) => db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || []))));
}

let lastPrune = 0;

/**
 * 1 ページビュー分を記録する。戻り値は結果の種類（テスト・ログ用）
 * @param {any} db
 * @param {{ip:string, ua:string, path:unknown, touch?:boolean, values:Record<string, unknown>, now?:Date}} v
 */
async function recordVitals(db, v) {
  if (isBot(v.ua)) return "bot";
  const day = dayOf(v.now || new Date());
  const st = stateFor(day);
  const ipKey = crypto.createHmac("sha256", st.salt).update(`vitals\n${v.ip}`).digest("hex").slice(0, 32);
  const count = st.perIp.get(ipKey) || 0;
  if (count >= MAX_PER_IP_PER_DAY || (count === 0 && st.perIp.size >= MAX_IPS_PER_DAY)) return "capped";

  /** @type {[string, number][]} */
  const rows = [];
  for (const m of METRICS) {
    const raw = v.values ? v.values[m] : undefined;
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > MAX_VALUE[m]) continue;
    rows.push([m, bucketOf(m, raw)]);
  }
  if (!rows.length) return "empty";
  st.perIp.set(ipKey, count + 1);

  const device = classifyUa(v.ua, { touch: !!v.touch }).device;
  const path = pageKey(v.path);
  for (const [m, b] of rows) {
    await run(db,
      "INSERT INTO vitals_daily (day, path, device, metric, bucket, n) VALUES (?, ?, ?, ?, ?, 1) " +
      "ON CONFLICT(day, path, device, metric, bucket) DO UPDATE SET n = n + 1",
      [day, path, device, m, b]);
  }
  const nowMs = (v.now || new Date()).getTime();
  if (nowMs - lastPrune > 24 * 3600 * 1000) {
    lastPrune = nowMs;
    run(db, "DELETE FROM vitals_daily WHERE day < ?", [addDays(day, -RETENTION_DAYS)]).catch(() => {});
  }
  return "ok";
}

/** 区間ごとの件数 → 75 パーセンタイル（区間の上端） @param {{bucket:number, n:number}[]} hist */
function p75(hist) {
  const total = hist.reduce((a, h) => a + h.n, 0);
  if (!total) return null;
  const sorted = [...hist].sort((a, b) => a.bucket - b.bucket);
  const need = Math.ceil(total * 0.75);
  let acc = 0;
  for (const h of sorted) {
    acc += h.n;
    if (acc >= need) return h.bucket;
  }
  return sorted[sorted.length - 1].bucket;
}

function rating(metric, value) {
  if (value == null) return null;
  const [good, poor] = THRESHOLDS[metric];
  return value <= good ? "good" : value <= poor ? "needs-improvement" : "poor";
}

/**
 * 期間の 75 パーセンタイル（ページ × 端末、と「全ページ」× 端末）と、日別の推移（全ページ × 端末の LCP / INP / CLS）
 * @param {any} db @param {{days?:number, now?:Date}} [opt]
 */
async function getVitalsStats(db, opt = {}) {
  const days = Math.min(365, Math.max(1, Math.floor(Number(opt.days) || 30)));
  const to = dayOf(opt.now || new Date());
  const from = addDays(to, -(days - 1));
  const rows = await all(db,
    "SELECT day, path, device, metric, bucket, n FROM vitals_daily WHERE day BETWEEN ? AND ?", [from, to]);

  /** @type {Map<string, Map<string, {bucket:number, n:number}[]>>} key → metric → hist */
  const groups = new Map();
  /** @type {Map<string, Map<string, Map<string, {bucket:number, n:number}[]>>>} device → day → metric → hist */
  const daily = new Map();
  const add = (map, key, metric, bucket, n) => {
    if (!map.has(key)) map.set(key, new Map());
    const g = map.get(key);
    if (!g.has(metric)) g.set(metric, []);
    g.get(metric).push({ bucket, n });
  };
  for (const r of rows) {
    const b = Number(r.bucket), n = Number(r.n);
    add(groups, `${r.path}\t${r.device}`, r.metric, b, n);
    add(groups, `*\t${r.device}`, r.metric, b, n);
    if (!daily.has(r.device)) daily.set(r.device, new Map());
    add(daily.get(r.device), r.day, r.metric, b, n);
  }

  const summarize = (byMetric) => {
    const out = { n: 0 };
    for (const m of METRICS) {
      const hist = byMetric.get(m) || [];
      const value = p75(hist);
      out[m] = { p75: value, rating: rating(m, value), n: hist.reduce((a, h) => a + h.n, 0) };
      // 件数は「どれかの指標が取れたページビュー」の目安として、指標ごとの件数の最大を使う
      out.n = Math.max(out.n, out[m].n);
    }
    return out;
  };

  const items = [];
  for (const [key, byMetric] of groups) {
    const [path, device] = key.split("\t");
    items.push({ path: path === "*" ? null : path, device, ...summarize(byMetric) });
  }
  const DEVICE_ORDER = ["スマホ", "タブレット", "PC"];
  items.sort((a, b) =>
    (a.path === null ? -1 : 0) - (b.path === null ? -1 : 0)
    || b.n - a.n
    || DEVICE_ORDER.indexOf(a.device) - DEVICE_ORDER.indexOf(b.device));

  const trend = {};
  for (const [device, byDay] of daily) {
    trend[device] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const g = byDay.get(d);
      trend[device].push({
        day: d,
        lcp: g ? p75(g.get("lcp") || []) : null,
        inp: g ? p75(g.get("inp") || []) : null,
        cls: g ? p75(g.get("cls") || []) : null,
      });
    }
  }
  return { range: { from, to, days }, thresholds: THRESHOLDS, items, trend };
}

module.exports = {
  createTables,
  recordVitals,
  getVitalsStats,
  _resetState,
  // テスト用
  bucketOf,
  pageKey,
  p75,
  rating,
  THRESHOLDS,
};
