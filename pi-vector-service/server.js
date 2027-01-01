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
const REQUESTED_HOST = process.env.HOST || "";
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data", "vectors.jsonl");
// 1 リクエストの上限は「点数」と「本文サイズ」の 2 つ。両者が矛盾しないよう、
// MAX_POINTS_PER_REQUEST 点 × 768 次元（本番の埋め込み次元）＋ payload が MAX_BODY_BYTES に余裕をもって収まる値にする。
// 実測（768 次元・日本語 payload 約 2.3KB/点）: 100 点 ≈ 1.8MiB / 200 点 ≈ 3.6MiB / 1000 点 ≈ 17.8MiB。
// 呼び出し側の既定バッチは services/vector-sync.js = 100、services/minutes-sync.js = 200。
const MAX_POINTS_PER_REQUEST = 1000;
const MAX_BODY_BYTES = Math.max(1024, parseInt(process.env.MAX_BODY_BYTES || "", 10) || 32 * 1024 * 1024);
const MAX_VECTOR_DIM = 8192;
// 413 応答後に残りの本文を読み捨てる時間の上限（終わらない本文で接続を握られないように）
const OVERSIZE_DRAIN_MS = 5000;

// collections[name] = { dim, points: Map<id, {vector:number[], norm:number, payload:object}> }
const collections = new Map();

function ensureDir(file) {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

let tmpSeq = 0;
const READ_CHUNK_BYTES = 4 * 1024 * 1024;
const WRITE_FLUSH_BYTES = 1 * 1024 * 1024;

// JSONL を 1 行ずつストリーミング読み込みする。
// fs.readFileSync(..., "utf8") はファイルが V8 最大文字列長（約 512MiB = 0x1fffffe8）を
// 超えると ERR_STRING_TOO_LONG で起動クラッシュするため、4MiB チャンクの readSync で改行分割する。
function forEachJsonlLine(filePath, onLine) {
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let remainder = Buffer.alloc(0);
  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      let start = 0;
      while (start < bytesRead) {
        const nl = buf.indexOf(0x0a, start);
        if (nl === -1 || nl >= bytesRead) break;
        const slice = buf.subarray(start, nl);
        const lineBuf = remainder.length ? Buffer.concat([remainder, slice]) : slice;
        remainder = Buffer.alloc(0);
        if (lineBuf.length > 0) onLine(lineBuf.toString("utf8"));
        start = nl + 1;
      }
      if (start < bytesRead) {
        const tail = buf.subarray(start, bytesRead);
        remainder = remainder.length ? Buffer.concat([remainder, tail]) : Buffer.from(tail);
      }
    }
    if (remainder.length > 0) onLine(remainder.toString("utf8"));
  } finally {
    fs.closeSync(fd);
  }
}

// Buffer を全バイト書き切るまで fs.writeSync を繰り返す。
// ディスク満杯や RLIMIT_FSIZE 等で短い書込み（short write）が起きても途中欠損のまま
// 成功扱いせず、残り書込み時の OS 例外または 0 バイト返却で必ず例外にして元ファイルを保護する。
function writeAllSync(fd, data, writeSyncFn = fs.writeSync) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
  let offset = 0;
  while (offset < buf.length) {
    const written = writeSyncFn(fd, buf, offset, buf.length - offset);
    if (!Number.isInteger(written) || written <= 0) {
      const err = new Error(`short write: wrote ${offset}/${buf.length} bytes`);
      err.code = "EIO";
      throw err;
    }
    offset += written;
  }
}

