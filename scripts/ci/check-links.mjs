// =============================================================================
// 静的ページのリンクチェック（docs/EVALUATION-CRITERIA.md の「リンクチェック」）
// =============================================================================
// 対象: scripts/build/render-pages.mjs が書き出す webui/*.html（実行時ページは *.fallback.html と、
//       scripts/ci/fixtures/ の固定データで組み立てた版の両方）と、その JSON-LD の URL。
//       /api/ へのリンクは routes/*.js・server.js の app.get と照らして、存在する GET の口かを見る。
// 依存の追加なし（HTML の解析は既存の parse5、HTTP は Node 標準の fetch）。
// cheerio は domutils の脆弱性（修正版が cheerio の依存範囲外）で外した（2026-12-23）。
//
// 内部リンク（/〜 と https://koinoyamai.love/〜）:
//   nginx（scripts/nginx/templates/mai-test.conf.tmpl）と同じ規則でファイルに解決できるかを見る。
//     /            → index.html | index.fallback.html
//     /<name>/     → <name>.html | <name>.fallback.html | <name>/index.html
//     /<name>.php  → <name>.php | <name>.html（静的化済みページは rewrite / 301）
//     それ以外     → webui/<path> のファイル
//   git 管理外（symlink・実行時データ・API・配布物）は link-check.config.json の
//   internalSkipPrefixes / internalSkipSuffixes で除外。既知のリンク切れは knownBroken（警告のみ）。
//   壊れていれば必ず失敗（ネットワークに依存しないので不安定にならない）。
//
// 外部リンク（http/https の他ホスト）:
//   HEAD → 405 等なら GET。最大 3 回まで再試行（指数バックオフ）。
//   - 失敗（exit 1）: 404 / 410、名前解決できない（ドメイン消滅）、401 / 403（ボット拒否なら allowlist へ）
//   - 警告のみ     : 5xx / 429 / タイムアウト / 接続断（相手側の一時障害で PR を落とさない）
//   ボットを弾くホストは link-check.config.json の externalSkipHosts に追加する（問い合わせ自体しない）。
//
// 使い方:
//   node --max-http-header-size=131072 scripts/ci/check-links.mjs   内部 + 外部
//   node scripts/ci/check-links.mjs --internal-only                 内部のみ（オフラインでも動く）
//   ※ YouTube は応答ヘッダが Node 既定の上限（16KB）を超えることがある（UND_ERR_HEADERS_OVERFLOW）。
//     fetch（undici）はこの上限に --max-http-header-size を使うので、外部も見るときは付ける。
// =============================================================================

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import * as parse5 from "parse5";
import { buildOutputName, isRuntimePage, listPages, renderRuntimePage, SITE } from "../build/render-pages.mjs";

// 実行時ページ（index / archive）は本番では Node が最新の JSON で組み立てる。控え（*.fallback.html）は
// データ無しなので、データ由来の部分（通知履歴・アーカイブ一覧・JSON-LD）のリンクを見られない
// （#185: 初期表示のサムネイルが存在しない /api/thumbnail/:id を指していたのを CI が見逃した）。
// そこで固定のデータ（scripts/ci/fixtures/）でも組み立てて、同じ規則で検査する。
const RUNTIME_FIXTURES = {
  history: join(dirname(fileURLToPath(import.meta.url)), "fixtures", "runtime-history.json"),
  archive: join(dirname(fileURLToPath(import.meta.url)), "fixtures", "runtime-archive.json"),
};

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WEBUI = join(ROOT, "webui");
const config = JSON.parse(readFileSync(join(ROOT, "scripts", "ci", "link-check.config.json"), "utf8"));
const INTERNAL_ONLY = process.argv.includes("--internal-only");
const SITE_HOST = new URL(SITE).host;

const RETRIES = 3;
const TIMEOUT_MS = 15000;
const CONCURRENCY = 8;
const UA = "Mozilla/5.0 (compatible; koinoyamai-linkcheck/1.0; +https://github.com/gonzaresu-jp/koinoyamai.love)";
const GH = !!process.env.GITHUB_ACTIONS;

// ---- リンクの収集 ----------------------------------------------------------
// 対象属性。<link rel="preconnect|dns-prefetch"> はオリジンだけの指定で、ページとして存在しないので除外。
const LINK_ATTRS = {
  a: ["href"],
  link: ["href"],
  script: ["src"],
  img: ["src", "srcset"],
  source: ["src", "srcset"],
  iframe: ["src"],
  video: ["src"],
  audio: ["src"],
};
const SKIP_REL = /\b(preconnect|dns-prefetch)\b/i;

// parse5 の木を辿る。<template> の中身は content（document-fragment）配下にある
function* walk(node) {
  yield node;
  if (node.content) yield* walk(node.content);
  for (const child of node.childNodes || []) yield* walk(child);
}
const attrOf = (node, name) => (node.attrs || []).find((a) => a.name === name)?.value;
function textOf(node) {
  let out = "";
  for (const n of walk(node)) if (n.nodeName === "#text") out += n.value;
  return out;
}

