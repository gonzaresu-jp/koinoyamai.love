const {
  computeHeatmapStats,
  computeDetailStats,
  getCachedNotificationStatsSnapshot,
} = require("../services/notification-stats");

function register(app, db) {
  /**
   * 通知統計の詳細版。
   * ?years=N  … 直近N年（0 = 全期間 / 既定 1年）
   * ?year=YYYY … 暦年（YYYY-01-01 〜 min(YYYY-12-31, 今日)）※yearsより優先
   * 月別・種別・曜日別・時間帯別・種別×月 をまとめて返す。
   * 事前生成スナップショット（notification-stats.json）に一致すれば DB に触れず即返却する。
   */
  app.get("/api/notifications/stats/detail", async (req, res) => {
    let years = parseInt(req.query.years, 10);
    if (isNaN(years) || years < 0) years = 1;
    if (years > 20) years = 20;

    let mode = "rolling";
    let year = null;
    if (req.query.year != null && req.query.year !== "") {
      const y = parseInt(req.query.year, 10);
      if (!isNaN(y) && y >= 2000 && y <= 2100) { mode = "year"; year = y; }
    }

    const snap = getCachedNotificationStatsSnapshot();
    if (snap && snap.detail) {
      const hit = mode === "year"
        ? snap.detail.byYear && snap.detail.byYear[String(year)]
        : snap.detail.rolling && snap.detail.rolling[String(years)];
      if (hit) {
        res.set("X-Stats-Source", "snapshot");
        return res.json(hit);
      }
    }

    try {
      const data = await computeDetailStats(db, { mode, year, years });
      res.set("X-Stats-Source", "db");
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: "DB error", detail: err.message });
    }
  });

  app.get("/api/notifications/stats", async (req, res) => {
    const years = parseInt(req.query.years, 10) || 1;
    if (years === 1) {
      const snap = getCachedNotificationStatsSnapshot();
      if (snap && snap.heatmap) {
        res.set("X-Stats-Source", "snapshot");
        return res.json(snap.heatmap);
      }
    }
    try {
      const stats = await computeHeatmapStats(db, years);
      res.set("X-Stats-Source", "db");
      res.json(stats);
    } catch (err) {
      res.status(500).json({ error: "DB error", detail: err.message });
    }
  });

  app.get("/api/history", (req, res) => {
    let limit = parseInt(req.query.limit, 10) || 10;
    let offset = parseInt(req.query.offset, 10) || 0;
    if (isNaN(limit) || limit < 1) limit = 10;
    if (isNaN(offset) || offset < 0) offset = 0;
    const MAX_LIMIT = 100;
    if (limit > MAX_LIMIT) limit = MAX_LIMIT;
    db.get("SELECT COUNT(*) AS cnt FROM notifications", [], (countErr, countRow) => {
      if (countErr) return res.status(500).json({ error: "DB error", detail: countErr.message });
      const total = countRow?.cnt ? parseInt(countRow.cnt, 10) : 0;
      if (!total) return res.json({ logs: [], total: 0, hasMore: false });
      db.all(`SELECT n.id, n.title, n.body, n.url, n.icon, n.image, n.platform, n.status, strftime('%s', n.created_at) AS timestamp, (SELECT tm.id FROM twitter_media tm WHERE tm.tweet_id = n.tweet_id ORDER BY tm.id LIMIT 1) AS media_id, (SELECT tm.media_type FROM twitter_media tm WHERE tm.tweet_id = n.tweet_id ORDER BY tm.id LIMIT 1) AS media_type FROM notifications n ORDER BY n.id DESC LIMIT ? OFFSET ?`, [limit, offset], (err, rows) => {
        if (err) return res.status(500).json({ error: "DB error", detail: err.message });
        const safeRows = Array.isArray(rows) ? rows : [];
        const hasMore = offset + safeRows.length < total;
        const logs = safeRows.map(r => ({ id: r.id, title: r.title, body: r.body, url: r.url, icon: r.icon, image: r.image, platform: r.platform || "不明", status: r.status || "success", timestamp: r.timestamp ? parseInt(r.timestamp, 10) : 0, media_url: (r.media_id && r.platform !== 'twitterSub') ? `/api/twitter-media/file/${r.media_id}` : null, media_type: (r.platform !== 'twitterSub') ? r.media_type : null }));
        res.json({ logs, total, hasMore });
      });
    });
  });
}

module.exports = { register };
