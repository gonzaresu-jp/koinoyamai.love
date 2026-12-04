"use strict";

/**
 * MCP 接続用 API キーの発行・検証（api_keys テーブル）
 *
 * - 生キーは発行時のレスポンス（routes/keys.js）にのみ載せ、DB には SHA-256 ハッシュのみ保存する。
 * - キー形式: "kmai_" + crypto.randomBytes(24) の base64url（十分な乱数・推測不能）。
 * - 発行・認証ともログイン不要（キーは希少な資源へのアクセス権ではないため）。
 *   将来アカウント紐付けに変えられるよう、利用者識別の前提はコードに埋め込まない。
 * - MCP 側の使用判定は routes/mcp.js（環境変数 MCP_API_KEY との併用・timingSafeEqual 流儀）。
 */

const crypto = require("crypto");

const KEY_PREFIX = "kmai_";
const KEY_RANDOM_BYTES = 24;
const LABEL_MAX_CHARS = 100;
// last_used_at の更新は 1 時間に 1 回まで（毎リクエストの書き込みを避ける）
const LAST_USED_TOUCH_INTERVAL_MS = 60 * 60 * 1000;

function createTables(db) {
  db.run(`CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY,
    key_hash TEXT UNIQUE NOT NULL,
    label TEXT,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked INTEGER NOT NULL DEFAULT 0
  )`, (err) => { if (err) console.error("api_keys create err:", err.message); });
}

/** キー生成: "kmai_" + 24 バイト乱数の base64url */
function generateApiKey() {
  return KEY_PREFIX + crypto.randomBytes(KEY_RANDOM_BYTES).toString("base64url");
}

/** SHA-256 ハッシュ（hex）。DB にはこれだけを保存する */
function hashApiKey(rawKey) {
  return crypto.createHash("sha256").update(String(rawKey), "utf8").digest("hex");
}

/** ラベルは任意のメモ。文字列以外は空扱い、100 文字で丸める（ surrogate pair を切らない） */
function normalizeLabel(label) {
  if (typeof label !== "string") return null;
  const trimmed = label.trim();
  if (!trimmed) return null;
  return Array.from(trimmed).slice(0, LABEL_MAX_CHARS).join("");
}

function dbRunAsync(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) { err ? reject(err) : resolve(this); });
  });
}

function dbGetAsync(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null)));
  });
}

/**
 * キーを発行し DB に保存する。生キーは戻り値にのみ載る（呼び出し元でのみ応答に使う）。
 * @returns {Promise<{apiKey: string, createdAt: string}>}
 */
async function issueApiKey(db, { label } = {}) {
  const apiKey = generateApiKey();
  const createdAt = new Date().toISOString();
  await dbRunAsync(
    db,
    "INSERT INTO api_keys (key_hash, label, created_at) VALUES (?, ?, ?)",
    [hashApiKey(apiKey), normalizeLabel(label), createdAt]
  );
  return { apiKey, createdAt };
}

/**
 * 発行済みキーでの認証（revoked = 0 の行のみ有効）。
 * 有効なら last_used_at を更新して行を返す。無効・DB 読み取り失敗は null（env キー判定へ委ねる）。
 */
async function authenticateIssuedKey(db, presentedKey) {
  if (!db || typeof presentedKey !== "string" || !presentedKey) return null;
  let row = null;
  try {
    row = await dbGetAsync(
      db,
      "SELECT id, label, created_at, last_used_at FROM api_keys WHERE key_hash = ? AND revoked = 0",
      [hashApiKey(presentedKey)]
    );
  } catch (err) {
    console.error("[api-keys] lookup err:", err && err.message ? err.message : err);
    return null;
  }
  if (!row) return null;
  touchLastUsedAt(db, row);
  return row;
}

/** 前回更新から 1 時間以上空いている場合のみ last_used_at を更新（未更新 NULL は即更新） */
function touchLastUsedAt(db, row) {
  const lastMs = row && row.last_used_at ? Date.parse(row.last_used_at) : NaN;
  if (Number.isFinite(lastMs) && Date.now() - lastMs < LAST_USED_TOUCH_INTERVAL_MS) return;
  db.run("UPDATE api_keys SET last_used_at = ? WHERE id = ?", [new Date().toISOString(), row.id], (err) => {
    if (err) console.error("[api-keys] last_used_at update err:", err.message);
  });
}

module.exports = {
  createTables,
  generateApiKey,
  hashApiKey,
  normalizeLabel,
  issueApiKey,
  authenticateIssuedKey,
  KEY_PREFIX,
  LABEL_MAX_CHARS,
};
