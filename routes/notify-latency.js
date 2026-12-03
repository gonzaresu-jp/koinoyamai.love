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
      const latency = await nl.getStats(db, { days });
      // 送信失敗率の集計が失敗しても、遅延の表示は止めない
      const delivery = await nl.getDeliveryStats(db, { days }).catch((e) => {
        console.error("[/api/admin/notify-latency] delivery error:", e?.message);
        return null;
      });
      res.json({ ...latency, delivery });
    } catch (e) {
      console.error("[/api/admin/notify-latency] error:", e?.message);
      res.status(500).json({ error: "集計の取得に失敗しました" });
    }
  });
}

module.exports = { register };
