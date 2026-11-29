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
 * - RUNTIME_PAGES_DIR で出力先を変えられる（回帰テストは一時ディレクトリに書き、作業ツリーを汚さない）
 */

const path = require("path");
const { pathToFileURL } = require("url");
const ctx = require("./context");
const { writeBufferAtomic } = require("./atomic-write");

const OUT_DIR = process.env.RUNTIME_PAGES_DIR || path.join(__dirname, "..", "webui");
const RENDERER = path.join(__dirname, "..", "scripts", "build", "render-pages.mjs");
const PAGES = { index: "index.html", archive: "archive.html" };
const DEBOUNCE_MS = 1000;

let rendererPromise = null;
const timers = {};

function renderer() {
  if (!rendererPromise) rendererPromise = import(pathToFileURL(RENDERER).href);
  return rendererPromise;
}

async function regenerate(name) {
  const file = PAGES[name];
  if (!file) throw new Error(`unknown runtime page: ${name}`);
  const mod = await renderer();
  const html = mod.renderRuntimePage(file, {
    history: ctx.HISTORY_JSON_PATH,
    archive: ctx.ARCHIVE_SNAPSHOT_JSON_PATH,
  });
  await writeBufferAtomic(path.join(OUT_DIR, file), Buffer.from(html, "utf8"));
}

/** 連続した更新は 1 秒まとめてから書き出す */
function schedule(name) {
  if (timers[name]) clearTimeout(timers[name]);
  timers[name] = setTimeout(() => {
    timers[name] = null;
    regenerate(name).catch((e) => console.error(`[runtime-pages] ${name} error:`, e && e.message ? e.message : e));
  }, DEBOUNCE_MS);
  if (typeof timers[name].unref === "function") timers[name].unref();
}

// 起動時に一度書き出す（JSON が既にあれば最新の内容で、無ければデータ無しで。デプロイ直後の空白を作らない）
const startupTimer = setTimeout(() => {
  for (const name of Object.keys(PAGES)) schedule(name);
}, 2000);
if (typeof startupTimer.unref === "function") startupTimer.unref();

module.exports = { schedule, regenerate, OUT_DIR, PAGES };
