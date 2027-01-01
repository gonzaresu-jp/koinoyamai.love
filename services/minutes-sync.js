// minutes-sync.js - 要約(video_minutes) -> ベクトルDB 同期
// vector-sync.js のサブセット。source='minutes' として Pi へ埋め込み・upsert する。
// 生成直後（minutes-gen.js）と定期同期（vector-sync.js）の両方から呼ばれる。

const embeddings = require("./embeddings");
const vectordb = require("./vectordb");

const MINUTES_OFFSET = 4_000_000_000;
const BATCH = parseInt(process.env.MINUTES_SYNC_BATCH || "200", 10);

function dbAll(db, sql, params = []) {
  return new Promise((resolve, reject) => db.all(sql, params, (e, r) => (e ? reject(e) : resolve(r || []))));
}

// 埋め込み用テキスト: タイトル + 話題 + 事実
function buildText(m) {
  let topics = [], facts = [], detail = "";
  try { topics = JSON.parse(m.topics || "[]"); } catch {}
  try { facts = JSON.parse(m.facts || "[]"); } catch {}
  try { detail = JSON.parse(m.summary || "[]").join(" "); } catch { detail = m.summary || ""; }
  const parts = [];
  if (m.title) parts.push(m.title);
  if (m.section) parts.push(m.section);
  if (m.topic) parts.push(m.topic);
  if (Array.isArray(topics) && topics.length) parts.push(topics.join("、"));
  if (Array.isArray(facts) && facts.length) parts.push(facts.join("。 "));
  if (detail) parts.push(detail);
  return parts.filter(Boolean).join("｜");
}

async function upsertRows(db, rows, opts = {}) {
  if (!rows.length) return 0;
  const emb = opts.embeddings || embeddings;
  const vdb = opts.vectordb || vectordb;
  const texts = rows.map(buildText);
  const vectors = await emb.embed(texts, "doc");
  const points = rows.map((m, i) => ({
    id: MINUTES_OFFSET + Number(m.id),
    vector: vectors[i],
    payload: {
      source: "minutes",
      ref_id: Number(m.id),
      video_id: m.video_id || "",
      start_ms: Number(m.start_ms || 0),
      end_ms: Number(m.end_ms || 0),
      topic: m.topic || "",
      summary: m.summary || "",
      facts: m.facts || "",
      title: m.title || "",
      stream_date_jst: m.stream_date_jst || "",
      url: m.url || "",
      section: m.section || "",
    },
  }));
  await vdb.upsert(points);
  return rows.length;
}

async function ensureSyncStateTable(db) {
  await dbRun(db, `CREATE TABLE IF NOT EXISTS vector_sync_state (
    source TEXT PRIMARY KEY,
    last_id INTEGER NOT NULL DEFAULT 0,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
}

// 要約を upsert（冪等：同じ id は上書き）。
// opts.incremental === true のときは未同期行（vector_sync_state より新しい id）だけを
// バッチ同期する（日次 cron の毎回全件再追記による vectors.jsonl 肥大化を防ぐ）。
// 既定（incremental: false）は全件を再同期し、完了後に vector_sync_state も最新 id へ進める。
async function embedMinutes(db, batchSize = BATCH, opts = {}) {
  const vdb = opts.vectordb || vectordb;
  const emb = opts.embeddings || embeddings;
  if (!vdb.isEnabled() || !emb.isEnabled()) return 0;
  await ensureSyncStateTable(db);
  await vdb.ensureCollection(emb.getDim());
  if (opts.incremental) {
    let total = 0;
    while (true) {
      const n = await syncMinutesIncremental(db, batchSize, { vectordb: vdb, embeddings: emb });
      total += n;
      if (n < batchSize) break;
    }
    return total;
  }
  let total = 0, offset = 0, maxId = 0;
  while (true) {
    const rows = await dbAll(
      db, "SELECT id, video_id, start_ms, end_ms, topic, summary, facts, title, stream_date_jst, url, section " +
        "FROM video_minutes ORDER BY id LIMIT ? OFFSET ?", [batchSize, offset]);
    if (!rows.length) break;
    total += await upsertRows(db, rows, { vectordb: vdb, embeddings: emb });
    maxId = rows.reduce((m, r) => Math.max(m, Number(r.id)), maxId);
    offset += rows.length;
  }
  if (maxId > 0) {
    await dbRun(db,
      "INSERT INTO vector_sync_state (source, last_id, updated_at) VALUES ('minutes', ?, CURRENT_TIMESTAMP) " +
      "ON CONFLICT(source) DO UPDATE SET last_id = CASE WHEN excluded.last_id > vector_sync_state.last_id THEN excluded.last_id ELSE vector_sync_state.last_id END, updated_at = CURRENT_TIMESTAMP",
      [maxId]);
  }
  return total;
}

function dbRun(db, sql, params = []) {
  return new Promise((resolve, reject) => db.run(sql, params, function (e) { e ? reject(e) : resolve(this); }));
}

// 増分同期（vector-sync.js の 5分毎 から呼ばれる）。new な行だけ流す。
async function syncMinutesIncremental(db, limit = BATCH, opts = {}) {
  const vdb = opts.vectordb || vectordb;
  const emb = opts.embeddings || embeddings;
  if (!vdb.isEnabled() || !emb.isEnabled()) return 0;
  await ensureSyncStateTable(db);
  const lastId = await new Promise((resolve, reject) =>
    db.get("SELECT last_id FROM vector_sync_state WHERE source='minutes'", [], (e, r) => (e ? reject(e) : resolve(r ? Number(r.last_id) : 0))));
  const rows = await dbAll(
    db, "SELECT id, video_id, start_ms, end_ms, topic, summary, facts, title, stream_date_jst, url, section " +
      "FROM video_minutes WHERE id > ? ORDER BY id LIMIT ?", [lastId, limit]);
  if (!rows.length) return 0;
  const n = await upsertRows(db, rows, { vectordb: vdb, embeddings: emb });
  const maxId = rows.reduce((m, r) => Math.max(m, Number(r.id)), lastId);
  await dbRun(db,
    "INSERT INTO vector_sync_state (source, last_id, updated_at) VALUES ('minutes', ?, CURRENT_TIMESTAMP) " +
    "ON CONFLICT(source) DO UPDATE SET last_id = excluded.last_id, updated_at = CURRENT_TIMESTAMP", [maxId]);
  return n;
}

module.exports = { embedMinutes, syncMinutesIncremental, buildText, MINUTES_OFFSET };