// 同一ディレクトリの一時ファイルへ書いてから rename し、途中失敗で JSONL が壊れないようにする。
// 全量を書き直すのでコストはファイルサイズに比例する。起動時のコンパクション（loadAndCompact）専用で、
// リクエストごとの追記（appendPoints）では使わない。
// contentOrWriter に関数を渡すと、1 行ずつチャンク書き出しを行う（out.join("\n") による 512MiB 超の
// ERR_STRING_TOO_LONG を防ぐ）。
function writeFileAtomic(contentOrWriter, targetFile = DATA_FILE, opts = {}) {
  const writeSyncFn = opts.writeSyncFn || fs.writeSync;
  ensureDir(targetFile);
  const tmp = `${targetFile}.tmp-${process.pid}-${Date.now()}-${tmpSeq++}`;
  let fd = null;
  try {
    if (typeof contentOrWriter === "function") {
      fd = fs.openSync(tmp, "w");
      let pending = [];
      let pendingBytes = 0;
      const flush = () => {
        if (!pending.length) return;
        const chunk = pending.join("");
        pending = [];
        pendingBytes = 0;
        writeAllSync(fd, chunk, writeSyncFn);
      };
      const writeChunk = (str) => {
        if (!str) return;
        pending.push(str);
        pendingBytes += Buffer.byteLength(str, "utf8");
        if (pendingBytes >= WRITE_FLUSH_BYTES) flush();
      };
      contentOrWriter(writeChunk);
      flush();
      fs.closeSync(fd);
      fd = null;
    } else {
      fd = fs.openSync(tmp, "w");
      writeAllSync(fd, contentOrWriter, writeSyncFn);
      fs.closeSync(fd);
      fd = null;
    }
    fs.renameSync(tmp, targetFile);
  } catch (e) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* 既に閉じている */ }
    }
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
// 512MiB を超える JSONL でも V8 文字列長上限（ERR_STRING_TOO_LONG）に達しないよう、
// 読み込み・書き戻しともに 1 行単位のストリーミング処理で行う。
function loadAndCompact() {
  ensureDir(DATA_FILE);
  if (fs.existsSync(DATA_FILE)) {
    let loaded = 0;
    forEachJsonlLine(DATA_FILE, (line) => {
      if (!line.trim()) return;
      try {
        const rec = JSON.parse(line);
        if (rec.collection && rec.id != null && Array.isArray(rec.vector)) {
          const c = getColl(rec.collection);
          if (c.dim == null) c.dim = rec.vector.length;
          applyPoint(rec.collection, rec);
          loaded++;
        }
      } catch { /* 壊れた行はスキップ */ }
    });
    // コンパクション（最新状態のみで一時ファイルへストリーミング書き直し→rename）
    let compacted = 0;
    writeFileAtomic((writeChunk) => {
      for (const [name, c] of collections) {
        for (const [id, pt] of c.points) {
          writeChunk(JSON.stringify({ collection: name, id, vector: pt.vector, payload: pt.payload }) + "\n");
          compacted++;
        }
      }
    });
    console.log(`[pi-vector] loaded ${loaded} points, compacted to ${compacted}`);
  }
}

// 追記失敗（ENOSPC 等）で最終行が途中で切れている可能性があるときに立てる。
// 次の追記の先頭に改行を入れ、壊れた行に新しいレコードが連結されるのを防ぐ（壊れた行は起動時に読み飛ばされる）。
let appendMayBePartial = false;

