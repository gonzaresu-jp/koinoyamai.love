// pi-vector-service - 32bit Raspberry Pi でも動く超軽量ベクトルDB
// 依存ゼロ（Node標準のみ）。SQLite/ネイティブ拡張/Docker 不要。
// ベクトルはメモリ保持＋JSONLでディスク永続化、検索は総当たりcosine。
// 通知/予定の規模（数千〜数万件）なら検索は数〜数十ms。
//
// 起動: PORT=6333 API_KEY=xxx DATA_FILE=./data/vectors.jsonl node server.js
// 母艦からは VECTOR_DB_BACKEND=simple / VECTOR_DB_URL=http://<pi>:6333 / VECTOR_DB_API_KEY=xxx で接続。

const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const PORT = parseInt(process.env.PORT || "6333", 10);
const API_KEY = process.env.API_KEY || null;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data", "vectors.jsonl");
const MAX_BODY_BYTES = Math.max(1024, parseInt(process.env.MAX_BODY_BYTES || "", 10) || 1024 * 1024);
const MAX_POINTS_PER_REQUEST = 1000;
const MAX_VECTOR_DIM = 8192;

// collections[name] = { dim, points: Map<id, {vector:number[], norm:number, payload:object}> }
const collections = new Map();

function ensureDir(file) {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

let tmpSeq = 0;
// 同一ディレクトリの一時ファイルへ書いてから rename し、途中失敗で JSONL が壊れないようにする
function writeFileAtomic(content) {
  ensureDir(DATA_FILE);
  const tmp = `${DATA_FILE}.tmp-${process.pid}-${Date.now()}-${tmpSeq++}`;
  try {
    fs.writeFileSync(tmp, content, "utf8");
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 既に無い */ }
    throw e;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isValidCollectionName(name) {
  return typeof name === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(name);
}

function isValidId(id) {
  return (typeof id === "number" && Number.isFinite(id))
    || (typeof id === "string" && id.length > 0 && id.length <= 128);
}

function isValidVector(v) {
  return Array.isArray(v) && v.length > 0 && v.length <= MAX_VECTOR_DIM
    && v.every((x) => typeof x === "number" && Number.isFinite(x));
}

function validationError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function norm(vec) {
  let s = 0;
  for (let i = 0; i < vec.length; i++) s += vec[i] * vec[i];
  return Math.sqrt(s) || 1;
}

function getColl(name) {
  if (!collections.has(name)) collections.set(name, { dim: null, points: new Map() });
  return collections.get(name);
}

function applyPoint(name, p) {
  const c = getColl(name);
  c.points.set(p.id, { vector: p.vector, norm: norm(p.vector), payload: p.payload || {} });
}

// 起動時: JSONLを読み込み（同一idは後勝ち）→ そのままコンパクトに書き戻す
function loadAndCompact() {
  ensureDir(DATA_FILE);
  if (fs.existsSync(DATA_FILE)) {
    const lines = fs.readFileSync(DATA_FILE, "utf8").split("\n");
    let loaded = 0;
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        if (rec.collection && rec.id != null && Array.isArray(rec.vector)) {
          const c = getColl(rec.collection);
          if (c.dim == null) c.dim = rec.vector.length;
          applyPoint(rec.collection, rec);
          loaded++;
        }
      } catch { /* 壊れた行はスキップ */ }
    }
    // コンパクション（最新状態のみで書き直し）
    const out = [];
    for (const [name, c] of collections) {
      for (const [id, pt] of c.points) {
        out.push(JSON.stringify({ collection: name, id, vector: pt.vector, payload: pt.payload }));
      }
    }
    writeFileAtomic(out.length ? out.join("\n") + "\n" : "");
    console.log(`[pi-vector] loaded ${loaded} points, compacted to ${out.length}`);
  }
}

