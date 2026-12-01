"use strict";
// 1 年のまとめ（/recap/<年>/ ページ）のデータ。集計は services/year-recap.js
const recap = require("../services/year-recap");

function register(app, db) {
  app.get("/api/recap/:year", async (req, res) => {
    const year = Number(req.params.year);
    const years = recap.availableYears();
    if (!/^\d{4}$/.test(String(req.params.year)) || !years.includes(year)) {
      return res.status(404).json({ error: "その年のまとめはありません", availableYears: years });
    }
    try {
      // Cache-Control は付けない（nginx の /api/ が no-store を付ける。サーバー側の 10 分キャッシュで足りる）
      res.json(await recap.getRecap(db, year));
    } catch (e) {
      console.error("[recap] error:", e && e.message ? e.message : e);
      res.status(500).json({ error: "集計に失敗しました" });
    }
  });
}

module.exports = { register };
