// =============================================================================
// 静的ページ生成（脱 PHP の土台）
// =============================================================================
// webui/pages/<name>.html（本文＋先頭のメタ情報）から webui/<name>.html を生成する。
// php-fpm を止めるため、PHP で組み立てていたページを「ビルド時に静的 HTML 化」する。
//
// 構成:
//   - <head> … head.php を JS へ移植した renderHead()（canonical / OGP / JSON-LD）
//   - ヘッダー / フッター … 移行期間中は header.php / footer.php をそのまま読み、
//     ごく限られた PHP 構文だけを置換する（PHP ページと静的ページで同じ部品を共有し、
//     二重管理によるズレを防ぐ）。想定外の PHP 構文が残っていたら失敗させる（fail-closed）。
//   - アセットのキャッシュ更新用 ?v= は filemtime ではなく内容のハッシュ
//     （どのマシンでビルドしても同じ出力になり、CI で「生成物が最新か」を検査できる）。
//   - ドメインは本番固定（https://koinoyamai.love）。staging でも canonical / OGP は本番を指す
//     （staging は X-Robots-Tag: noindex 付きなので索引されない）。
//
// ページ元ファイルの書式（webui/pages/<name>.html）:
//   <!--page
//   { "title": "…", "description": "…", "canonicalPath": "/info/", "extraHead": "<link …>",
//     "bodyAttrs": "id=\"app-body\"" }
//   -->
//   …<body> の中身…（{{header}} / {{footer}} の位置に header.php / footer.php が入る）
//   本文・extraHead・extraHeadEnd・image 中の {{v:/path/from/webui}} は内容ハッシュに置換される。
//   meta の項目: title / description / canonicalPath（必須）/ image / imageAlt / robotsNoindex /
//     extraHead / extraHeadEnd / bodyAttrs / doctype / rawHead（head.php を使わないページは <head> の中身を直書き）
//     faq（[{ q, a }]。本文の {{faq}} に一覧、<head> に FAQPage の JSON-LD）/
//     bare（doctype・<html>・<head> を出さない。wiki の現行構造の再現用）
//
// 使い方:
//   node scripts/build/render-pages.mjs          生成
//   node scripts/build/render-pages.mjs --check  生成物が最新か検査（差分があれば exit 1。CI 用）
// =============================================================================

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WEBUI = join(ROOT, "webui");
const PAGES = join(WEBUI, "pages");
export const SITE = "https://koinoyamai.love";

const SITE_NAME = "まいちゃん通知 | 恋乃夜まい 配信・活動通知サービス";
const DEFAULT_DESC =
  "Koinoya Mai（恋乃夜まい）の配信・活動をリアルタイムで通知する非公式ファンサービス。YouTube・TwitCasting・Twitch・Twitter・Pixiv Fanboxなど複数プラットフォームに対応。配信アーカイブの全文検索・まいAIチャット・非公式wikiなど、推し活を深める機能も揃えています。";

/** webui からの相対パス（先頭 /）のファイル内容ハッシュ（10 桁）。無ければ失敗させる */
export function assetVersion(webPath) {
  const file = join(WEBUI, webPath.replace(/^\/+/, ""));
  if (!existsSync(file)) throw new Error(`アセットが見つかりません: ${webPath}`);
  // 改行コードの違い（Windows の作業ツリーで CRLF になる等）で値が変わらないよう LF に揃えてからハッシュする
  const buf = readFileSync(file);
  const data = /\.(css|js|html|php|json|svg)$/i.test(file) ? Buffer.from(buf.toString("utf8").replace(/\r\n/g, "\n")) : buf;
  return createHash("sha256").update(data).digest("hex").slice(0, 10);
}

/** PHP の htmlspecialchars()（PHP 8.1+ 既定: ENT_QUOTES | ENT_SUBSTITUTE）相当 */
export function h(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/** json_encode(..., JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_HEX_TAG) 相当 */
function jsonLd(obj) {
  return JSON.stringify(obj).replace(/</g, "\\u003C").replace(/>/g, "\\u003E");
}

function expandVersions(text) {
  return text.replace(/\{\{v:([^}]+)\}\}/g, (_, p) => assetVersion(p.trim()));
}

