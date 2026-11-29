const ctx = require("./context");
const { writeJsonAtomic } = require("./atomic-write");
const runtimePages = require("./runtime-pages");

let historyJsonDebounceTimer = null;

async function updateHistoryJson() {
  const db = ctx.db;
  if (!db) return;
  try {
    const query = (limit) => new Promise((resolve, reject) => {
      db.all(`SELECT n.id, n.title, n.body, n.url, n.icon, n.image, n.platform, n.status, strftime('%s', n.created_at) AS timestamp, tm.id AS media_id, tm.media_type AS media_type FROM notifications n LEFT JOIN twitter_media tm ON tm.id = (SELECT MIN(tm2.id) FROM twitter_media tm2 WHERE tm2.tweet_id = n.tweet_id) ORDER BY n.id DESC LIMIT ?`, [limit], (err, rows) => err ? reject(err) : resolve(rows || []));
    });
    const countQuery = () => new Promise((resolve, reject) => db.get("SELECT COUNT(*) as count FROM notifications", [], (err, row) => err ? reject(err) : resolve(row?.count || 0)));
    const [rows, dbTotal] = await Promise.all([query(ctx.HISTORY_JSON_LIMIT), countQuery()]);
    const jsonLogs = rows.map(r => ({ id: r.id, title: r.title, body: r.body, url: r.url, icon: r.icon, image: r.image || null, platform: r.platform || "不明", status: r.status || "success", timestamp: r.timestamp ? Number(r.timestamp) : 0, media_url: (r.media_id && r.platform !== 'twitterSub') ? `/api/twitter-media/file/${r.media_id}` : null, media_type: (r.platform !== 'twitterSub') ? r.media_type : null }));
    await writeJsonAtomic(ctx.HISTORY_JSON_PATH, { logs: jsonLogs, total: dbTotal, limit: ctx.HISTORY_JSON_LIMIT, lastUpdated: Math.floor(Date.now() / 1000) });
    console.log(`[updateHistoryJson] JSON(${ctx.HISTORY_JSON_LIMIT}) updated`);
    runtimePages.schedule("index"); // トップの初期表示（最新の通知）を作り直す（services/runtime-pages.js）
  } catch (e) { console.error("[updateHistoryJson] error:", e); }
}

function scheduleHistoryJsonUpdate() {
  if (historyJsonDebounceTimer) clearTimeout(historyJsonDebounceTimer);
  historyJsonDebounceTimer = setTimeout(() => {
    historyJsonDebounceTimer = null;
    updateHistoryJson().catch(console.error);
  }, ctx.HISTORY_JSON_DEBOUNCE_MS);
}

setTimeout(() => { updateHistoryJson().catch(console.error); }, 1000);

module.exports = { updateHistoryJson, scheduleHistoryJsonUpdate };
