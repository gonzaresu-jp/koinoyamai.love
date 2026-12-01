// 通知遅延と送信失敗率の集計（管理画面「通知遅延」タブ用）
//   GET /api/admin/notify-latency?days=1..365
// 計測方法は services/notify-latency.js の先頭コメントを参照。
const nl = require("../services/notify-latency");

function register(app, db) {
  const adminAuth = require("../lib/admin");
  app.get("/api/admin/notify-latency", adminAuth.requireAuth, async (req, res) => {
    try {
      res.set("Cache-Control", "no-store");
      const days = Number(req.query.days) || 30;
      const [latency, delivery] = await Promise.all([nl.getStats(db, { days }), nl.getDeliveryStats(db, { days })]);
      res.json({ ...latency, delivery });
    } catch (e) {
      console.error("[/api/admin/notify-latency] error:", e?.message);
      res.status(500).json({ error: "集計の取得に失敗しました" });
    }
  });
}

module.exports = { register };
