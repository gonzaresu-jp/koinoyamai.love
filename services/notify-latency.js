"use strict";
// 通知遅延の計測（docs/EVALUATION-CRITERIA.md 3.1）
//
// 測る区間は「元の投稿・配信開始の時刻（source）→ push の送信を終えた時刻（sent）」。
// X や Fanbox の遅延のほとんどはポーリングで見つけるまでの待ち時間なので、
// 検知（received）からだけ測ると実際より短く見える。内訳として次も残す。
//   検知遅延 = received - source（ポーリング・API 側の遅れ）
//   送信時間 = sent - received（購読者全員へ送り終えるまで）
//
// 元の時刻は各スクレイパーが /api/notify の最上位キー `sourceAt`（ISO 文字列 or epoch ミリ秒）と
// `sourceKind`（live / video / planned / post）で送る。data には入れない
// （重複判定のハッシュ・push の中身・履歴に影響させないため）。
// 送られなかった通知や、値がおかしい通知は記録しないだけで、通知そのものは止めない。

const MAX_LATENCY_MS = 24 * 60 * 60 * 1000; // これより古い元時刻は「再送・取りこぼしの回収」とみなし記録しない
const FUTURE_SKEW_MS = 2 * 60 * 1000;       // 時計のずれとして許す「未来の元時刻」
const RETENTION_DAYS = 400;
const KINDS = new Set(["live", "video", "planned", "post"]);
const PLATFORMS = new Set(["twitcasting", "youtube", "twitter", "fanbox"]);

// 評価基準 3.1 の段階表（秒）。[5点, 4点, 3点, 2点] の上限。超えたら 1 点
const SCORE_TABLE = {
  "twitcasting:live": [30, 45, 60, 180],
  "youtube:live": [30, 45, 60, 180],
  "twitter:post": [60, 120, 180, 360],
  "fanbox:post": [180, 240, 300, 600],
};

function createTables(db) {
  db.run(`CREATE TABLE IF NOT EXISTS notify_latency (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    platform TEXT NOT NULL,
    kind TEXT NOT NULL,
    source_ms INTEGER NOT NULL,
    received_ms INTEGER NOT NULL,
    sent_ms INTEGER NOT NULL
  )`);
  db.run("CREATE INDEX IF NOT EXISTS idx_notify_latency_sent ON notify_latency (sent_ms)");
  db.run("CREATE INDEX IF NOT EXISTS idx_notify_latency_source ON notify_latency (platform, kind, source_ms)");
}

/** sourceAt（ISO 文字列 / epoch ミリ秒 / epoch 秒）をミリ秒にする。読めなければ null */
function parseSourceAt(v) {
  if (v == null || v === "") return null;
  let ms = NaN;
  if (typeof v === "number" && Number.isFinite(v)) ms = v < 1e12 ? v * 1000 : v;
  else if (typeof v === "string" && v.length <= 40) {
    ms = /^\d{10,13}$/.test(v) ? (v.length <= 10 ? Number(v) * 1000 : Number(v)) : Date.parse(v);
  }
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : null;
}

/** X の snowflake ID から投稿時刻（ミリ秒）を出す。ID でなければ null */
function snowflakeMs(id) {
  const s = String(id ?? "");
  if (!/^\d{15,20}$/.test(s)) return null;
  try {
    const ms = Number((BigInt(s) >> 22n) + 1288834974657n);
    return ms > 1288834974657 ? ms : null;
  } catch { return null; }
}

/**
 * 1 件記録する。値が使えなければ何もしない（false）。
 * @param {object} db
 * @param {{platform:string, kind:any, sourceAt:any, receivedMs:number, sentMs:number}} r
 */
