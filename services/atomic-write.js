"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

/**
 * JSON を一時ファイルへ書き出してから rename で原子置換する。
 * 読み取り（nginx / PHP / Node）と書き込みが重なっても壊れた JSON を返さないため。
 *
 * @param {string} filePath
 * @param {unknown} data
 */
async function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true });
  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
  const tmpPath = `${filePath}.tmp.${suffix}`;
  const payload = typeof data === "string" ? data : JSON.stringify(data);
  try {
    await fs.promises.writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o644 });
    await fs.promises.rename(tmpPath, filePath);
  } catch (err) {
    try { await fs.promises.unlink(tmpPath); } catch (_) {}
    throw err;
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

module.exports = { writeJsonAtomic, readJsonSyncSafe };
