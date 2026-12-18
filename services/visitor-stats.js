"use strict";
/**
 * services/visitor-stats.js — サイト訪問者の自前集計（管理画面の「訪問者統計」）
 *
 * 方針（プライバシー優先・2026-11-30）:
 *   - IP アドレス・User-Agent そのものは保存しない。Cookie も使わない。
 *   - その日のユニーク判定にだけ「日ごとに作り直す乱数（salt）」で IP+UA を HMAC したハッシュを使う。
 *     salt と既訪問ハッシュは**プロセスのメモリにだけ**置き、DB には書かない（DB のバックアップから
 *     salt とハッシュがそろって IP を総当たりで逆算・照合されるのを防ぐ。独立レビューの指摘・2026-11-30）。
 *     日付が変わるか再起動すると消える。再起動した日はユニークが少し重複して数えられるが許容する。
 *     （同じ人でも日が変われば別人扱い。期間のユニーク数は「日ごとのユニークの合計」になる）
 *   - 水増し対策: /api/visit 専用のレート制限（routes 側）に加え、同じ IP からの「新しい人」と
 *     「新しい内訳の種類」の数に 1 日の上限を設ける（UA を変えるだけで別人になれるため）。
 *   - 残すのは日別の集計値だけ（国・端末・OS・ブラウザ・表示形態・流入元のドメイン・ページ）。
 *   - 国は Cloudflare が付ける CF-IPCountry ヘッダ（IP を外部へ問い合わせない）。
 *   - ボットらしい UA は数えない。ブラウザの「追跡拒否（GPC / DNT）」は送信側（visit-beacon.js）で尊重する。
 *
 * 購読者数:
 *   - Web Push（subscriptions）と Android アプリ（android_devices）の件数を毎時、その日の値として保存する。
 *   - 初回だけ、今ある購読の created_at から過去分を推定して埋める（解除された購読は数えられないため estimated=1）。
 */

// @ts-check
const crypto = require("crypto");

const MAX_KEYS_PER_DIM = 200; // 1 日・1 項目あたりの種類の上限（流入元ドメインなどの無限増加を防ぐ）
const MAX_PV_PER_VISITOR = 300; // 1 人・1 日あたりのページビュー上限（連打による水増し防止）
const MAX_NEW_VISITORS_PER_IP = 20; // 同じ IP からの 1 日の新規ユニーク上限（家庭・学校の NAT を考えて少し余裕）
const MAX_NEW_KEYS_PER_IP = 10; // 同じ IP が 1 日に登録できる新しい内訳の種類の上限（流入元スパム対策）
const MAX_SEEN_PER_DAY = 500000; // メモリに持つ既訪問ハッシュの上限（超えたら新規を数えない）
const BACKFILL_MAX_DAYS = 365;
const SNAPSHOT_INTERVAL_MS = 60 * 60 * 1000;

const BOT_RE = /bot|crawl|spider|slurp|headless|lighthouse|pagespeed|preview|facebookexternalhit|embedly|curl|wget|python|go-http|java\/|okhttp|axios|node-fetch|httpclient|monitor|uptime/i;

const JST_OFFSET_MS = 9 * 3600 * 1000; // 日本は夏時間が無いので固定でよい