function record(db, r) {
  const platform = String(r.platform || "").toLowerCase();
  const kind = String(r.kind || "");
  if (!PLATFORMS.has(platform) || !KINDS.has(kind)) return false;
  const source = parseSourceAt(r.sourceAt);
  const received = Number(r.receivedMs);
  const sent = Number(r.sentMs);
  if (source == null || !Number.isFinite(received) || !Number.isFinite(sent) || sent < received) return false;
  if (source - sent > FUTURE_SKEW_MS) return false;
  if (sent - source > MAX_LATENCY_MS) return false;
  // 時計のずれで元時刻が少し未来に見える分は 0 に寄せる
  const src = Math.min(source, received);
  // 同じ元時刻（＝同じ配信・投稿）の 2 回目以降は記録しない。スクレイパーの再起動で
  // 同じ配信の開始通知がもう一度送られたとき、それを「何時間も遅れた通知」として数えないため
  db.run(
    "INSERT INTO notify_latency (platform, kind, source_ms, received_ms, sent_ms) " +
    "SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM notify_latency WHERE platform = ? AND kind = ? AND source_ms = ?)",
    [platform, kind, src, received, sent, platform, kind, src],
    (err) => { if (err) console.error("[notify-latency] insert err:", err.message); }
  );
  maybePrune(db, sent);
  return true;
}

let lastPrune = 0;
function maybePrune(db, now) {
  if (now - lastPrune < 24 * 60 * 60 * 1000) return;
  lastPrune = now;
  db.run("DELETE FROM notify_latency WHERE sent_ms < ?", [now - RETENTION_DAYS * 86400000], () => {});
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  // nearest-rank
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function scoreOf(key, p95Sec) {
  const t = SCORE_TABLE[key];
  if (!t || p95Sec == null) return null;
  for (let i = 0; i < t.length; i++) if (p95Sec <= t[i]) return 5 - i;
  return 1;
}

function allAsync(db, sql, params) {
  return new Promise((resolve, reject) => db.all(sql, params, (e, rows) => (e ? reject(e) : resolve(rows || []))));
}

/** 直近 days 日の集計（プラットフォーム × 種類ごと） */
async function getStats(db, { days = 30, now = Date.now() } = {}) {
  const d = Math.min(365, Math.max(1, Math.floor(Number(days) || 30)));
  const since = now - d * 86400000;
  const rows = await allAsync(db,
    "SELECT platform, kind, source_ms, received_ms, sent_ms FROM notify_latency WHERE sent_ms >= ? ORDER BY sent_ms",
    [since]);
  const groups = new Map();
  for (const r of rows) {
    const key = `${r.platform}:${r.kind}`;
    if (!groups.has(key)) groups.set(key, { platform: r.platform, kind: r.kind, total: [], detect: [], fanout: [], last: 0 });
    const g = groups.get(key);
    g.total.push((r.sent_ms - r.source_ms) / 1000);
    g.detect.push((r.received_ms - r.source_ms) / 1000);
    g.fanout.push((r.sent_ms - r.received_ms) / 1000);
    g.last = Math.max(g.last, r.sent_ms);
  }
  const round = (v) => (v == null ? null : Math.round(v * 10) / 10);
  const items = [];
  for (const [key, g] of groups) {
    for (const a of [g.total, g.detect, g.fanout]) a.sort((x, y) => x - y);
    const p95 = percentile(g.total, 95);
    items.push({
      platform: g.platform,
      kind: g.kind,
      count: g.total.length,
      p50: round(percentile(g.total, 50)),
      p95: round(p95),
      max: round(g.total[g.total.length - 1]),
      detectP95: round(percentile(g.detect, 95)),
      fanoutP95: round(percentile(g.fanout, 95)),
      score: scoreOf(key, p95),
      thresholds: SCORE_TABLE[key] || null,
      lastAt: g.last,
    });
  }
  const order = ["twitcasting:live", "youtube:live", "twitter:post", "fanbox:post", "youtube:video", "youtube:planned"];
  items.sort((a, b) => {
    const ia = order.indexOf(`${a.platform}:${a.kind}`);
    const ib = order.indexOf(`${b.platform}:${b.kind}`);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  return { days: d, since, generatedAt: now, items };
}

module.exports = { createTables, parseSourceAt, snowflakeMs, record, getStats, scoreOf, percentile, SCORE_TABLE, _resetPrune: () => { lastPrune = 0; } };