/** updatelogs.php の最新日付（footer.php の $lastUpdatedDate と同じ規則：文字列比較の最大値） */
export function lastUpdatedDate() {
  const src = readFileSync(join(WEBUI, "updatelogs.php"), "utf8");
  const dates = [...src.matchAll(/"date"\s*=>\s*"(\d{4}-\d{2}-\d{2})"/g)].map((m) => m[1]);
  if (!dates.length) throw new Error("updatelogs.php から日付を取得できません");
  return dates.sort().at(-1);
}

/**
 * header.php / footer.php を静的化する。対応する PHP 構文は次だけで、それ以外が残れば失敗する。
 *   - <?= @filemtime(__DIR__ . '/PATH') ?: time(); ?>   → 内容ハッシュ
 *   - <?= htmlspecialchars($lastUpdatedDate) ?>           → updatelogs の最新日付
 *   - footer.php 先頭の $lastUpdatedDate 算出ブロック      → 除去（JS 側で同じ値を算出）
 */
export function renderPhpPartial(name) {
  let src = readFileSync(join(WEBUI, name), "utf8").replace(/\r\n/g, "\n");
  if (name === "footer.php") {
    src = src.replace(/^<\?php\s+require __DIR__ \. "\/updatelogs\.php";[\s\S]*?\?>\s*/, "");
  }
  src = src.replace(
    /<\?=\s*@filemtime\(__DIR__\s*\.\s*'([^']+)'\)\s*\?:\s*time\(\);\s*\?>/g,
    (_, p) => assetVersion(p)
  );
  src = src.replace(/<\?=\s*htmlspecialchars\(\$lastUpdatedDate\)\s*\?>/g, () => h(lastUpdatedDate()));
  if (/<\?/.test(src)) {
    throw new Error(`${name} に静的化できない PHP 構文が残っています（render-pages.mjs の対応を追加すること）`);
  }
  return src;
}