// JSONL へ追記する。既存ファイルは読まず、改行終端の 1 バッファを appendFileSync で書くだけ
// （ファイルサイズに依存しない一定コスト。全量の読み直し・書き直しはしない）。
// 途中でプロセスが落ちて最終行が欠けても、起動時の loadAndCompact が壊れた行を捨てて書き直す。
function appendPoints(name, points) {
  if (!points.length) return;
  const out = points.map(p => JSON.stringify({ collection: name, id: p.id, vector: p.vector, payload: p.payload || {} }));
  const chunk = (appendMayBePartial ? "\n" : "") + out.join("\n") + "\n";
  try {
    fs.appendFileSync(DATA_FILE, chunk);
    appendMayBePartial = false;
  } catch (e) {
    appendMayBePartial = true;
    throw e;
  }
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

function sendJson(res, code, obj, extraHeaders) {
  if (res.destroyed || res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json", ...(extraHeaders || {}) });
  res.end(body);
}

// --- 認証・待ち受け先の決定（issue #283）---
// API_KEY が無い構成で外部インターフェースへlistenすると、誰でもベクトルDBを
// 読み書きできる（fail-open）。キー未設定時は loopback のみ、外部指定時は起動拒否。
function isLoopbackHost(host) {
  const h = String(host || "").toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

function resolveBindHost({ apiKey, host = "" } = {}) {
  if (apiKey) return String(host || "") || "0.0.0.0";
  if (host && !isLoopbackHost(host)) return null; // キー無しで外部公開はしない
  return "127.0.0.1";
}

// 定数時間比較（文字列の == はタイミング差でキーが推測される）
function isAuthorized(provided, apiKey) {
  const a = Buffer.from(String(provided || ""));
  const b = Buffer.from(String(apiKey || ""));
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

function payloadTooLarge() {
  const err = new Error("payload too large");
  err.statusCode = 413;
  return err;
}

// 上限超過で読むのをやめたリクエストの残り本文を、バッファせずに読み捨てる。
// 読み捨てないと 413 応答が届く前にソケットが詰まる/RST になる。一方で終わらない本文に接続を
// 握られないよう、OVERSIZE_DRAIN_MS を過ぎたら破棄する（応答側は Connection: close で再利用させない）。
function drainOversizeRequest(req) {
  if (req.complete || req.destroyed) return;
  const timer = setTimeout(() => req.destroy(), OVERSIZE_DRAIN_MS);
  timer.unref();
  const clear = () => clearTimeout(timer);
  req.once("end", clear);
  req.once("close", clear);
  req.on("error", () => { /* 読み捨て中の切断は無視 */ });
  req.resume();
}

// 上限超過・中断・不正 JSON でも Promise を必ず reject してハングさせない
function readBody(req) {
  return new Promise((resolve, reject) => {
    let chunks = [];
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
    const rejectTooLarge = () => {
      chunks = [];
      finish(reject, payloadTooLarge());
      drainOversizeRequest(req);
    };
    const onData = (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) return rejectTooLarge();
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
    // Content-Length で上限超過が分かるなら本文を受け取る前に断る
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return rejectTooLarge();
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    // 認証（/health 以外）。キー設定時は必須。未設定時は loopback 限定で起動するため
    // ローカル利用は従来どおり許可する（issue #283）。
    if (req.url !== "/health" && API_KEY && !isAuthorized(req.headers["x-api-key"], API_KEY)) {
      return sendJson(res, 401, { error: "unauthorized" });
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
      // 413 は本文を途中までしか読んでいないため、keep-alive で同じ接続を再利用させない
      const headers = code === 413 ? { Connection: "close" } : undefined;
      sendJson(res, code, { error: code < 500 ? (e.message || "bad request") : "internal error" }, headers);
    } catch { /* 接続断 */ }
  }
});

function start() {
  const bindHost = resolveBindHost({ apiKey: API_KEY, host: REQUESTED_HOST });
  if (!bindHost) {
    console.error("[pi-vector] API_KEY 未設定のまま外部インターフェースへの待ち受けが指定されたため起動を拒否しました");
    process.exit(1);
  }
  if (!API_KEY) {
    console.warn("[pi-vector] API_KEY 未設定: loopback (127.0.0.1) のみで待ち受けます");
  }
  loadAndCompact();
  server.listen(PORT, bindHost, () => console.log(`[pi-vector] listening on ${bindHost}:${PORT} (data: ${DATA_FILE})`));
}

module.exports = { resolveBindHost, isAuthorized, isLoopbackHost, _test: { forEachJsonlLine, writeFileAtomic, writeAllSync, READ_CHUNK_BYTES } };
if (require.main === module) start();