/** JST の YYYY-MM-DD（サーバーや CI の TZ 設定に依存させない） */
function dayOf(date = new Date()) {
  const d = new Date(new Date(date).getTime() + JST_OFFSET_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

/** @param {string} day @param {number} delta */
function addDays(day, delta) {
  const [y, m, d] = day.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + delta));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(t.getUTCDate()).padStart(2, "0")}`;
}

/** @param {unknown} v */
function head(v) {
  return Array.isArray(v) ? String(v[0] ?? "") : typeof v === "string" ? v : "";
}

/**
 * 実クライアントの IP（ハッシュの材料にだけ使い、保存しない）。
 * API は loopback にしか bind しておらず、前段（cloudflared → nginx）経由では
 * Cloudflare が上書きする CF-Connecting-IP を優先する。
 * @param {any} req
 */
function clientIp(req) {
  const peer = String(req.socket?.remoteAddress || "");
  const viaProxy = peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
  if (viaProxy) {
    const cf = head(req.headers["cf-connecting-ip"]).trim();
    if (cf) return cf;
    const xff = head(req.headers["x-forwarded-for"]).split(",").map((s) => s.trim()).filter(Boolean);
    if (xff.length) return xff[xff.length - 1];
  }
  return peer || "unknown";
}

/**
 * User-Agent から端末・OS・ブラウザの大分類を出す（UA 自体は保存しない）。
 * @param {string} ua
 * @param {{ touch?: boolean }} [hint] iPadOS の Safari は Mac と同じ UA なので、タッチ対応ならタブレット扱い
 */
function classifyUa(ua, hint = {}) {
  const s = String(ua || "");
  let os = "その他";
  if (/iPhone|iPad|iPod/.test(s)) os = "iOS";
  else if (/Android/.test(s)) os = "Android";
  else if (/Windows/.test(s)) os = "Windows";
  else if (/CrOS/.test(s)) os = "ChromeOS";
  else if (/Mac OS X|Macintosh/.test(s)) os = hint.touch ? "iOS" : "macOS";
  else if (/Linux/.test(s)) os = "Linux";

  let device = "PC";
  if (/iPad|Tablet/.test(s) || (/Android/.test(s) && !/Mobile/.test(s)) || (/Macintosh/.test(s) && hint.touch)) device = "タブレット";
  else if (/Mobi|iPhone|iPod|Android/.test(s)) device = "スマホ";

  let browser = "その他";
  if (/\bLine\//i.test(s)) browser = "LINE";
  else if (/Twitter|TwitterAndroid/.test(s)) browser = "X アプリ";
  else if (/Discord/.test(s)) browser = "Discord";
  else if (/Instagram/.test(s)) browser = "Instagram";
  else if (/Edg(A|iOS)?\//.test(s)) browser = "Edge";
  else if (/OPR\/|Opera/.test(s)) browser = "Opera";
  else if (/SamsungBrowser/.test(s)) browser = "Samsung";
  else if (/Firefox\/|FxiOS/.test(s)) browser = "Firefox";
  else if (/Chrome\/|CriOS/.test(s)) browser = /; wv\)/.test(s) ? "アプリ内（Android WebView）" : "Chrome";
  else if (/Safari\//.test(s) && /Version\//.test(s)) browser = "Safari";
  else if (/AppleWebKit/.test(s) && /Mobile\//.test(s)) browser = "アプリ内（iOS WebView）";

  return { os, device, browser };
}

/** @param {string} ua */
function isBot(ua) {
  return !ua || BOT_RE.test(ua);
}

/** CF-IPCountry → ISO 2 文字（不明は "??"、Tor は "T1"） @param {any} req */
function countryOf(req) {
  const c = head(req.headers["cf-ipcountry"]).trim().toUpperCase();
  if (c === "T1") return "T1";
  return /^[A-Z]{2}$/.test(c) && c !== "XX" ? c : "??";
}

/**
 * ページのパスを集計用に丸める（/archive/xxx → /archive/）。未知・不正は "その他"。
 * @param {unknown} p
 */
function normalizePath(p) {
  const s = typeof p === "string" ? p : "";
  if (s === "" || s === "/" || s === "/index.html") return "/";
  const m = s.match(/^\/([a-z0-9][a-z0-9_-]{0,31})(?:[/.]|$)/i);
  return m ? `/${m[1].toLowerCase().replace(/\.html$/, "")}/` : "その他";
}

/**
 * 流入元（document.referrer）をドメインだけにする。サイト内の移動は null（数えない）。
 * @param {unknown} ref @param {string} selfHost
 */
function referrerOf(ref, selfHost) {
  const s = typeof ref === "string" ? ref.slice(0, 2048) : "";
  if (!s) return "（直接・不明）";
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "その他";
    const h = u.hostname.toLowerCase().replace(/^www\./, "");
    if (selfHost && (h === selfHost || h.endsWith("." + selfHost))) return null;
    if (/^(t\.co|x\.com|twitter\.com|mobile\.twitter\.com)$/.test(h)) return "x.com";
    if (/(^|\.)google\./.test(h)) return "google";
    return h.slice(0, 80);
  } catch {
    return "その他";
  }
}

// ---- DB ----

/** @param {any} db @param {string} sql @param {any[]} [params] @returns {Promise<{changes:number}>} */
function run(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) reject(err);
      else resolve({ changes: this && this.changes ? this.changes : 0 });
    });
  });
}

/** @param {any} db @param {string} sql @param {any[]} [params] @returns {Promise<any[]>} */
function all(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
  });
}

/** テーブル作成（services/database.js の initDatabase から呼ぶ） @param {any} db */
function createTables(db) {
  const log = (name) => (err) => { if (err) console.error(`[visitor-stats] ${name} err:`, err.message); };
  // salt・既訪問ハッシュは DB に置かない（メモリのみ。先頭コメント参照）
  db.run(`CREATE TABLE IF NOT EXISTS visit_daily (
    day TEXT PRIMARY KEY, uniques INTEGER NOT NULL DEFAULT 0, pageviews INTEGER NOT NULL DEFAULT 0
  )`, log("visit_daily"));
  db.run(`CREATE TABLE IF NOT EXISTS visit_dim_daily (
    day TEXT NOT NULL, dim TEXT NOT NULL, key TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, dim, key)
  ) WITHOUT ROWID`, log("visit_dim_daily"));
  db.run(`CREATE TABLE IF NOT EXISTS subscriber_daily (
    day TEXT PRIMARY KEY, web_push INTEGER NOT NULL DEFAULT 0, android INTEGER NOT NULL DEFAULT 0,
    estimated INTEGER NOT NULL DEFAULT 0, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`, log("subscriber_daily"));
}

/**
 * その日の状態（メモリのみ）。日付が変わったら丸ごと捨てる＝前日の salt とハッシュは残らない。
 * @typedef {object} DayState
 * @property {string} day
 * @property {Buffer} salt
 * @property {Map<string, number>} seen      訪問者ハッシュ → その日の PV
 * @property {Map<string, {visitors:number, keys:number}>} perIp  IP のハッシュ → 新規ユニーク数・新規キー数
 * @property {Map<string, Set<string>>} keys  項目 → その日に出た種類（上限判定用）
 * @property {Map<string, Promise<void>>} loaded 項目ごとの DB からの読み込み（再起動後も上限を保つ）
 */
/** @type {DayState | null} */
let state = null;

/** @param {string} day @returns {DayState} */
function stateFor(day) {
  if (!state || state.day !== day) {
    state = { day, salt: crypto.randomBytes(32), seen: new Map(), perIp: new Map(), keys: new Map(), loaded: new Map() };
  }
  return state;
}

/**
 * 項目の種類の集合（初回はその日の DB の既存キーを読み込む＝再起動で上限が広がらない）。
 * @param {any} db @param {DayState} st @param {string} dim
 */
async function keySet(db, st, dim) {
  let p = st.loaded.get(dim);
  if (!p) {
    p = all(db, "SELECT key FROM visit_dim_daily WHERE day = ? AND dim = ?", [st.day, dim]).then((rows) => {
      const set = st.keys.get(dim) || new Set();
      for (const r of rows) set.add(String(r.key));
      st.keys.set(dim, set);
    }).catch(() => { if (!st.keys.has(dim)) st.keys.set(dim, new Set()); });
    st.loaded.set(dim, p);
  }
  await p;
  return /** @type {Set<string>} */ (st.keys.get(dim));
}

/**
 * 項目の値を丸める。1 日の種類数の上限、または同じ IP が新しい種類を作りすぎたら "その他"。
 * @param {any} db @param {DayState} st @param {{visitors:number, keys:number}} ipq @param {string} dim @param {string} key
 */
async function capKey(db, st, ipq, dim, key) {
  const set = await keySet(db, st, dim);
  if (set.has(key)) return key;
  // 種類が無限にありうる項目（流入元・ページ）だけ、同じ IP からの新しい種類を制限する。
  // 国・端末・OS などは種類が少ないので制限しない（同じ回線の家族の端末が「その他」にならないように）
  const spammable = dim === "referrer" || dim === "path";
  if (set.size >= MAX_KEYS_PER_DIM || (spammable && ipq.keys >= MAX_NEW_KEYS_PER_IP)) return "その他";
  if (spammable) ipq.keys++;
  set.add(key);
  return key;
}

/** @param {any} db @param {DayState} st @param {{visitors:number, keys:number}} ipq @param {string} dim @param {string} key */
async function bumpDim(db, st, ipq, dim, key) {
  const k = await capKey(db, st, ipq, dim, key);
  return run(db,
    "INSERT INTO visit_dim_daily (day, dim, key, n) VALUES (?, ?, ?, 1) ON CONFLICT(day, dim, key) DO UPDATE SET n = n + 1",
    [st.day, dim, k]);
}

/**
 * 1 ページビューを記録する。
 * @param {any} db
 * @param {{ ip: string, ua: string, country: string, path: unknown, referrer: unknown, standalone?: boolean, touch?: boolean, selfHost?: string, now?: Date }} v
 * @returns {Promise<"bot"|"capped"|"new"|"repeat">}
 */
async function recordVisit(db, v) {
  if (isBot(v.ua)) return "bot";
  const st = stateFor(dayOf(v.now || new Date()));
  const ipKey = crypto.createHmac("sha256", st.salt).update(`ip
${v.ip}`).digest("hex").slice(0, 32);
  const vh = crypto.createHmac("sha256", st.salt).update(`v
${v.ip}
${v.ua}`).digest("hex").slice(0, 32);
  let ipq = st.perIp.get(ipKey);

  const pv = st.seen.get(vh);
  const isNew = pv == null;
  if (isNew) {
    if (!ipq) { ipq = { visitors: 0, keys: 0 }; st.perIp.set(ipKey, ipq); }
    // 同じ IP から UA を変えて「新しい人」を量産する水増しを止める。メモリの上限も守る
    if (ipq.visitors >= MAX_NEW_VISITORS_PER_IP || st.seen.size >= MAX_SEEN_PER_DAY) return "capped";
    ipq.visitors++;
    st.seen.set(vh, 1);
  } else {
    if (/** @type {number} */ (pv) >= MAX_PV_PER_VISITOR) return "capped";
    st.seen.set(vh, /** @type {number} */ (pv) + 1);
  }
  const q = ipq || { visitors: 0, keys: 0 };
  if (!ipq) st.perIp.set(ipKey, q);

  await run(db,
    "INSERT INTO visit_daily (day, uniques, pageviews) VALUES (?, ?, 1) ON CONFLICT(day) DO UPDATE SET uniques = uniques + excluded.uniques, pageviews = pageviews + 1",
    [st.day, isNew ? 1 : 0]);
  await bumpDim(db, st, q, "path", normalizePath(v.path));

  if (isNew) {
    // 人単位の内訳は、その日の最初のアクセスでだけ数える（= ユニーク数の内訳）
    const { os, device, browser } = classifyUa(v.ua, { touch: !!v.touch });
    await bumpDim(db, st, q, "country", v.country || "??");
    await bumpDim(db, st, q, "device", device);
    await bumpDim(db, st, q, "os", os);
    await bumpDim(db, st, q, "browser", browser);
    await bumpDim(db, st, q, "mode", v.standalone ? "ホーム画面アプリ（PWA）" : "ブラウザ");
    const ref = referrerOf(v.referrer, v.selfHost || "");
    if (ref) await bumpDim(db, st, q, "referrer", ref);
  }
  return isNew ? "new" : "repeat";
}

/** テスト用: メモリの状態を捨てる（再起動の再現） */
function _resetState() { state = null; }

// ---- 購読者数 ----

/** android_devices に is_debug 列があるか（マイグレーション前でも落とさない） @param {any} db */
async function androidDebugFilter(db) {
  try {
    const cols = await all(db, "PRAGMA table_info(android_devices)");
    return cols.some((c) => c.name === "is_debug") ? " WHERE COALESCE(is_debug, 0) = 0" : "";
  } catch {
    return "";
  }
}

/** @param {any} db */
async function currentSubscribers(db) {
  const [w] = await all(db, "SELECT COUNT(*) AS n FROM subscriptions");
  const filter = await androidDebugFilter(db);
  const [a] = await all(db, `SELECT COUNT(*) AS n FROM android_devices${filter}`);
  return { webPush: Number(w?.n || 0), android: Number(a?.n || 0) };
}

/**
 * created_at（SQLite の CURRENT_TIMESTAMP = UTC の "YYYY-MM-DD HH:MM:SS"）→ ローカル日付
 * @param {unknown} v
 */
function createdDay(v) {
  const s = String(v || "").trim();
  if (!s) return null;
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s.replace(" ", "T") : s.replace(" ", "T") + "Z";
  const t = new Date(iso);
  return Number.isNaN(t.getTime()) ? null : dayOf(t);
}

/**
 * 初回だけ、今ある購読の created_at から過去の推移を推定して埋める（今日より前の、未記録の日だけ）。
 * @param {any} db @param {Date} [now]
 */
async function backfillSubscribers(db, now = new Date()) {
  const [{ n } = { n: 0 }] = await all(db, "SELECT COUNT(*) AS n FROM subscriber_daily");
  if (Number(n) > 0) return 0;
  const today = dayOf(now);
  const web = (await all(db, "SELECT created_at FROM subscriptions")).map((r) => createdDay(r.created_at)).filter(Boolean);
  const andrFilter = await androidDebugFilter(db);
  const andr = (await all(db, `SELECT created_at FROM android_devices${andrFilter}`)).map((r) => createdDay(r.created_at)).filter(Boolean);
  const first = [...web, ...andr].sort()[0];
  if (!first) return 0;
  let day = first < addDays(today, -BACKFILL_MAX_DAYS) ? addDays(today, -BACKFILL_MAX_DAYS) : first;
  let written = 0;
  while (day < today) {
    const d = day;
    const w = web.filter((x) => /** @type {string} */ (x) <= d).length;
    const a = andr.filter((x) => /** @type {string} */ (x) <= d).length;
    await run(db, "INSERT OR IGNORE INTO subscriber_daily (day, web_push, android, estimated) VALUES (?, ?, ?, 1)", [d, w, a]);
    written++;
    day = addDays(day, 1);
  }
  return written;
}

/** 今日の購読者数を記録（その日の最新値で上書き） @param {any} db @param {Date} [now] */
async function snapshotSubscribers(db, now = new Date()) {
  const c = await currentSubscribers(db);
  await run(db,
    `INSERT INTO subscriber_daily (day, web_push, android, estimated, updated_at) VALUES (?, ?, ?, 0, CURRENT_TIMESTAMP)
     ON CONFLICT(day) DO UPDATE SET web_push = excluded.web_push, android = excluded.android, estimated = 0, updated_at = CURRENT_TIMESTAMP`,
    [dayOf(now), c.webPush, c.android]);
  return c;
}

/** 起動時に過去分を推定し、以後は毎時スナップショット @param {any} db */
function startSubscriberSnapshots(db) {
  const tick = () => snapshotSubscribers(db).catch((e) => console.error("[visitor-stats] snapshot err:", e?.message));
  // テーブル作成（initDatabase）の後に走るよう少し遅らせる
  const t0 = setTimeout(() => {
    backfillSubscribers(db)
      .then((n) => { if (n) console.log(`[visitor-stats] 購読者数の過去 ${n} 日分を推定で埋めました`); })
      .catch((e) => console.error("[visitor-stats] backfill err:", e?.message))
      .finally(tick);
  }, 5000);
  const t = setInterval(tick, SNAPSHOT_INTERVAL_MS);
  if (typeof t0.unref === "function") t0.unref();
  if (typeof t.unref === "function") t.unref();
}

// ---- 管理画面向けの集計 ----

/**
 * @param {any} db @param {{ days?: number, now?: Date }} [opt]
 */
async function getStats(db, opt = {}) {
  const days = Math.min(365, Math.max(7, Math.floor(Number(opt.days) || 30)));
  const to = dayOf(opt.now || new Date());
  const from = addDays(to, -(days - 1));

  const dailyRows = await all(db, "SELECT day, uniques, pageviews FROM visit_daily WHERE day BETWEEN ? AND ?", [from, to]);
  const subRows = await all(db, "SELECT day, web_push, android, estimated FROM subscriber_daily WHERE day BETWEEN ? AND ?", [from, to]);
  const dimRows = await all(db,
    "SELECT dim, key, SUM(n) AS n FROM visit_dim_daily WHERE day BETWEEN ? AND ? GROUP BY dim, key ORDER BY n DESC", [from, to]);

  const byDay = new Map(dailyRows.map((r) => [r.day, r]));
  const subByDay = new Map(subRows.map((r) => [r.day, r]));
  /** @type {{day:string, uniques:number, pageviews:number}[]} */
  const daily = [];
  /** @type {{day:string, webPush:number|null, android:number|null, estimated:boolean}[]} */
  const subscribers = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const r = byDay.get(d);
    daily.push({ day: d, uniques: Number(r?.uniques || 0), pageviews: Number(r?.pageviews || 0) });
    const s = subByDay.get(d);
    subscribers.push({ day: d, webPush: s ? Number(s.web_push) : null, android: s ? Number(s.android) : null, estimated: !!s?.estimated });
  }

  /** @type {Record<string, {key:string, n:number}[]>} */
  const dims = { country: [], device: [], os: [], browser: [], mode: [], referrer: [], path: [] };
  for (const r of dimRows) {
    if (dims[r.dim] && dims[r.dim].length < 50) dims[r.dim].push({ key: String(r.key), n: Number(r.n) });
  }

  const sum = (k) => daily.reduce((a, x) => a + x[k], 0);
  return {
    range: { from, to, days },
    totals: { uniques: sum("uniques"), pageviews: sum("pageviews") },
    today: daily[daily.length - 1],
    daily,
    subscribers,
    currentSubscribers: await currentSubscribers(db),
    dims,
  };
}

module.exports = {
  createTables,
  recordVisit,
  _resetState,
  getStats,
  snapshotSubscribers,
  backfillSubscribers,
  startSubscriberSnapshots,
  // テスト用
  classifyUa,
  isBot,
  normalizePath,
  referrerOf,
  clientIp,
  countryOf,
  dayOf,
  addDays,
  createdDay,
};