/** head.php の移植。page: { title, description, canonicalPath, image, imageAlt, robotsNoindex, extraHead, extraHeadEnd } */
export function renderHead(page) {
  const canonicalPath = page.canonicalPath;
  if (!canonicalPath || !canonicalPath.startsWith("/")) throw new Error("canonicalPath が必要です");
  const currentUrl = SITE + canonicalPath;
  const title = page.title ? `${page.title} | まいちゃん通知` : SITE_NAME;
  const description = page.description ?? DEFAULT_DESC;
  const image = page.image != null ? expandVersions(page.image) : `${SITE}/social.jpg`;
  const imageAlt = page.imageAlt ?? "まいちゃん通知 ロゴ";
  const noindex = Boolean(page.robotsNoindex);

  const websiteJsonLd = jsonLd({
    "@context": "https://schema.org",
    "@type": "WebSite",
    name: "まいちゃん通知",
    alternateName: ["Koinoya Mai Notification", "恋乃夜まい通知", "恋乃夜まい 通知ダッシュボード"],
    url: `${SITE}/`,
    inLanguage: "ja",
    description: DEFAULT_DESC,
    publisher: { "@type": "Organization", name: "まいちゃん通知 開発チーム" },
    potentialAction: {
      "@type": "SearchAction",
      target: `${SITE}/archive/?q={search_term_string}`,
      "query-input": "required name=search_term_string",
    },
    mainEntity: {
      "@type": "Person",
      name: "恋乃夜まい",
      alternateName: "Koinoya Mai",
      sameAs: [
        "https://www.youtube.com/@koinoyamaich",
        "https://x.com/koinoya_mai",
        "https://twitcasting.tv/c:koinoya_mai",
        "https://www.twitch.tv/koinoya_mai",
      ],
    },
  });
  const breadcrumbJsonLd =
    canonicalPath !== "/" && page.title && !noindex
      ? jsonLd({
          "@context": "https://schema.org",
          "@type": "BreadcrumbList",
          itemListElement: [
            { "@type": "ListItem", position: 1, name: "まいちゃん通知", item: `${SITE}/` },
            { "@type": "ListItem", position: 2, name: page.title, item: currentUrl },
          ],
        })
      : "";

  const v = assetVersion;
  return `<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />

<!-- JSON-LD: 構造化データ（SEO強化） -->
<script type="application/ld+json">${websiteJsonLd}</script>
${breadcrumbJsonLd ? `<script type="application/ld+json">${breadcrumbJsonLd}</script>\n` : ""}
<!-- =====================================================
     SEO: タイトル・概要
     ===================================================== -->
<title>${h(title)}</title>
<meta name="description" content="${h(description)}" />
<meta name="keywords"
  content="恋乃夜まい,koinoyamai,まいちゃん,まいちゃん通知,配信通知,ライブ通知,YouTube通知,TwitCasting,Twitch,Vtuber,バーチャルYouTuber,ファンサイト,配信アーカイブ,文字起こし検索,まいAI,wiki" />

<!-- canonical：重複URLペナルティ防止 -->
<link rel="canonical" href="${h(currentUrl)}" />

<meta name="robots" content="${noindex ? "noindex, follow" : "index, follow"}" />

<!-- =====================================================
     OGP（Open Graph）
     ===================================================== -->
<meta property="og:url" content="${h(currentUrl)}" />
<meta property="og:type" content="website" />
<meta property="og:title" content="${h(title)}" />
<meta property="og:description" content="${h(description)}" />
<meta property="og:site_name" content="まいちゃん通知" />
<meta property="og:image" content="${h(image)}" />
<meta property="og:image:alt" content="${h(imageAlt)}" />
<meta property="og:locale" content="ja_JP" />

<!-- =====================================================
     Twitter Card
     ===================================================== -->
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:site" content="@Yuzuki_Mai_17" />
<meta name="twitter:title" content="${h(title)}" />
<meta name="twitter:description" content="${h(description)}" />
<meta name="twitter:image" content="${h(image)}" />
<meta name="twitter:image:alt" content="${h(imageAlt)}" />

<!-- =====================================================
     iOS / PWA 対応
     ===================================================== -->
<meta name="apple-mobile-web-app-capable" content="yes" />
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
<meta name="apple-mobile-web-app-title" content="まいちゃん通知" />
<meta name="mobile-web-app-capable" content="yes" />

<!-- =====================================================
     アイコン / manifest
     ===================================================== -->
<link rel="icon" href="/icon.webp" />
<link rel="apple-touch-icon" href="/icon-192.webp" />
<link rel="apple-touch-icon" sizes="192x192" href="/icon-192.webp" />
<link rel="apple-touch-icon" sizes="512x512" href="/icon-512.webp" />

<!-- =====================================================
     CSS / 基本アセット
     ===================================================== -->
<link rel="preconnect" href="https://img.icons8.com" />
<link rel="stylesheet" href="/style.min.css?v=${v("/style.min.css")}" />
<link rel="preload" href="/fontawesome-free-7.2.0-web/css/all.min.css" as="style"
  data-async-style="1" crossorigin="anonymous" />
<noscript>
  <link rel="stylesheet" href="/fontawesome-free-7.2.0-web/css/all.min.css" crossorigin="anonymous" />
</noscript>
<link rel="preload" href="/fontawesome-free-7.2.0-web/webfonts/fa-solid-900.woff2" as="font" type="font/woff2"
  crossorigin="anonymous" />
<link rel="preload" href="/fontawesome-free-7.2.0-web/webfonts/fa-regular-400.woff2" as="font" type="font/woff2"
  crossorigin="anonymous" />
<link rel="preload" href="/fontawesome-free-7.2.0-web/webfonts/fa-brands-400.woff2" as="font" type="font/woff2"
  crossorigin="anonymous" />
${expandVersions(page.extraHead ?? "")}

<!-- スマホ用特化スタイル（必ず最後に読み込んでオーバーライドする） -->
<link rel="preload" href="/sp.min.css?v=${v("/sp.min.css")}" as="style" data-async-style="1"
  media="screen and (max-width: 800px)" />
<noscript>
  <link rel="stylesheet" href="/sp.min.css?v=${v("/sp.min.css")}" media="screen and (max-width: 800px)" />
</noscript>

<link rel="stylesheet" href="/css/header.css?v=${v("/css/header.css")}" />

<script src="/js/deferred-styles.js?v=${v("/js/deferred-styles.js")}" defer></script>
${expandVersions(page.extraHeadEnd ?? "")}
`;
}

/** webui/pages/<file> を解析する */
export function parsePageSource(file) {
  const src = readFileSync(join(PAGES, file), "utf8").replace(/\r\n/g, "\n");
  const m = src.match(/^<!--page\s*([\s\S]*?)-->\s*([\s\S]*)$/);
  if (!m) throw new Error(`${file}: 先頭に <!--page {…} --> が必要です`);
  return { meta: JSON.parse(m[1]), body: m[2].trimEnd() };
}

/**
 * ページを組み立てる。本文（<body> の中身）の {{header}} / {{footer}} に共通部品を差し込む。
 * meta.rawHead があれば renderHead() の代わりにそれを <head> の中身にする（head.php を使わないページ用）。
 */
