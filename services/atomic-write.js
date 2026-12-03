"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");
const { promisify } = require("util");

const gzipAsync = promisify(zlib.gzip);

async function writeBufferAtomic(filePath, buf) {
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true });
  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
  const tmpPath = `${filePath}.tmp.${suffix}`;
  try {
    await fs.promises.writeFile(tmpPath, buf, { mode: 0o644 });
    await fs.promises.rename(tmpPath, filePath);
  } catch (err) {
    try { await fs.promises.unlink(tmpPath); } catch (_) {}
    throw err;
  }
}

/**
 * JSON を一時ファイルへ書き出してから rename で原子置換する。
 * 読み取り（nginx / PHP / Node）と書き込みが重なっても壊れた JSON を返さないため。
 * 既定で `.gz`（gzip 事前圧縮版）も同時にアトミック書き出しする（nginx gzip_static 対応）。
 *
 * @param {string} filePath
 * @param {unknown} data
 * @param {{ gzip?: boolean }} [opts]
 */
async function writeJsonAtomic(filePath, data, { gzip = true } = {}) {
  const payload = typeof data === "string" ? data : JSON.stringify(data);
  const buf = Buffer.from(payload, "utf8");
  await writeBufferAtomic(filePath, buf);
  if (gzip) {
    try {
      const gzBuf = await gzipAsync(buf, { level: 6 });
      await writeBufferAtomic(`${filePath}.gz`, gzBuf);
    } catch (e) {
      // 古い .gz が残ると nginx gzip_static が古い内容を返し続けるため削除する
      try { await fs.promises.unlink(`${filePath}.gz`); } catch (_) {}
      console.warn("[atomic-write] gzip sidecar write skipped:", e && e.message ? e.message : e);
    }
  }
}

/**
 * ディスク上の JSON ファイルを同期的に読み込む（失敗・不在時は null）。
 *
 * @param {string} filePath
 * @returns {any | null}
 */
function readJsonSyncSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

module.exports = { writeJsonAtomic, writeBufferAtomic, readJsonSyncSafe };
