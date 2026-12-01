// サイト訪問者の自前集計
//   POST /api/visit                 … 各ページの visit-beacon.js が 1 ページビューごとに送る（応答は常に 204）
//   POST /api/vitals                … 各ページの visit-beacon.js がページを離れるときに 1 回送る表示速度（応答は常に 204）
//   GET  /api/admin/visitor-stats   … 管理画面「訪問者統計」用の集計（?days=7..365。表示速度 vitals を含む）
// 収集内容とプライバシーの方針は services/visitor-stats.js の先頭コメントを参照。
const rateLimit = require("express-rate-limit");
const { ipKeyGenerator } = require("express-rate-limit");
const vs = require("../services/visitor-stats");
const wv = require("../services/web-vitals");

function selfHost() {
  try {
    return new URL(process.env.PUBLIC_URL || "https://koinoyamai.love").hostname.replace(/^www\./, "");
  } catch {
    return "koinoyamai.love";
  }
}

function register(app, db) {
  const adminAuth = require("../lib/admin");
  const disabled = process.env.VISITOR_STATS_DISABLED === "1";
  const host = selfHost();

  // ビーコンは 1 ページビューに 1 回なので、普通の閲覧ではまず届かない値にする（水増し対策）。
  // 超えた分も 204 で黙って捨てる（送信側は結果を見ない）
  const visitLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: false,
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(vs.clientIp(req)),
    handler: (req, res) => res.status(204).end(),
  });

  app.post("/api/visit", visitLimiter, (req, res) => {
    // 送信側は結果を使わないので、集計の成否に関係なくすぐ返す
    res.set("Cache-Control", "no-store");
    res.status(204).end();
    if (disabled) return;
    const b = req.body && typeof req.body === "object" ? req.body : {};
    const ua = String(req.headers["user-agent"] || "").slice(0, 512);
    vs.recordVisit(db, {
      ip: vs.clientIp(req),
      ua,
      country: vs.countryOf(req),
      path: b.p,
      referrer: b.r,
      standalone: b.s === 1 || b.s === true,
      touch: b.t === 1 || b.t === true,
      selfHost: host,
    }).catch((e) => console.error("[visitor-stats] record err:", e?.message));
  });

  // 表示速度（Core Web Vitals）。1 ページビューに 1 回なので、/api/visit と同じ考え方の上限
  const vitalsLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: false,
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(vs.clientIp(req)),
    handler: (req, res) => res.status(204).end(),
  });
  app.post("/api/vitals", vitalsLimiter, (req, res) => {
    res.set("Cache-Control", "no-store");
    res.status(204).end();
    if (disabled) return;
    const b = req.body && typeof req.body === "object" ? req.body : {};
    wv.recordVitals(db, {
      // 1 日の件数の上限は、レート制限と同じ単位（IPv6 は /56）で数える。
      // IPv6 の /64 の中でアドレスを変えて上限をすり抜けられないように（独立レビューの指摘）
      ip: ipKeyGenerator(vs.clientIp(req)),
      ua: String(req.headers["user-agent"] || "").slice(0, 512),
      path: b.p,
      touch: b.t === 1 || b.t === true,
      values: { lcp: b.lcp, inp: b.inp, cls: b.cls, fcp: b.fcp, ttfb: b.ttfb },
    }).catch((e) => console.error("[web-vitals] record err:", e?.message));
  });

  app.get("/api/admin/visitor-stats", adminAuth.requireAuth, async (req, res) => {
    try {
      res.set("Cache-Control", "no-store");
      const days = Number(req.query.days) || 30;
      const stats = await vs.getStats(db, { days });
      // 表示速度の集計が失敗しても、訪問者統計は表示する
      const vitals = await wv.getVitalsStats(db, { days: stats.range.days }).catch((e) => {
        console.error("[/api/admin/visitor-stats] vitals error:", e?.message);
        return null;
      });
      res.json({ ...stats, vitals });
    } catch (e) {
      console.error("[/api/admin/visitor-stats] error:", e?.message);
      res.status(500).json({ error: "集計の取得に失敗しました" });
    }
  });

  if (!disabled) vs.startSubscriberSnapshots(db);
}

module.exports = { register };
