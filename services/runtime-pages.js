"use strict";

/**
 * 実行時ページ（脱 PHP）: トップ（index）と配信アーカイブ（archive）の HTML を、Node が最新の JSON から書き出す。
 *
 * これらのページは初期表示（検索エンジン向けの本文）に、history.json（最新の通知）と archive-snapshot.json
 * （直近のアーカイブ）の中身を埋め込む。以前は PHP がアクセスのたびに JSON を読んでいたが、JSON を書くのは
 * この Node なので、書いたタイミングで HTML も作れば静的ファイルとして配信できる（php-fpm 不要）。
 *
 * - 組み立ては scripts/build/render-pages.mjs（ビルドと同じ部品・同じ規則）。元ファイルは webui/pages/{index,archive}.html
 * - 出力は webui/index.html・webui/archive.html（git 管理外）。nginx は無ければビルド時の控え
 *   webui/{index,archive}.fallback.html（データ無し。JS が読み込み後に描画する）を返す
 * - 書き出しは一時ファイル → rename（読み取りと重なっても壊れた HTML を返さない）
 * - **start() を呼んだプロセスだけが書き出す**（server.js が呼ぶ）。require しただけでは何もしない
 *   （回帰テストの基盤プロセスが services を require しても作業ツリーを書き換えないため）
 * - RUNTIME_PAGES_DIR で出力先を変えられる（回帰テストは一時ディレクトリに書く）
 * - 組み立てに失敗したら古い <name>.html を消して控えに落とす（古いマークアップ・古い ?v= を出し続けない）
 * - ページごとの最後の書き出し結果を status() で返す（server.js が /api/health の runtimePages に出す）
 */

const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const ctx = require("./context");
const { writeBufferAtomic } = require("./atomic-write");

const OUT_DIR = process.env.RUNTIME_PAGES_DIR || path.join(__dirname, "..", "webui");
const RENDERER = path.join(__dirname, "..", "scripts", "build", "render-pages.mjs");
// ページごとに必要な JSON だけを読む（index を作るたびに 500KB 近い archive-snapshot を読まない）
const PAGES = {
  index: { file: "index.html", paths: () => ({ history: ctx.HISTORY_JSON_PATH }) },
  archive: { file: "archive.html", paths: () => ({ archive: ctx.ARCHIVE_SNAPSHOT_JSON_PATH }) },
};
const DEBOUNCE_MS = 1000;

let started = false;
let rendererPromise = null;
const timers = {};
const state = {}; // name -> { ok, message?, at }: 最後の書き出し結果（status() で health に出す）

function renderer() {
  if (!rendererPromise) {
    rendererPromise = import(pathToFileURL(RENDERER).href).catch((e) => {
      rendererPromise = null; // 失敗したら次の回に読み直す
      throw e;
    });
  }
  return rendererPromise;
}

async function regenerate(name) {
  const page = PAGES[name];
  if (!page) throw new Error(`unknown runtime page: ${name}`);
  const out = path.join(OUT_DIR, page.file);
  try {
    const mod = await renderer();
    const html = mod.renderRuntimePage(page.file, page.paths());
    await writeBufferAtomic(out, Buffer.from(html, "utf8"));
    state[name] = { ok: true, at: Date.now() };
  } catch (e) {
    // 古い HTML を残すと、更新されないページを配信し続ける。消して控え（CI が最新を保証）に落とす
    try { fs.unlinkSync(out); } catch (_) {}
    state[name] = { ok: false, message: e && e.message ? e.message : String(e), at: Date.now() };
    throw e;
  }
}

/** 連続した更新は 1 秒まとめてから書き出す。start() 前は何もしない */
function schedule(name) {
  if (!started) return;
  if (timers[name]) clearTimeout(timers[name]);
  timers[name] = setTimeout(() => {
    timers[name] = null;
    regenerate(name).catch((e) => console.error(`[runtime-pages] ${name} の書き出しに失敗（控えに切り替え）:`, e && e.message ? e.message : e));
  }, DEBOUNCE_MS);
  if (typeof timers[name].unref === "function") timers[name].unref();
}

/** 書き出しを有効にし、起動時に一度書き出す（JSON があれば最新の内容で、無ければデータ無しで） */
function start() {
  if (started) return;
  started = true;
  for (const name of Object.keys(PAGES)) schedule(name);
}

/** ページごとの最後の書き出し結果（server.js が /api/health の runtimePages に出す） */
function status() {
  const out = {};
  for (const name of Object.keys(PAGES)) {
    const s = state[name];
    out[name] = s
      ? (s.ok ? "ok" : `error: ${s.message} (${new Date(s.at).toISOString()})`)
      : "pending";
  }
  return out;
}

module.exports = { start, schedule, regenerate, status, OUT_DIR, PAGES };
