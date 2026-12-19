"use strict";
/**
 * services/honeyfmt.js — nginx の honeyfmt（honey.log）1 行のパーサ（watcher と集計で共有）
 *
 * 形式（scripts/nginx/templates/nginx.conf.tmpl の log_format honeyfmt）:
 *   v2（現行）: サーバが決める固定フィールド（時刻・接続元・status・bytes）を**先頭**に置き、
 *               クライアント由来の値（uri / CF ヘッダ / XFF / リクエスト行 / Referer / UA）は
 *               すべて二重引用符で囲んで後ろに並べる。
 *     <time> ip=<remote> st=<3桁> bytes=<数字> uri="…" cf="…" xff="…" req="…" ref="…" ua="…"
 *   legacy   : 旧形式（cf= が引用符なし・st= が XFF より後ろ）。ローテート済みログ用に読む。
 *     <time> ip=<remote> cf=<…> xff="…" st=<3桁> uri=<…> bytes=<数字> …
 *
 * なぜ v2 にしたか（#284 SEC-10）:
 *   旧形式は CF-Connecting-IP（引用符なし）や X-Forwarded-For が st= / uri= より前にあり、
 *   これらはクライアントが任意に送れるため、ヘッダの中に `st=` / `uri=` を紛れ込ませると
 *   「最初に見つかった st=」で読む解析が騙されて検知を回避できた。
 *   v2 は先頭から**固定順・行全体アンカー**で読むので、クライアント由来の値で解析は変わらない。
 *   nginx の escape=default は `"` と `\` を `\xHH` にするため、引用符内に実の `"` は現れない。
 */

const Q = '((?:[^"\\\\]|\\\\.)*)';
const V2_RE = new RegExp(
  `^(\\S+) ip=(\\S+) st=(\\d{3}) bytes=(\\d+) uri="${Q}" cf="${Q}" xff="${Q}" req="${Q}" ref="${Q}" ua="${Q}"\\s*$`
);
// 旧形式。`uri` は `$uri`（デコード済み）なので実空白を含み得る → ` bytes=` の手前までを取る。
const LEGACY_PREFIX_RE = /^(\S+) ip=(\S+) cf=(\S+) xff="((?:[^"\\]|\\.)*)" st=(\d{3}) uri=(.+?) bytes=(\d+)(?: |$)/;
const LEGACY_REQ_RE = /\breq="((?:[^"\\]|\\.)*)"/;
const LEGACY_UA_RE = /\bua="((?:[^"\\]|\\.)*)"\s*$/;

/**
 * nginx のログエスケープを戻す。
 * `escape=default` では `"` や制御文字が `\xHH` になる（`\"` 形式でも来る）。
 */
function unescapeLogValue(s) {
  return String(s || "")
    // 連続する \xHH はまとめて UTF-8 として戻す（$uri の日本語などが文字化けしないように）
    .replace(/(?:\\x[0-9a-fA-F]{2})+/g, (run) => Buffer.from(run.replace(/\\x/g, ""), "hex").toString("utf8"))
    .replace(/\\"/g, "\"")
    .replace(/\\\\/g, "\\");
}

/**
 * honeyfmt の 1 行をパースする。どちらの形式にも一致しなければ null。
 * @returns {null | {format: "v2"|"legacy", time: string, remote: string, status: number,
 *   bytes: number, uri: string, cf: string, xff: string, req: string|null, ref: string|null, ua: string|null}}
 */
function parseHoneyLine(line) {
  const s = String(line == null ? "" : line).replace(/\r$/, "");
  const m = V2_RE.exec(s);
  if (m) {
    return {
      format: "v2",
      time: m[1],
      remote: m[2],
      status: Number(m[3]),
      bytes: Number(m[4]),
      uri: unescapeLogValue(m[5]),
      cf: unescapeLogValue(m[6]) || "-",
      xff: unescapeLogValue(m[7]) || "-",
      req: unescapeLogValue(m[8]),
      ref: unescapeLogValue(m[9]),
      ua: unescapeLogValue(m[10]),
    };
  }
  const l = LEGACY_PREFIX_RE.exec(s);
  if (l) {
    const req = LEGACY_REQ_RE.exec(s);
    const ua = LEGACY_UA_RE.exec(s);
    return {
      format: "legacy",
      time: l[1],
      remote: l[2],
      cf: l[3],
      xff: unescapeLogValue(l[4]) || "-",
      status: Number(l[5]),
      uri: l[6],
      bytes: Number(l[7]),
      req: req ? unescapeLogValue(req[1]) : null,
      ref: null,
      ua: ua ? unescapeLogValue(ua[1]) : null,
    };
  }
  return null;
}

module.exports = { parseHoneyLine, unescapeLogValue, V2_RE, LEGACY_PREFIX_RE };