function appendPoints(name, points) {
  if (!points.length) return;
  const out = points.map(p => JSON.stringify({ collection: name, id: p.id, vector: p.vector, payload: p.payload || {} }));
  let existing = "";
  try {
    existing = fs.readFileSync(DATA_FILE, "utf8");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  if (existing && !existing.endsWith("\n")) existing += "\n";
  writeFileAtomic(existing + out.join("\n") + "\n");
}

function search(name, vector, topK, filter) {
  const c = collections.get(name);
  if (!c) return [];
  const qn = norm(vector);
  const src = filter && filter.source ? String(filter.source) : null;
  const heap = [];
  for (const [id, pt] of c.points) {
    if (src && pt.payload.source !== src) continue;
    let dot = 0;
    const v = pt.vector;
    const len = Math.min(v.length, vector.length);
    for (let i = 0; i < len; i++) dot += v[i] * vector[i];
    const score = dot / (qn * pt.norm);
    heap.push({ id, score, payload: pt.payload });
  }
  heap.sort((a, b) => b.score - a.score);
  return heap.slice(0, topK);
}

function sendJson(res, code, obj) {
  if (res.destroyed || res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(body);
}

// 上限超過・中断・不正 JSON でも Promise を必ず reject してハングさせない
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
      req.removeListener("aborted", onAborted);
      fn(value);
    };
    const onData = (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error("payload too large");
        err.statusCode = 413;
        finish(reject, err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        finish(resolve, raw ? JSON.parse(raw) : {});
      } catch {
        finish(reject, validationError("invalid JSON"));
      }
    };
    const onError = (err) => finish(reject, err);
    const onAborted = () => finish(reject, validationError("request aborted"));
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    // 認証（/health 以外）
    if (req.url !== "/health" && API_KEY) {
      const provided = Buffer.from(String(req.headers["x-api-key"] || ""), "utf8");
      const expected = Buffer.from(String(API_KEY), "utf8");
      const authed = provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
      if (!authed) return sendJson(res, 401, { error: "unauthorized" });
    }

    const u = new URL(req.url, "http://localhost");

    if (req.method === "GET" && u.pathname === "/health") {
      let total = 0;
      for (const c of collections.values()) total += c.points.size;
      return sendJson(res, 200, { status: "ok", collections: collections.size, points: total });
    }

    // コレクション作成/確認: POST /collections/:name { dim }
    if (req.method === "POST" && u.pathname.startsWith("/collections/")) {
      let name;
      try {
        name = decodeURIComponent(u.pathname.slice("/collections/".length));
      } catch {
        throw validationError("invalid collection");
      }
      if (!isValidCollectionName(name)) throw validationError("invalid collection");
      const body = await readBody(req);
      if (!isPlainObject(body)) throw validationError("invalid body");
      let dim = null;
      if (body.dim !== undefined && body.dim !== null) {
        if (!Number.isInteger(body.dim) || body.dim < 1 || body.dim > MAX_VECTOR_DIM) {
          throw validationError("invalid dim");
        }
        dim = body.dim;
      }
      const existing = collections.get(name);
      if (existing && existing.dim != null && dim != null && existing.dim !== dim) {
        throw validationError("dimension mismatch");
      }
      const c = getColl(name);
      if (c.dim == null && dim != null) c.dim = dim;
      return sendJson(res, 200, { ok: true, collection: name, dim: c.dim, count: c.points.size });
    }

    // upsert: PUT /points { collection, points:[{id,vector,payload}] }
    if (req.method === "PUT" && u.pathname === "/points") {
      const body = await readBody(req);
      if (!isPlainObject(body)) throw validationError("invalid body");
      const name = body.collection || "default";
      if (!isValidCollectionName(name)) throw validationError("invalid collection");
      if (!Array.isArray(body.points)) throw validationError("points array required");
      if (body.points.length > MAX_POINTS_PER_REQUEST) throw validationError("too many points");
      const existing = collections.get(name);
      let dim = existing ? existing.dim : null;
      for (const p of body.points) {
        if (!isPlainObject(p)) throw validationError("invalid point");
        if (!isValidId(p.id)) throw validationError("invalid point id");
        if (!isValidVector(p.vector)) throw validationError("invalid vector");
        if (p.payload !== undefined && p.payload !== null && !isPlainObject(p.payload)) {
          throw validationError("invalid payload");
        }
        if (dim == null) dim = p.vector.length;
        else if (p.vector.length !== dim) throw validationError("dimension mismatch");
      }
      if (body.points.length) {
        const c = getColl(name);
        if (c.dim == null) c.dim = dim;
        for (const p of body.points) applyPoint(name, p);
        appendPoints(name, body.points);
      }
      return sendJson(res, 200, { ok: true, upserted: body.points.length });
    }

    // search: POST /search { collection, vector, topK, filter }
    if (req.method === "POST" && u.pathname === "/search") {
      const body = await readBody(req);
      if (!isPlainObject(body)) throw validationError("invalid body");
      const name = body.collection || "default";
      if (!isValidCollectionName(name)) throw validationError("invalid collection");
      const topK = Math.min(100, Math.max(1, parseInt(body.topK, 10) || 5));
      if (!isValidVector(body.vector)) return sendJson(res, 400, { error: "vector required" });
      if (body.filter !== undefined && body.filter !== null && !isPlainObject(body.filter)) {
        throw validationError("invalid filter");
      }
      const c = collections.get(name);
      if (c && c.dim != null && body.vector.length !== c.dim) {
        throw validationError("dimension mismatch");
      }
      const result = search(name, body.vector, topK, body.filter || null);
      return sendJson(res, 200, { result });
    }

    sendJson(res, 404, { error: "not found" });
  } catch (e) {
    const code = e && Number.isInteger(e.statusCode) ? e.statusCode : 500;
    try {
      sendJson(res, code, { error: code < 500 ? (e.message || "bad request") : "internal error" });
    } catch { /* 接続断 */ }
  }
});

loadAndCompact();
server.listen(PORT, "0.0.0.0", () => console.log(`[pi-vector] listening on :${PORT} (data: ${DATA_FILE})`));