export function renderPage(file) {
  const { meta, body } = parsePageSource(file);
  let out = expandVersions(body);
  if (out.includes("{{header}}")) out = out.replace("{{header}}", () => renderPhpPartial("header.php").trimEnd());
  if (out.includes("{{footer}}")) out = out.replace("{{footer}}", () => renderPhpPartial("footer.php").trimEnd());
  // FAQ（meta.faq: [{ q, a }]）… 本文の {{faq}} に <details> 一覧、<head> 末尾に FAQPage の JSON-LD を出す
  // （質問と回答の単一ソース。検索のリッチリザルトと表示がずれない）
  let faqHead = "";
  if (meta.faq) {
    if (!Array.isArray(meta.faq) || !meta.faq.every((x) => x && typeof x.q === "string" && typeof x.a === "string")) {
      throw new Error(`${file}: faq は [{ "q": "…", "a": "…" }] の配列であること`);
    }
    if (!out.includes("{{faq}}")) throw new Error(`${file}: faq があるのに本文に {{faq}} がありません`);
    out = out.replace("{{faq}}", () =>
      meta.faq
        .map((x) => `<details>\n    <summary>${h(x.q)}</summary>\n    <div class="faq-a">${h(x.a)}</div>\n</details>`)
        .join("\n")
    );
    faqHead = `<script type="application/ld+json">${jsonLd({
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity: meta.faq.map((x) => ({
        "@type": "Question",
        name: x.q,
        acceptedAnswer: { "@type": "Answer", text: x.a },
      })),
    })}</script>\n`;
  }
  if (/\{\{[^}]*\}\}/.test(out)) throw new Error(`${file}: 未対応の差し込み {{…}} が残っています`);
  if (/<\?/.test(out)) throw new Error(`${file}: PHP 構文が残っています`);
  const head = (meta.rawHead != null ? expandVersions(meta.rawHead) + "\n" : renderHead(meta)) + faqHead;
  if (meta.bare) {
    // doctype / <html> / <head> を出さない（wiki.php の現行構造をそのまま再現。ブラウザは互換モードで描画する）。
    // doctype を付けると描画モードが変わり見た目が変わりうるため、付けるときは目視確認のうえ別途行う。
    return `<!-- このファイルは scripts/build/render-pages.mjs が webui/pages/${file} から生成する。直接編集しないこと -->
${head}
<body${meta.bodyAttrs ? " " + meta.bodyAttrs : ""}>
${out}

</body>

</html>
`;
  }
  return `${meta.doctype ?? "<!doctype html>"}
<!-- このファイルは scripts/build/render-pages.mjs が webui/pages/${file} から生成する。直接編集しないこと -->
<html lang="ja">

<head>
${head}</head>

<body${meta.bodyAttrs ? " " + meta.bodyAttrs : ""}>
${out}

</body>

</html>
`;
}

export function listPages() {
  return existsSync(PAGES) ? readdirSync(PAGES).filter((f) => f.endsWith(".html")).sort() : [];
}

/** 全ページを生成して書き出す（build.mjs からも使う） */
export function writePages({ log = true } = {}) {
  for (const file of listPages()) {
    const out = join(WEBUI, file);
    const html = renderPage(file);
    // 手書きの既存ファイル（生成物の印が無いもの）を誤って上書きしない
    if (existsSync(out) && !readFileSync(out, "utf8").includes("scripts/build/render-pages.mjs が webui/pages/")) {
      throw new Error(`webui/${file} は生成物ではない既存ファイルです。内容を確認して移すか削除してから再実行すること`);
    }
    writeFileSync(out, html);
    if (log) console.log(`[render-pages] 生成: webui/${file}`);
  }
}

/** 生成物が最新でないページの一覧 */
export function stalePages() {
  return listPages().filter((file) => {
    const out = join(WEBUI, file);
    const cur = existsSync(out) ? readFileSync(out, "utf8").replace(/\r\n/g, "\n") : null;
    return cur !== renderPage(file);
  }).map((f) => `webui/${f}`);
}

function main() {
  if (!process.argv.includes("--check")) return writePages();
  const stale = stalePages();
  if (stale.length) {
    console.error(`[render-pages] 生成物が古い: ${stale.join(", ")}（npm run build を実行してコミットすること）`);
    process.exit(1);
  }
  console.log("[render-pages] 生成物は最新");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
