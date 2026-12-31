const fs = require("fs");
const path = require("path");

// 投稿の年月（日本時間）。tweet_date が無い古い行は保存日時で代用する（どちらも UTC）
const MONTH_JST_SQL = "strftime('%Y-%m', COALESCE(NULLIF(tweet_date, ''), created_at), '+9 hours')";
const MAX_SEARCH_LENGTH = 100;

/** 保存先に実ファイルがあるか */
async function hasLocalFile(filePath) {
  if (typeof filePath !== "string" || !filePath) return false;
  try { return (await fs.promises.stat(filePath)).isFile(); } catch { return false; }
}

/**
 * 保存先に無い画像の代わりに見せる X 側の元画像 URL（#344）。
 * 動画の original_url は投稿ページなので対象外。DB の値をそのまま転送先にしないよう、
 * 保存時と同じホスト制限（https の twimg.com のみ）を通す。
 */
function originalImageUrl(row, isAllowedMediaHost) {
  if (row.media_type !== "image" || typeof row.original_url !== "string") return null;
  if (!isAllowedMediaHost(row.original_url)) return null;
  // 生の値には改行などが混じり得るので、URL として解釈し直した形で返す
  const parsed = new URL(row.original_url);
  return parsed.username || parsed.password ? null : parsed.href;
}

/** 種別・本文・年月の絞り込みを WHERE 句（値は必ずプレースホルダ）にする */
function buildMediaFilter(username, query) {
  let where = "LOWER(username) = ?";
  const params = [username];
  if (query.type === "image" || query.type === "video") { where += " AND media_type = ?"; params.push(query.type); }
  const q = typeof query.q === "string" ? query.q.trim().slice(0, MAX_SEARCH_LENGTH) : "";
  if (q) { where += " AND tweet_text LIKE ? ESCAPE '\\'"; params.push(`%${q.replace(/[\\%_]/g, "\\$&")}%`); }
  if (typeof query.month === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(query.month)) {
    where += ` AND ${MONTH_JST_SQL} = ?`;
    params.push(query.month);
  }
  return { where, params };
}

function register(app, db) {
  const twitterMediaSaver = require("../src/scrapers/twitter-media-saver");

  app.get("/api/twitter-media", (req, res) => {
    const username = "koinoya_mai";
    const limitRaw = parseInt(req.query.limit, 10);
    const limit = Math.min(200, Math.max(1, Number.isFinite(limitRaw) ? limitRaw : 50));
    const offsetRaw = parseInt(req.query.offset, 10);
    const offset = Math.max(0, Number.isFinite(offsetRaw) ? offsetRaw : 0);
    const filter = buildMediaFilter(username, req.query);
    twitterMediaSaver.getMediaStats(username, (statsErr, stats) => {
      const query = `SELECT id, tweet_id, username, media_type, original_url, local_path, file_size, tweet_text, tweet_date, created_at FROM twitter_media WHERE ${filter.where} ORDER BY created_at DESC LIMIT ? OFFSET ?`;
      db.all(query, [...filter.params, limit, offset], async (err, rows) => {
        if (err) return res.status(500).json({ error: "Internal error" });
        // available=false は「保存先にも X の元画像にも無い」。画面側で壊れた画像の代わりに案内を出す
        const media = await Promise.all((rows || []).map(async (r) => ({ id: r.id, tweet_id: r.tweet_id, media_type: r.media_type, file_size: r.file_size, tweet_text: r.tweet_text, tweet_date: r.tweet_date, created_at: r.created_at, file_url: `/api/twitter-media/file/${r.id}`, available: !!originalImageUrl(r, twitterMediaSaver.isAllowedMediaHost) || await hasLocalFile(r.local_path), tweet_url: `https://x.com/${r.username}/status/${r.tweet_id}` })));
        res.json({ media, stats: stats || { total: 0, images: 0, videos: 0, total_size: 0 }, limit, offset });
      });
    });
  });

  // 絞り込みの選択肢: メディアのある年月（日本時間）と件数
  app.get("/api/twitter-media/months", (req, res) => {
    db.all(
      `SELECT ${MONTH_JST_SQL} AS month, COUNT(*) AS count FROM twitter_media WHERE LOWER(username) = ? GROUP BY month ORDER BY month DESC`,
      ["koinoya_mai"],
      (err, rows) => {
        if (err) return res.status(500).json({ error: "Internal error" });
        res.json({ months: (rows || []).filter((r) => r.month) });
      }
    );
  });

  app.get("/api/twitter-media/file/:id", (req, res) => {
    const mediaId = parseInt(req.params.id, 10);
    if (!mediaId || isNaN(mediaId)) return res.status(400).send("Invalid ID");
    db.get("SELECT local_path, media_type, original_url FROM twitter_media WHERE id = ? AND LOWER(username) = 'koinoya_mai'", [mediaId], (err, row) => {
      if (err || !row) return res.status(404).send("Not found");
      const filePath = row.local_path;
      let stat = null;
      try {
        if (typeof filePath === "string" && filePath) stat = fs.statSync(filePath);
      } catch { /* 保存先に無い（ディスク未接続を含む） */ }
      if (!stat || !stat.isFile()) {
        // 保存先が復旧したらすぐ戻るよう、代替の応答はキャッシュさせない
        res.set("Cache-Control", "no-store");
        const original = originalImageUrl(row, twitterMediaSaver.isAllowedMediaHost);
        if (original) return res.redirect(302, original);
        return res.status(404).send("File not found on disk");
      }
      try {
        const ext = path.extname(filePath).toLowerCase();
        const mimeMap = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif", ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime" };
        const contentType = mimeMap[ext] || "application/octet-stream";
        res.set("Cache-Control", "public, max-age=86400");
        res.set("Content-Type", contentType);
        const range = req.headers.range;
        let stream;
        if (range && row.media_type === "video") {
          const parts = String(range).replace(/bytes=/, "").split("-");
          const start = parseInt(parts[0], 10);
          const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
          if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end >= stat.size) {
            res.set("Content-Range", `bytes */${stat.size}`);
            return res.sendStatus(416);
          }
          res.status(206);
          res.set({ "Content-Range": `bytes ${start}-${end}/${stat.size}`, "Accept-Ranges": "bytes", "Content-Length": end - start + 1 });
          stream = fs.createReadStream(filePath, { start, end });
        } else {
          res.set("Content-Length", stat.size);
          stream = fs.createReadStream(filePath);
        }
        // ストリーム開始後のエラーでも未処理例外にせず接続を閉じる（#284 EDGE-05）
        stream.on("error", () => {
          if (!res.headersSent) res.status(500).send("Internal error");
          else res.destroy();
        });
        res.on("close", () => stream.destroy());
        stream.pipe(res);
      } catch {
        if (!res.headersSent) res.status(500).send("Internal error");
        else res.destroy();
      }
    });
  });
}

module.exports = { register };