/** @returns {Map<string, {page: string, base: string}[]>} href の値（ページの URL で解決済み） → 出現したページ */
function collect() {
  const found = new Map();
  const add = (url, page, base) => {
    // 相対リンク（例: mai.png）は配信 URL（canonical。/test/ なら /test/mai.png）を基準に解決する
    let key;
    try { key = new URL(url, base).href; } catch { key = url; }
    if (/^(#|mailto:|tel:|javascript:|data:|blob:|sms:)/i.test(url)) return;
    if (!found.has(key)) found.set(key, new Set());
    found.get(key).add(page);
  };
  const scan = (html, page) => {
    const elements = [...walk(parse5.parse(html))].filter((n) => n.tagName);
    const canonical = elements.find((el) => el.tagName === "link" && (attrOf(el, "rel") || "").toLowerCase() === "canonical");
    const base = new URL((canonical && attrOf(canonical, "href")) || "/", `${SITE}/`).href;
    for (const el of elements) {
      const attrs = LINK_ATTRS[el.tagName];
      if (!attrs) continue;
      if (el.tagName === "link" && SKIP_REL.test(attrOf(el, "rel") || "")) continue;
      for (const attr of attrs) {
        const raw = (attrOf(el, attr) || "").trim();
        const values = attr === "srcset" ? raw.split(",").map((s) => s.trim().split(/\s+/)[0]) : [raw];
        for (const v of values) if (v) add(v, page, base);
      }
    }
    // JSON-LD の URL（url / thumbnailUrl / image など）。検索エンジンが辿るので同じ規則で見る
    for (const el of elements) {
      if (el.tagName !== "script" || (attrOf(el, "type") || "").toLowerCase() !== "application/ld+json") continue;
      let data;
      try { data = JSON.parse(textOf(el)); } catch { continue; }
      const walkJson = (v, key) => {
        if (typeof v === "string") {
          if (/(^|[a-z])(url|image|logo)$/i.test(key || "") && /^(https?:\/\/|\/)/i.test(v)) add(v, `${page}（JSON-LD）`, base);
        } else if (Array.isArray(v)) v.forEach((x) => walkJson(x, key));
        else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walkJson(x, k);
      };
      walkJson(data, "");
    }
  };
  for (const src of listPages()) {
    const page = buildOutputName(src);
    scan(readFileSync(join(WEBUI, page), "utf8"), page);
    if (isRuntimePage(src)) scan(renderRuntimePage(src, RUNTIME_FIXTURES), `${src}（データ付き）`);
  }
  return found;
}

// ---- API へのリンク ---------------------------------------------------------
// /api/ は Node の API でファイルではない。ルートの定義（routes/*.js・server.js の app.get）と照らして、
// 存在する GET の口かを確かめる（:param は 1 段、* は任意）。
function apiGetRoutes() {
  const files = [join(ROOT, "server.js"), ...readdirSync(join(ROOT, "routes")).filter((f) => f.endsWith(".js")).map((f) => join(ROOT, "routes", f))];
  const re = /app\.get\(\s*(["'`])(\/api\/[^"'`]+)\1/g;
  const out = [];
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    for (const m of src.matchAll(re)) {
      const pattern = m[2].replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\\\*/g, ".*").replace(/:[A-Za-z_]\w*/g, "[^/]+");
      out.push(new RegExp(`^${pattern}/?$`));
    }
  }
  return out;
}
const API_ROUTES = apiGetRoutes();

// ---- 内部リンク -------------------------------------------------------------
const isFile = (p) => existsSync(p) && statSync(p).isFile();

function resolveInternal(pathname) {
  let p;
  try { p = decodeURIComponent(pathname); } catch { p = pathname; }
  const rel = normalize(p.replace(/^\/+/, ""));
  if (rel.startsWith("..")) return false;
  const abs = join(WEBUI, rel);
  if (p === "/") return isFile(join(WEBUI, "index.html")) || isFile(join(WEBUI, "index.fallback.html"));
  if (p.endsWith("/")) {
    const name = rel.replace(/[\\/]+$/, "");
    return isFile(join(WEBUI, `${name}.html`)) || isFile(join(WEBUI, `${name}.fallback.html`)) || isFile(join(abs, "index.html"));
  }
  if (p.endsWith(".php")) return isFile(abs) || isFile(abs.replace(/\.php$/, ".html"));
  return isFile(abs) || isFile(join(abs, "index.html"));
}

function checkInternal(path, pages) {
  if (config.internalSkipPrefixes.some((s) => path.startsWith(s.prefix))) return null;
  if (config.internalSkipSuffixes.some((s) => path.toLowerCase().endsWith(s.suffix))) return null;
  if (path.startsWith("/api/")) {
    if (API_ROUTES.some((r) => r.test(path))) return null;
    return { url: path, pages, reason: "対応する GET の API（routes/*.js・server.js の app.get）が無い" };
  }
  // 実行時ページ（index.html / archive.html）は git 管理外。控え（*.fallback.html）があれば可
  if (resolveInternal(path)) return null;
  return { url: path, pages, reason: "webui/ 配下に対応するファイルが無い" };
}

// ---- 外部リンク -------------------------------------------------------------
const skipHost = (host) =>
  config.externalSkipHosts.find((s) => host === s.host || host.endsWith(`.${s.host}`));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function request(url, method) {
  const res = await fetch(url, {
    method,
    redirect: "follow",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml,*/*;q=0.8", "accept-language": "ja,en;q=0.8" },
  });
  // GET の本文は読まずに捨てる（接続を早く解放する）
  res.body?.cancel().catch(() => {});
  return res.status;
}

/** @returns {{level: "ok"|"fail"|"warn", detail: string}} */
async function checkExternal(url) {
  let last = "";
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try {
      let status = await request(url, "HEAD");
      // HEAD を受け付けない・HEAD だけ別の応答を返すサーバーがあるので GET で確かめ直す
      if (status >= 400) status = await request(url, "GET");
      if (status < 400) return { level: "ok", detail: String(status) };
      last = `HTTP ${status}`;
      if (status === 404 || status === 410) return { level: "fail", detail: last };
      if (status === 401 || status === 403) {
        return { level: "fail", detail: `${last}（ボット拒否なら scripts/ci/link-check.config.json の externalSkipHosts に追加）` };
      }
      // 429 / 5xx 等は再試行
    } catch (e) {
      const code = e?.cause?.code || e?.name || "error";
      last = `${code}: ${e?.cause?.message || e.message}`;
      if (code === "ENOTFOUND") return { level: "fail", detail: `名前解決できない（${last}）` };
    }
    if (attempt < RETRIES) await sleep(1000 * 2 ** attempt);
  }
  return { level: "warn", detail: `${RETRIES} 回試して確認できず（${last}）。一時障害の可能性があるため失敗にはしない` };
}

async function pool(items, n, fn) {
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx]); }
  }));
  return out;
}

