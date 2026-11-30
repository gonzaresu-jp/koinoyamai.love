// サイト訪問者の自前集計
//   POST /api/visit                 … 各ページの visit-beacon.js が 1 ページビューごとに送る（応答は常に 204）
//   GET  /api/admin/visitor-stats   … 管理画面「訪問者統計」用の集計（?days=7..365）
// 収集内容とプライバシーの方針は services/visitor-stats.js の先頭コメントを参照。
const vs = require("../services/visitor-stats");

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

  app.post("/api/visit", (req, res) => {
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

  app.get("/api/admin/visitor-stats", adminAuth.requireAuth, async (req, res) => {
    try {
      res.set("Cache-Control", "no-store");
      res.json(await vs.getStats(db, { days: Number(req.query.days) || 30 }));
    } catch (e) {
      console.error("[/api/admin/visitor-stats] error:", e?.message);
      res.status(500).json({ error: "集計の取得に失敗しました" });
    }
  });

  if (!disabled) vs.startSubscriberSnapshots(db);
}

module.exports = { register };
