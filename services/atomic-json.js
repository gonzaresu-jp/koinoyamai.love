const fs = require('fs');
const path = require('path');

// JSON 状態ファイル用の小さな read-modify-write ヘルパー。
// 一時ファイル + rename で途中のJSONを見せず、同一プロセス内では更新を直列化する。
const queues = new Map();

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
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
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
  const settled = next.finally(() => {
    if (queues.get(file) === settled) queues.delete(file);
  });
  queues.set(file, settled);
  return next;
}

module.exports = { readJson, writeJsonAtomic, updateJson };
