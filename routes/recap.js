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
      const data = await recap.getRecap(db, year);
      // 年が明けたら数字は動かないので長めにキャッシュしてよい
      res.set("Cache-Control", data.final ? "public, max-age=86400" : "public, max-age=300");
      res.json(data);
    } catch (e) {
      console.error("[recap] error:", e && e.message ? e.message : e);
      res.status(500).json({ error: "集計に失敗しました" });
    }
  });
}

module.exports = { register };
