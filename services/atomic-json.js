const fs = require('fs');
const path = require('path');

// JSON 状態ファイル用の小さな read-modify-write ヘルパー。
// 一時ファイル + rename で途中のJSONを見せず、同一プロセス内では更新を直列化する。
const queues = new Map();
let tmpSeq = 0;

function readJson(file, fallback = {}) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' ? value : fallback;
  } catch (_) {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // 同一 ms・ロック無しの直接呼び出しでも衝突しないよう連番と乱数を付ける
  tmpSeq = (tmpSeq + 1) % Number.MAX_SAFE_INTEGER;
  const rand = Math.random().toString(36).slice(2, 10);
  const tmp = `${file}.${process.pid}.${Date.now()}.${tmpSeq}.${rand}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
  }
}

async function acquireLock(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  for (let attempt = 0; attempt < 300; attempt++) {
    try {
      fs.mkdirSync(lock);
      return () => { try { fs.rmdirSync(lock); } catch (_) {} };
    } catch (e) {
      // 壊れたプロセスが残したロックだけは回収する。
      try {
        const age = Date.now() - fs.statSync(lock).mtimeMs;
        if (age > 30_000) fs.rmdirSync(lock);
      } catch (_) {}
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  throw new Error(`timed out acquiring JSON lock: ${file}`);
}

function updateJson(file, updater, fallback = {}) {
  const previous = queues.get(file) || Promise.resolve();
  const next = previous.catch(() => {}).then(() => {
    return acquireLock(file).then(release => {
      try {
        const current = readJson(file, fallback);
        const updated = updater(current) || current;
        writeJsonAtomic(file, updated);
        return updated;
      } finally { release(); }
    });
  });
  // キュー保持用 Promise は拒否を握りつぶす（呼び出し側には next をそのまま返すので
  // エラーは呼び出し側で扱える。settled 側が unhandledRejection にならないようにする）。
  const settled = next.catch(() => {}).finally(() => {
    if (queues.get(file) === settled) queues.delete(file);
  });
  queues.set(file, settled);
  return next;
}

// 同一プロセス内で先行している updateJson の完了を待ってから読む。
// fire-and-forget の書込み直後に同期読込して古い内容を掴む競合を防ぐ。
async function readJsonFresh(file, fallback = {}) {
  const pending = queues.get(file);
  if (pending) await pending; // settled は拒否しない
  return readJson(file, fallback);
}

module.exports = { readJson, readJsonFresh, writeJsonAtomic, updateJson };