// ---- main -------------------------------------------------------------------
const found = collect();
const failures = [];
const warnings = [];
const external = [];
let internalCount = 0;
let skippedExternal = 0;

for (const [raw, pageSet] of found) {
  const pages = [...pageSet].sort();
  let u;
  try { u = new URL(raw); } catch { failures.push({ url: raw, pages, reason: "URL として解釈できない" }); continue; }
  // 既知のリンク切れ（内部はパス、外部は URL で指定）。警告として出し続け、失敗にはしない
  const known = config.knownBroken.find((k) => k.url === (u.host === SITE_HOST ? u.pathname : u.href));
  if (known) { warnings.push({ url: raw, pages, reason: `既知のリンク切れ: ${known.reason}` }); continue; }
  if (u.host === SITE_HOST) {
    internalCount++;
    const f = checkInternal(u.pathname, pages);
    if (f) failures.push(f);
    continue;
  }
  if (!/^https?:$/.test(u.protocol)) continue;
  if (skipHost(u.hostname)) { skippedExternal++; continue; }
  external.push({ url: u.href, pages });
}

// 同じ URL（#以降違い）を 1 回にまとめる
const externalUniq = [...new Map(external.map((e) => [e.url.replace(/#.*$/, ""), e])).values()];
if (!INTERNAL_ONLY) {
  const results = await pool(externalUniq, CONCURRENCY, async (e) => ({ ...e, ...(await checkExternal(e.url)) }));
  for (const r of results) {
    if (r.level === "fail") failures.push({ url: r.url, pages: r.pages, reason: r.detail });
    else if (r.level === "warn") warnings.push({ url: r.url, pages: r.pages, reason: r.detail });
  }
}

const pagesText = (p) => p.map((x) => `webui/${x}`).join(", ");
for (const w of warnings) {
  console.log(`${GH ? "::warning title=リンクチェック（一時的な失敗）::" : "[警告] "}${w.url} — ${w.reason}（${pagesText(w.pages)}）`);
}
for (const f of failures) {
  console.log(`${GH ? "::error title=リンク切れ::" : "[NG] "}${f.url} — ${f.reason}（${pagesText(f.pages)}）`);
}
console.log(
  `[check-links] ページ ${listPages().length} / 内部 ${internalCount} / 外部 ${INTERNAL_ONLY ? "（未確認: --internal-only）" : externalUniq.length}` +
  ` / 外部除外（allowlist）${skippedExternal} / 警告 ${warnings.length} / 失敗 ${failures.length}`,
);
process.exit(failures.length ? 1 : 0);
