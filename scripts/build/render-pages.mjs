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
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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

/**
 * ページ元に書ける差し込み記法だけを許可する。
 * 履歴・アーカイブ・更新ログなどの本文は外部データなので、これらを展開した
 * 後に {{...}} を探すと本文中の文字列までテンプレートと誤認してしまう。
 */
function assertTemplateSkeleton(text, file, meta) {
  const allowed = new Set(["{{logs}}"]);
  if (meta.runtime === "history") allowed.add("{{history}}");
  if (meta.runtime === "archive") allowed.add("{{archive}}");
  if (meta.faq) allowed.add("{{faq}}");

  const dlPlaceholder = /^\{\{dl:\w+\}\}$/;
  const dlIfOpen = /^<!--dl-if:\w+-->$/;
  const wikiPlaceholder = /^\{\{wiki:\w+\}\}$/;
  const wikiSingleUse = new Set(["{{wiki:history}}", "{{wiki:sources}}"]);
  const tokens = [...text.matchAll(/\{\{[^}]*\}\}|<!--dl-[^>]*-->/g)].map((m) => m[0]);
  const seenPlaceholders = new Set();
  let dlIfOpenCount = 0;
  let dlElseInBlock = false;
  const reject = (token) => {
    throw new Error(`${file}: 未対応の差し込み ${token} が残っています`);
  };

  for (const token of tokens) {
    const isDlPlaceholder = meta.download && dlPlaceholder.test(token);
    const isWikiPlaceholder = meta.wiki && wikiPlaceholder.test(token);
    if (allowed.has(token) || isDlPlaceholder) {
      if (seenPlaceholders.has(token)) {
        throw new Error(`${file}: 差し込み ${token} が重複しています`);
      }
      seenPlaceholders.add(token);
      continue;
    }
    if (isWikiPlaceholder) {
      if (wikiSingleUse.has(token) && seenPlaceholders.has(token)) {
        throw new Error(`${file}: 差し込み ${token} が重複しています`);
      }
      seenPlaceholders.add(token);
      continue;
    }
    if (meta.download && dlIfOpen.test(token)) {
      if (dlIfOpenCount > 0) throw new Error(`${file}: <!--dl-if:…--> は入れ子にできません`);
      dlIfOpenCount = 1;
      dlElseInBlock = false;
      continue;
    }
    if (meta.download && token === "<!--dl-else-->") {
      if (dlIfOpenCount === 0 || dlElseInBlock) reject(token);
      dlElseInBlock = true;
      continue;
    }
    if (meta.download && token === "<!--dl-end-->") {
      if (dlIfOpenCount === 0) reject(token);
      dlIfOpenCount = 0;
      dlElseInBlock = false;
      continue;
    }
    reject(token);
  }
  if (dlIfOpenCount > 0) {
    throw new Error(`${file}: 閉じられていない <!--dl-if:…--> があります`);
  }
}

/**
 * 更新履歴（webui/updatelogs.json）。新しい順の配列で、各要素は
 *   { "date": "YYYY-MM-DD", "lines"?: "59,112", "details": { "fix"|"add"|"change": [文字列…] } | [文字列…], "image"?: "/x.png",
 *     "evaluation"?: { "total": 3.9, "target": 4.0, "previous"?: 3.39, "summary"?: "…", "link"?: "https://…",
 *                      "rows": [{ "name": "…", "weight": 25, "score": 3.8 | null, "note"?: "…" }…] } }
 *   evaluation は定期評価（docs/EVALUATION-CRITERIA.md）の結果。logs ページに点数表として出す。
 * 形が崩れていたらビルドを失敗させる（logs ページとフッターの両方が壊れるため）。
 */
function validateEvaluation(e, where) {
  const num = (v) => typeof v === "number" && Number.isFinite(v);
  const score = (v) => num(v) && v >= 1 && v <= 5;
  if (!e || typeof e !== "object") throw new Error(`${where}: オブジェクトであること`);
  if (!score(e.total)) throw new Error(`${where}.total: 1〜5 の数値`);
  if (!score(e.target)) throw new Error(`${where}.target: 1〜5 の数値`);
  if (e.previous != null && !score(e.previous)) throw new Error(`${where}.previous: 1〜5 の数値`);
  if (e.summary != null && typeof e.summary !== "string") throw new Error(`${where}.summary: 文字列`);
  if (e.link != null && !(typeof e.link === "string" && /^https:\/\//.test(e.link))) throw new Error(`${where}.link: https:// で始まる URL`);
  if (!Array.isArray(e.rows) || !e.rows.length) throw new Error(`${where}.rows: 空でない配列`);
  e.rows.forEach((r, j) => {
    const w = `${where}.rows[${j}]`;
    if (!r || typeof r.name !== "string" || !r.name) throw new Error(`${w}.name: 文字列`);
    if (!num(r.weight) || r.weight <= 0) throw new Error(`${w}.weight: 正の数（%）`);
    if (r.score !== null && !score(r.score)) throw new Error(`${w}.score: 1〜5 の数値か null（未評価）`);
    if (r.note != null && typeof r.note !== "string") throw new Error(`${w}.note: 文字列`);
  });
}

/** 定期評価の点数表（logs ページの更新カードの中に出す。docs/EVALUATION-CRITERIA.md） */
function renderEvaluation(e) {
  const fmt = (v) => {
    const t = (Math.round(v * 100) / 100).toFixed(2);
    return t.endsWith("0") ? t.slice(0, -1) : t; // 3.40 → 3.4 / 3.39 → 3.39 / 4.00 → 4.0
  };
  const pct = (v) => r1(Math.max(0, Math.min(100, ((v - 1) / 4) * 100)));
  const diff = e.previous != null ? Math.round((e.total - e.previous) * 100) / 100 : null;
  const met = e.total >= e.target;
  const rows = e.rows.map((r) => `                                        <tr>
                                            <th scope="row">${h(r.name)}<span class="log-eval-weight">${h(r.weight)}%</span></th>
                                            <td class="log-eval-score">${r.score == null ? '<span class="log-eval-na">未評価</span>' : `<span class="log-eval-bar" aria-hidden="true"><span data-w="${pct(r.score)}%"></span></span><strong>${h(fmt(r.score))}</strong>`}</td>
                                            <td class="log-eval-note">${h(r.note || "")}</td>
                                        </tr>`).join("\n");
  return `                            <section class="log-category log-eval">
                                <p class="log-cat-badge eval">
                                    <i class="fa-solid fa-clipboard-check" aria-hidden="true"></i>
                                    品質評価
                                </p>
                                <div class="log-eval-total">
                                    <span class="log-eval-total-num"><strong>${h(fmt(e.total))}</strong> / 5</span>
                                    <span class="log-eval-target ${met ? "met" : "unmet"}">目標 ${h(fmt(e.target))}${met ? " 達成" : " 未達"}</span>
${diff != null ? `                                    <span class="log-eval-diff ${diff < 0 ? "down" : "up"}">前回 ${h(fmt(e.previous))} から ${diff < 0 ? "" : "+"}${h(diff.toFixed(2))}</span>\n` : ""}                                </div>
${e.summary ? `                                <p class="log-eval-summary">${h(e.summary)}</p>\n` : ""}                                <div class="log-eval-table-wrap">
                                    <table class="log-eval-table">
                                        <thead><tr><th scope="col">項目（配点）</th><th scope="col">点数</th><th scope="col">主な根拠</th></tr></thead>
                                        <tbody>
${rows}
                                        </tbody>
                                    </table>
                                </div>
${e.link ? `                                <p class="log-eval-link"><a href="${h(e.link)}" target="_blank" rel="noopener noreferrer">評価の詳細（GitHub） <i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i></a></p>\n` : ""}                            </section>`;
}

export function loadUpdateLogs() {
  const logs = JSON.parse(readFileSync(join(WEBUI, "updatelogs.json"), "utf8"));
  if (!Array.isArray(logs) || !logs.length) throw new Error("updatelogs.json は空でない配列であること");
  logs.forEach((l, i) => {
    const where = `updatelogs.json[${i}]`;
    if (!l || !/^\d{4}-\d{2}-\d{2}$/.test(l.date)) throw new Error(`${where}: date は YYYY-MM-DD`);
    // 実在する日付か（2026-13-45 や 2026-02-30 を弾く。通るとグラフの座標が NaN になる）
    const t = Date.parse(`${l.date}T00:00:00Z`);
    if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== l.date) throw new Error(`${where}: date が実在しない日付: ${l.date}`);
    // 新しい順であること（末尾に追記すると「最新」タグ・見出しの日付・グラフの起点が壊れる）
    if (i > 0 && l.date > logs[i - 1].date) throw new Error(`${where}: 新しい順に並べること（${l.date} が前の ${logs[i - 1].date} より新しい）。新しい更新は配列の先頭に追加する`);
    if (l.lines != null && typeof l.lines !== "string") throw new Error(`${where}: lines は文字列（例 "59,112"）`);
    if (l.image != null && typeof l.image !== "string") throw new Error(`${where}: image は文字列`);
    if (l.evaluation != null) validateEvaluation(l.evaluation, `${where}.evaluation`);
    const d = l.details;
    const okList = (a) => Array.isArray(a) && a.every((s) => typeof s === "string");
    if (!(okList(d) || (d && typeof d === "object" && Object.values(d).every(okList)))) {
      throw new Error(`${where}: details は { 分類: [文字列…] } か [文字列…]`);
    }
  });
  return logs;
}

/** 更新履歴の最新日付（footer.php の $lastUpdatedDate と同じ規則：文字列比較の最大値） */
export function lastUpdatedDate() {
  return loadUpdateLogs().map((l) => l.date).sort().at(-1);
}

/**
 * Wiki 構造化データに書ける URL か（https:// の絶対 URL か、/ 始まりのサイト内パスのみ）。
 * ブラウザは URL 中のタブ・改行を取り除き、バックスラッシュを / と同じに扱うため、
 * "/\evil.example" や "/<TAB>/evil.example" は外部サイトへのリンクになる。これらの文字は一律に拒否する。
 */
function isSafeWikiUrl(url) {
  if (typeof url !== "string" || /[\u0000-\u001f\u007f-\u009f\s\\]/.test(url)) return false;
  if (url.startsWith("/")) return !url.startsWith("//");
  if (!/^https:\/\/[^/?#]/.test(url)) return false;
  try {
    return new URL(url).hostname !== "";
  } catch (_) {
    return false;
  }
}

const SRC_ID_RE = /^src-(\d+)$/;

function isValidIsoDate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
}

function formatJaDate(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return `${y}年${m}月${d}日`;
}

/** Wiki 構造化データ（webui/pages/wiki-data.json）を検証する */
export function validateWikiData(data) {
  if (!data || typeof data !== "object") throw new Error("wiki-data.json: オブジェクトであること");
  if (!isValidIsoDate(data.lastUpdated)) {
    throw new Error(`wiki-data.json.lastUpdated: 実在する YYYY-MM-DD であること（値: ${data.lastUpdated}）`);
  }
  const sub = data.stats?.subscribers;
  if (!sub || typeof sub.value !== "string" || !/^\d+(?:\.\d+)?$/.test(sub.value)) {
    throw new Error("wiki-data.json.stats.subscribers.value: 正の数値文字列であること");
  }
  if (typeof sub.unit !== "string" || !sub.unit) throw new Error("wiki-data.json.stats.subscribers.unit: 非空文字列であること");
  if (typeof sub.asOf !== "string" || !sub.asOf) throw new Error("wiki-data.json.stats.subscribers.asOf: 非空文字列であること");
  if (sub.milestoneCheckedUntil != null && !isValidIsoDate(sub.milestoneCheckedUntil)) {
    throw new Error(`wiki-data.json.stats.subscribers.milestoneCheckedUntil: 実在する YYYY-MM-DD であること（値: ${sub.milestoneCheckedUntil}）`);
  }
  if (!Array.isArray(sub.milestones) || !sub.milestones.every((x) => typeof x === "string" && x)) {
    throw new Error("wiki-data.json.stats.subscribers.milestones: 文字列配列であること");
  }
  const arch = data.stats?.archive;
  for (const k of ["videoCountText", "totalHoursText", "asmrRatioText"]) {
    if (!arch || typeof arch[k] !== "string" || !arch[k]) {
      throw new Error(`wiki-data.json.stats.archive.${k}: 非空文字列であること`);
    }
  }
  const prof = data.profile;
  if (!prof || !Array.isArray(prof.tags) || !prof.tags.length) {
    throw new Error("wiki-data.json.profile.tags: 非空配列であること");
  }
  prof.tags.forEach((t, i) => {
    if (!t || typeof t.tag !== "string" || !t.tag || typeof t.label !== "string" || !t.label) {
      throw new Error(`wiki-data.json.profile.tags[${i}]: { tag, label } の文字列であること`);
    }
  });
  if (typeof prof.tagsAsOf !== "string" || !prof.tagsAsOf) {
    throw new Error("wiki-data.json.profile.tagsAsOf: 非空文字列であること");
  }
  if (!Array.isArray(data.history) || !data.history.length) {
    throw new Error("wiki-data.json.history: 非空配列であること");
  }
  let prevYm = -1;
  data.history.forEach((item, i) => {
    const w = `wiki-data.json.history[${i}]`;
    if (!item || !Number.isInteger(item.year) || item.year < 2020 || item.year > 2100) {
      throw new Error(`${w}.year: 2020〜2100 の整数であること`);
    }
    if (!Number.isInteger(item.month) || item.month < 1 || item.month > 12) {
      throw new Error(`${w}.month: 1〜12 の整数であること`);
    }
    const ym = item.year * 100 + item.month;
    if (ym <= prevYm) {
      throw new Error(`${w}: 年月が昇順かつ重複なしであること（${item.year}-${item.month}）`);
    }
    prevYm = ym;
    const hasHtml = typeof item.html === "string" && item.html.trim().length > 0;
    const hasEntries = Array.isArray(item.entries) && item.entries.length > 0;
    if (!hasHtml && !hasEntries) {
      throw new Error(`${w}: html または entries のいずれかが必要`);
    }
    if (item.entries != null) {
      if (!Array.isArray(item.entries)) throw new Error(`${w}.entries: 配列であること`);
      item.entries.forEach((e, j) => {
        const ew = `${w}.entries[${j}]`;
        if (!e || typeof e.text !== "string" || !e.text.trim()) {
          throw new Error(`${ew}.text: 非空文字列であること`);
        }
        if (e.day != null && (!Number.isInteger(e.day) || e.day < 1 || e.day > 31)) {
          throw new Error(`${ew}.day: 1〜31 の整数であること`);
        }
        if (e.links != null) {
          if (!Array.isArray(e.links)) throw new Error(`${ew}.links: 配列であること`);
          e.links.forEach((lnk, k) => {
            if (!lnk || typeof lnk.label !== "string" || !lnk.label || !isSafeWikiUrl(lnk.url)) {
              throw new Error(`${ew}.links[${k}]: { label, url }（https:// または / 始まり）であること`);
            }
          });
        }
        if (e.cites != null) {
          if (!Array.isArray(e.cites) || !e.cites.every((c) => typeof c === "string" && SRC_ID_RE.test(c))) {
            throw new Error(`${ew}.cites: src-N 形式の文字列配列であること`);
          }
        }
      });
    }
  });
  if (!Array.isArray(data.sources) || !data.sources.length) {
    throw new Error("wiki-data.json.sources: 非空配列であること");
  }
  const seenSrcIds = new Set();
  data.sources.forEach((src, i) => {
    const w = `wiki-data.json.sources[${i}]`;
    if (!src || typeof src.id !== "string" || !SRC_ID_RE.test(src.id)) {
      throw new Error(`${w}.id: src-N 形式であること`);
    }
    if (seenSrcIds.has(src.id)) throw new Error(`${w}.id: 重複しています（${src.id}）`);
    seenSrcIds.add(src.id);
    const hasRaw = typeof src.html === "string" && src.html.trim().length > 0;
    const hasTpl = typeof src.htmlTemplate === "string" && src.htmlTemplate.trim().length > 0;
    const hasStructured = typeof src.title === "string" && src.title.trim().length > 0;
    if (!hasRaw && !hasTpl && !hasStructured) {
      throw new Error(`${w}: html / htmlTemplate / title のいずれかが必要`);
    }
    if (hasStructured && src.url != null) {
      if (!isSafeWikiUrl(src.url)) {
        throw new Error(`${w}.url: https:// または / 始まりであること`);
      }
    }
    if (src.note != null && typeof src.note !== "string") {
      throw new Error(`${w}.note: 文字列であること`);
    }
  });
  // 構造化エントリの cites がすべて sources に定義済みであることをデータ検証時点で保証する
  data.history.forEach((item, i) => {
    (item.entries || []).forEach((e, j) => {
      (e.cites || []).forEach((c) => {
        if (!seenSrcIds.has(c)) {
          throw new Error(`wiki-data.json.history[${i}].entries[${j}].cites: 未定義の出典 ID（${c}）`);
        }
      });
    });
  });
  return data;
}

export function loadWikiData(filePath = join(PAGES, "wiki-data.json")) {
  return validateWikiData(JSON.parse(readFileSync(filePath, "utf8")));
}

function renderWikiCite(id) {
  const num = id.replace(/^src-/, "");
  return `<a class="wk-cite" href="#${h(id)}">[${h(num)}]</a>`;
}

function renderWikiEntry(entry) {
  const dayPrefix = entry.day != null ? `${entry.day}日、` : "";
  const rawText = entry.text.trim();
  const hasEndPunct = /[。！？!?.]$/.test(rawText);
  const linksHtml = Array.isArray(entry.links) && entry.links.length
    ? `（${entry.links.map((l) => `<a href="${h(l.url)}" target="_blank" rel="noopener">${h(l.label)}</a>`).join("・")}）`
    : "";
  const citesHtml = Array.isArray(entry.cites) && entry.cites.length
    ? entry.cites.map(renderWikiCite).join("")
    : "";
  if (hasEndPunct) {
    return `${dayPrefix}${h(rawText.slice(0, -1))}${linksHtml}${citesHtml}${h(rawText.slice(-1))}`;
  }
  return `${dayPrefix}${h(rawText)}${linksHtml}${citesHtml}。`;
}

export function renderWikiValues(data) {
  validateWikiData(data);
  const sub = data.stats.subscribers;
  const arch = data.stats.archive;
  const prof = data.profile;
  const scalarVars = {
    milestones: sub.milestones.join("/"),
    subscribersValue: sub.value,
    subscribersUnit: sub.unit,
    subscribersAsOf: sub.asOf,
    asmrRatioText: arch.asmrRatioText,
    videoCountText: arch.videoCountText,
    totalHoursText: arch.totalHoursText,
    tagsInline: prof.tags.map((t) => t.tag).join(" ／ "),
    tagsAsOf: prof.tagsAsOf,
  };
  let prevYear = null;
  const historyHtml = data.history.map((item) => {
    const label = item.label || (item.year !== prevYear ? `${item.year}年${item.month}月` : `${item.month}月`);
    prevYear = item.year;
    const parts = [];
    if (typeof item.html === "string" && item.html.trim()) parts.push(item.html.trim());
    if (Array.isArray(item.entries) && item.entries.length) {
      parts.push(...item.entries.map(renderWikiEntry));
    }
    return `                        <li><b>${h(label)}</b> — ${parts.join("")}</li>`;
  }).join("\n");

  const sourcesHtml = data.sources.map((src) => {
    let inner = "";
    if (typeof src.htmlTemplate === "string" && src.htmlTemplate.trim()) {
      inner = src.htmlTemplate.replace(/\{\{(\w+)\}\}/g, (_, k) => {
        if (!(k in scalarVars)) throw new Error(`wiki-data.json: 未知のソース変数 {{${k}}} (${src.id})`);
        return h(scalarVars[k]);
      });
    } else if (typeof src.html === "string" && src.html.trim()) {
      inner = src.html.trim();
    } else {
      const titleHtml = src.url
        ? `<a href="${h(src.url)}" target="_blank" rel="noopener">${h(src.title)}</a>`
        : h(src.title);
      inner = src.note ? `${titleHtml} — ${h(src.note)}` : titleHtml;
    }
    return `                            <li id="${h(src.id)}">${inner}</li>`;
  }).join("\n");

  return {
    lastUpdatedJa: h(formatJaDate(data.lastUpdated)),
    subscribersApprox: h(`約${sub.value}${sub.unit}`),
    subscribersAsOf: h(sub.asOf),
    archiveCount: h(arch.videoCountText),
    archiveHours: h(arch.totalHoursText),
    asmrRatio: h(arch.asmrRatioText),
    tagsHtml: prof.tags.map((t) => `${h(t.tag)}（${h(t.label)}）`).join("<br>"),
    history: historyHtml,
    sources: sourcesHtml,
  };
}

export function expandWiki(text, data, file = "wiki.html") {
  const vals = renderWikiValues(data);
  const out = text.replace(/\{\{wiki:(\w+)\}\}/g, (_, key) => {
    if (!(key in vals)) throw new Error(`${file}: 未知の差し込み wiki:${key}`);
    return vals[key];
  });
  const leftover = out.match(/\{\{wiki:[^}]*\}\}/);
  if (leftover) throw new Error(`${file}: 未展開の差し込み ${leftover[0]} が残っています`);
  // 本文・経歴中の全 #src-N 参照が出典一覧に存在することを保証する
  const definedIds = new Set(data.sources.map((s) => s.id));
  for (const m of out.matchAll(/href="#(src-\d+)"/g)) {
    if (!definedIds.has(m[1])) {
      throw new Error(`${file}: 未定義の出典参照 #${m[1]} があります（wiki-data.json.sources に追加すること）`);
    }
  }
  return out;
}

/** PHP の number_format()（小数なし・3 桁カンマ） */
function numberFormat(n) {
  return String(Math.round(Math.abs(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ",").replace(/^/, n < 0 ? "-" : "");
}
/** PHP の round($x, 1) を echo したときの表記（整数なら小数点なし） */
function r1(x) {
  const v = Math.round((x + Number.EPSILON) * 10) / 10;
  return String(Object.is(v, -0) ? 0 : v);
}
const digitsOnly = (s) => parseInt(String(s).replace(/[^0-9]/g, ""), 10) || 0;

/**
 * アプリ配布ページの差し込み値（download.php の移植）。値は HTML エスケープ済み。
 * 元データ: webui/dl/android.json（versionName / versionCode / notes / sizeBytes）。
 * Windows 版は Microsoft Store 配布（2026-12-10 公開）のため、版表示のみ
 * MaiPushWinUI.csproj の <Version> を読む。旧 EXE 配布 feed（dl/desktop.json）は廃止済み。
 * sizeBytes は配布ファイル（git 管理外）のバイト数。リリース時に更新する（docs/agents/10-apps.md）。
 */
export function downloadValues() {
  const read = (name) => JSON.parse(readFileSync(join(WEBUI, "dl", name), "utf8"));
  const apk = read("android.json");
  const csproj = readFileSync(join(ROOT, "Windows", "mai-push-winui", "MaiPushWinUI.csproj"), "utf8");
  const winVersion = (csproj.match(/<Version>([^<]+)<\/Version>/) || [])[1] || "";
  const str = (v) => (v == null ? "" : String(v));
  const size = (v, name) => {
    if (v == null) return 0;
    if (!Number.isInteger(v) || v <= 0) throw new Error(`dl/${name}: sizeBytes は正の整数（バイト数）`);
    return v;
  };
  const apkVersion = str(apk.versionName), apkNotes = str(apk.notes);
  const apkBytes = size(apk.sizeBytes, "android.json");
  if (!Number.isInteger(apk.versionCode)) throw new Error("dl/android.json: versionCode は整数");
  // 配布ファイルが手元にある環境（本番・staging のツリー）では、実ファイルと feed の食い違いを検出する。
  // CI や開発機には配布ファイルが無い（git 管理外）ので素通りする。リリース時の sizeBytes / ?v= の書き忘れ対策
  const actualSize = (rel) => { try { return statSync(join(WEBUI, rel)).size; } catch { return null; } };
  const apkActual = actualSize("mai-notification.apk");
  if (apkActual != null && apkBytes && apkActual !== apkBytes) {
    throw new Error(`dl/android.json: sizeBytes（${apkBytes}）が webui/mai-notification.apk の実サイズ（${apkActual}）と違う。リリース時に更新すること`);
  }
  const appLd = (name, os, version) => ({
    "@type": "SoftwareApplication",
    name,
    operatingSystem: os,
    applicationCategory: "UtilitiesApplication",
    softwareVersion: version !== "" ? version : "latest",
    url: `${SITE}/download/`,
    offers: { "@type": "Offer", price: "0", priceCurrency: "JPY" },
  });
  return {
    androidPill: apkVersion ? ` v${h(apkVersion)}` : "",
    windowsPill: winVersion ? ` v${h(winVersion)}` : "",
    apkBadge: apkVersion ? `v${h(apkVersion)}` : "APK",
    apkNotes: apkNotes ? h(apkNotes) : "",
    apkSizeMb: apkBytes ? h(`${r1(apkBytes / 1048576)} MB`) : "",
    // APK は同名で上書き配布するため、versionCode でキャッシュを分ける（リリースごとに必ず変わる）
    apkVer: String(apk.versionCode),
    jsonLd: jsonLd({
      "@context": "https://schema.org",
      "@graph": [
        appLd("まいちゃん通知 Androidアプリ", "Android 8.0 以上", apkVersion),
        appLd("まいちゃん通知 Windowsアプリ", "Windows 10 / Windows 11 (64bit)", winVersion),
      ],
    }),
  };
}

/** PHP の trim()（" \t\n\r\0\x0B" だけを除く。JS の trim は全角スペース等も除くので使わない） */
function phpTrim(s) {
  return String(s).replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, "");
}
/** PHP の isset() 相当（undefined / null を偽にする） */
const isSet = (v) => v !== undefined && v !== null;
/** PHP の (string) キャスト相当（真偽値・数値・文字列のみ想定） */
const phpStr = (v) => (v === true ? "1" : v === false || !isSet(v) ? "" : String(v));

/**
 * トップの通知履歴の初期表示（index.php の SSR の移植）。history.json の最新 6 件。
 * データが無ければ「読み込んでいます」（JS 読込後にライブ表示へ置き換わる）。
 */
export function renderHistorySsr(history) {
  // 要素が null 等でも落とさない（PHP は isset が偽になって既定値で描画していた）
  const logs = history && Array.isArray(history.logs)
    ? history.logs.slice(0, 6).map((x) => (x && typeof x === "object" ? x : {}))
    : [];
  if (!logs.length) return `                    <p class="status-message info-message">履歴を読み込んでいます...</p>`;
  return logs.map((log) => {
    const title = isSet(log.title) ? phpTrim(phpStr(log.title)) : "";
    const body = isSet(log.body) ? phpTrim(phpStr(log.body)) : "";
    const url = isSet(log.url) ? phpTrim(phpStr(log.url)) : "";
    const safeUrl = /^https?:\/\//i.test(url) ? url : "";
    const plat = isSet(log.platform) ? phpStr(log.platform) : "通知";
    const ts = isSet(log.timestamp) ? parseInt(phpStr(log.timestamp), 10) || 0 : 0;
    let dateStr = "";
    if (ts > 0) {
      const d = new Date((ts + 9 * 3600) * 1000); // JST（夏時間なし）
      const p2 = (n) => String(n).padStart(2, "0");
      dateStr = `${d.getUTCFullYear()}/${p2(d.getUTCMonth() + 1)}/${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
    }
    const label = h(title !== "" ? title : plat);
    return `                    <article class="card sns-post">
                        <div class="sns-avatar-wrap">
                            <img src="/icon.webp" alt="" class="icon sns-avatar" loading="lazy" width="44" height="44" />
                        </div>
                        <div class="card-content sns-main">
                            <div class="sns-head">
                                <span class="sns-plat-pill tone-default">${h(plat)}</span>
${dateStr !== "" ? `                                    <time class="sns-time">${h(dateStr)}</time>\n` : ""}                            </div>
                            <h3 class="sns-title">
${safeUrl !== "" ? `                                    <a href="${h(safeUrl)}" target="_blank" rel="noopener noreferrer">${label}</a>` : `                                    ${label}`}
                            </h3>
${body !== "" ? `                                <p class="sns-body">${h(body)}</p>\n` : ""}                        </div>
                    </article>`;
  }).join("\n");
}

/**
 * 配信アーカイブの初期表示（archive.php の SSR の移植）。archive-snapshot.json の新しい順 12 件と JSON-LD。
 * データが無ければ空（archive.js が一覧を描画する）。カテゴリ・検索語での絞り込みは JS 側が行う
 * （canonical は常に /archive/ なので、検索エンジン向けの本文は絞り込み無しの一覧でよい）。
 */
/**
 * アーカイブ動画のサムネイル。archive.js と同じく YouTube の CDN を使う（ブラウザ・CF のキャッシュに乗る）。
 * video_id が無いときだけデータの thumbnail を使う。その値は上流（アーカイブ API）のパス `/api/thumbnail/:id`
 * なので、このサイトの中継 `/api/archive/thumbnail/:id` に読み替える（そのままだと 404。定期評価 #185 で検出）。
 * @returns {{ img: string, ld: string }} img は <img src>、ld は JSON-LD 用の絶対 URL（無ければどちらも空）
 */
export function archiveThumb(row) {
  const vid = isSet(row.video_id) ? phpTrim(phpStr(row.video_id)) : "";
  if (/^[A-Za-z0-9_-]{6,20}$/.test(vid)) {
    return { img: `https://i.ytimg.com/vi/${vid}/mqdefault.jpg`, ld: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg` };
  }
  const raw = (isSet(row.thumbnail) ? phpTrim(phpStr(row.thumbnail)) : "").replace(/^\/api\/thumbnail\//, "/api/archive/thumbnail/");
  if (/^https:\/\//i.test(raw)) return { img: raw, ld: raw };
  if (/^\/(?!\/)/.test(raw)) return { img: raw, ld: SITE + raw };
  return { img: "", ld: "" };
}

/** 秒数を ISO 8601 duration (PTxHxMxS) に変換する（無効値・0 以下は空文字） */
export function toIsoDuration(sec) {
  const n = typeof sec === "number" ? sec : Number(sec);
  if (!Number.isFinite(n) || n <= 0) return "";
  const total = Math.floor(n);
  if (total <= 0) return "";
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return `PT${hours ? `${hours}H` : ""}${mins ? `${mins}M` : ""}${secs ? `${secs}S` : ""}`;
}

/** stream_at_jst / stream_date_jst を +09:00 付きの完全な ISO 8601 日時に正規化する */
export function toJstIsoDateTime(row) {
  if (!row || typeof row !== "object") return "";
  const at = isSet(row.stream_at_jst) ? phpTrim(phpStr(row.stream_at_jst)) : "";
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(at)) {
    return `${at.replace(" ", "T")}+09:00`;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(at)) {
    return at;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(at)) {
    return `${at}+09:00`;
  }
  const dt = isSet(row.stream_date_jst) ? phpTrim(phpStr(row.stream_date_jst)) : "";
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(dt)) {
    return `${dt.replace(" ", "T")}+09:00`;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(dt)) {
    return `${dt}T00:00:00+09:00`;
  }
  return "";
}

/** +09:00 付き ISO 日時に sec 秒を加算した JST ISO 日時を返す */
export function addSecondsJst(isoJst, sec) {
  const n = typeof sec === "number" ? sec : Number(sec);
  if (!isoJst || !Number.isFinite(n) || n <= 0) return "";
  const ms = Date.parse(isoJst);
  if (Number.isNaN(ms)) return "";
  const d = new Date(ms + Math.floor(n) * 1000 + 9 * 3600 * 1000);
  const p2 = (x) => String(x).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}T${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}+09:00`;
}

/** 動画メタデータから構造化データ向けの簡潔な日本語説明文を生成する */
export function buildVideoDescription(row) {
  if (!row || typeof row !== "object") return "恋乃夜まいの配信アーカイブ";
  const title = isSet(row.title) ? phpTrim(phpStr(row.title)) : "";
  const cats = Array.isArray(row.categories)
    ? row.categories.filter((c) => typeof c === "string" && c.trim()).map((c) => c.trim())
    : (isSet(row.category) && phpTrim(phpStr(row.category)) ? [phpTrim(phpStr(row.category))] : []);
  const game = isSet(row.game_title) ? phpTrim(phpStr(row.game_title)) : "";
  const kindLabel = row.kind === "live_archive" ? "ライブ配信アーカイブ" : row.kind === "upload" ? "動画" : "配信アーカイブ";
  const parts = [title ? `恋乃夜まいの${kindLabel}「${title}」` : `恋乃夜まいの${kindLabel}`];
  if (cats.length) parts.push(`カテゴリ: ${cats.join("・")}`);
  if (game) parts.push(`ゲーム: ${game}`);
  return parts.join(" / ");
}

export function renderArchiveSsr(snapshot) {
  const rows = snapshot && Array.isArray(snapshot.videos)
    ? snapshot.videos.slice(0, 12).map((x) => (x && typeof x === "object" ? x : {}))
    : [];
  if (!rows.length) return { body: "", jsonLd: "" };
  const jsonLdText = jsonLd({
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    name: "恋乃夜まい 配信アーカイブ一覧",
    description: "恋乃夜まい（まいちゃん）の配信アーカイブ。YouTubeで公開されたアーカイブを一覧掲載。タイトル・文字起こし・コメント検索にも対応。",
    url: `${SITE}/archive/`,
    mainEntity: {
      "@type": "ItemList",
      itemListElement: rows.map((row) => {
        const uploadDate = toJstIsoDateTime(row);
        const duration = toIsoDuration(row.duration_sec);
        const vid = isSet(row.video_id) ? phpTrim(phpStr(row.video_id)) : "";
        const embedUrl = /^[A-Za-z0-9_-]{11}$/.test(vid) ? `https://www.youtube.com/embed/${vid}` : "";
        const viewCount = typeof row.view_count === "number" && Number.isFinite(row.view_count) && row.view_count >= 0
          ? Math.trunc(row.view_count)
          : null;
        const endDate = row.kind === "live_archive" && uploadDate ? addSecondsJst(uploadDate, row.duration_sec) : "";
        const videoObj = {
          "@type": "VideoObject",
          name: isSet(row.title) ? row.title : "",
          description: buildVideoDescription(row),
          url: isSet(row.url) ? row.url : "",
          thumbnailUrl: archiveThumb(row).ld,
          uploadDate,
        };
        if (duration) videoObj.duration = duration;
        if (embedUrl) videoObj.embedUrl = embedUrl;
        if (viewCount !== null) {
          videoObj.interactionStatistic = {
            "@type": "InteractionCounter",
            interactionType: { "@type": "WatchAction" },
            userInteractionCount: viewCount,
          };
        }
        if (row.kind === "live_archive" && uploadDate) {
          videoObj.publication = {
            "@type": "BroadcastEvent",
            isLiveBroadcast: true,
            startDate: uploadDate,
            ...(endDate ? { endDate } : {}),
          };
        }
        return videoObj;
      }),
    },
  });
  const body = rows.map((row) => {
    const title = isSet(row.title) ? phpStr(row.title) : "";
    const rawUrl = isSet(row.url) ? phpTrim(phpStr(row.url)) : "";
    const url = /^https?:\/\//i.test(rawUrl) ? rawUrl : "";
    const date = isSet(row.stream_date_jst) ? phpStr(row.stream_date_jst).slice(0, 10) : "";
    const cat = isSet(row.category) ? phpStr(row.category) : "";
    const thumb = archiveThumb(row).img;
    return `                <article class="ar-card">
${thumb !== "" ? `                    <div class="ar-thumb">
                        <img src="${h(thumb)}" alt="${h(title)}" width="480" height="270" loading="lazy" decoding="async" />
                    </div>\n` : ""}                    <div class="ar-body">
                        <h2 class="ar-title">
${url !== "" ? `                                <a href="${h(url)}" target="_blank" rel="noopener noreferrer">${h(title)}</a>` : `                                ${h(title)}`}
                        </h2>
                        <div class="ar-meta">
                            ${date !== "" ? `<span>${h(date)}</span>` : ""}
                            ${cat !== "" ? `<span>${h(cat)}</span>` : ""}
                        </div>
                    </div>
                </article>`;
  }).join("\n");
  return { body, jsonLd: jsonLdText };
}

/** logs.php の本文（ページ見出し・コード成長グラフ・更新履歴の一覧）を移植したもの */
export function renderLogsBody() {
  const logs = loadUpdateLogs();
  const latest = logs[0];
  let out = `        <div class="logs-shell">
        <div class="logs-head">
            <h1 class="logs-title"><i class="fa-solid fa-clock-rotate-left" aria-hidden="true"></i> アップデート履歴</h1>
            <p class="logs-sub">
                ${h(latest.date)} 現在のリリース
${logs.length > 1 ? `                    ・全 ${logs.length} 件の更新\n` : ""}            </p>
        </div>
`;
  // コード成長グラフ（lines を持つ更新を古い→新しいの順に、実日付の時間軸で配置）
  const pts = logs
    .filter((l) => l.lines != null && digitsOnly(l.lines) > 0)
    .map((l) => ({ date: l.date, n: digitsOnly(l.lines), disp: l.lines, ts: Date.parse(`${l.date}T00:00:00Z`) / 1000 }))
    .reverse();
  if (pts.length >= 2) {
    const ns = pts.map((p) => p.n);
    const cMin = Math.min(...ns), cMax = Math.max(...ns), cCount = pts.length;
    const W = 860, H = 300, padL = 78, padR = 24, padT = 20, padB = 40;
    const iw = W - padL - padR, ih = H - padT - padB;
    const t0 = pts[0].ts, tSpan = Math.max(1, pts[cCount - 1].ts - t0);
    const xOf = (p) => padL + iw * ((p.ts - t0) / tSpan);
    const rng = Math.max(1, cMax - cMin);
    const yMin = Math.max(0, cMin - rng * 0.1), yMax = cMax + rng * 0.08;
    const yOf = (n) => padT + ih * (1 - (n - yMin) / Math.max(1, yMax - yMin));
    const linePts = pts.map((p) => `${r1(xOf(p))},${r1(yOf(p.n))}`);
    const baseY = r1(padT + ih);
    const areaPath = `M ${linePts[0]} L ${linePts.slice(1).join(" L ")} L ${r1(xOf(pts[cCount - 1]))},${baseY} L ${r1(xOf(pts[0]))},${baseY} Z`;
    const yVals = [yMin, yMin + (yMax - yMin) * 0.5, yMax];
    const delta = pts[cCount - 1].n - pts[0].n;
    out += `            <section class="card logs-chart-card">
                <div class="logs-card-head">
                    <h2 class="logs-card-title"><i class="fa-solid fa-chart-line" aria-hidden="true"></i> コード成長（行数の推移）</h2>
                    <div class="logs-card-meta">
                        <span class="logs-delta ${delta < 0 ? "down" : ""}">
                            <i class="fa-solid ${delta < 0 ? "fa-arrow-trend-down" : "fa-arrow-trend-up"}" aria-hidden="true"></i>
                            ${delta < 0 ? "-" : "+"}${numberFormat(Math.abs(delta))}（累計）
                        </span>
                        <span class="log-lines-badge"><i class="fa-solid fa-code" aria-hidden="true"></i><span>${h(pts[cCount - 1].disp)}</span> lines</span>
                    </div>
                </div>
                <div class="logs-chart">
                    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="コード行数の推移グラフ">
                        <defs>
                            <linearGradient id="lineFillGrad" x1="0" y1="0" x2="0" y2="1">
                                <stop offset="0%" stop-color="#B11E7C" stop-opacity=".26"/>
                                <stop offset="100%" stop-color="#B11E7C" stop-opacity=".02"/>
                            </linearGradient>
                        </defs>
${yVals.map((yv) => {
  const yLine = Math.round((yOf(yv) + Number.EPSILON) * 10) / 10;
  return `                            <line x1="${padL}" y1="${r1(yLine)}" x2="${W - padR}" y2="${r1(yLine)}" stroke="rgba(120,120,140,.28)" stroke-width="1" stroke-dasharray="3 4"/>
                            <text class="axis-label" x="${padL - 10}" y="${r1(yLine + 4)}" text-anchor="end" font-size="19" fill="rgba(90,90,110,.9)">${numberFormat(Math.round(yv))}</text>`;
}).join("\n")}
                        <path d="${areaPath}" fill="url(#lineFillGrad)"/>
                        <polyline points="${linePts.join(" ")}" fill="none" stroke="#B11E7C" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>
${pts.map((p) => `                            <circle cx="${r1(xOf(p))}" cy="${r1(yOf(p.n))}" r="3.5" fill="#fff" stroke="#B11E7C" stroke-width="2">
                                <title>${h(p.date)} — ${h(p.disp)} lines</title>
                            </circle>`).join("\n")}
                        <text class="axis-label" x="${padL}" y="${H - 12}" font-size="19" fill="rgba(90,90,110,.85)">${h(pts[0].date)}</text>
                        <text class="axis-label" x="${W - padR}" y="${H - 12}" text-anchor="end" font-size="19" fill="rgba(90,90,110,.85)">${h(pts[cCount - 1].date)}</text>
                    </svg>
                </div>
            </section>
`;
  }
  // 更新履歴の一覧（分類 fix / add / change はバッジ。未知の分類は「その他」）
  const known = {
    fix: { label: "修正", icon: "fa-wrench" },
    add: { label: "追加", icon: "fa-plus" },
    change: { label: "変更", icon: "fa-arrow-right-arrow-left" },
  };
  out += `
        <ol class="logs-timeline">
${logs.map((log, index) => {
  const cats = Array.isArray(log.details)
    ? []
    : Object.entries(log.details).filter(([, items]) => Array.isArray(items) && items.length);
  const body = cats.length
    ? cats.map(([key, items]) => {
        const meta = known[key] ?? { label: "その他", icon: "fa-circle-dot" };
        return `                                <section class="log-category">
                                    <p class="log-cat-badge ${h(key)}">
                                        <i class="fa-solid ${h(meta.icon)}" aria-hidden="true"></i>
                                        ${h(meta.label)}
                                    </p>
                                    <ul>
${items.map((d) => `                                            <li>${h(d)}</li>`).join("\n")}
                                    </ul>
                                </section>`;
      }).join("\n")
    : `                            <ul class="log-plain-list">
${(Array.isArray(log.details) ? log.details : []).map((d) => `                                    <li>${h(d)}</li>`).join("\n")}
                            </ul>`;
  const evalHtml = log.evaluation ? renderEvaluation(log.evaluation) + "\n" : "";
  return `                <li class="card log-card ${index >= 10 ? "hidden-log" : ""}">
                    <h3 class="log-date">
                        <span class="log-date-text">${h(log.date)}</span>
${index === 0 ? `                            <span class="log-latest-tag">最新</span>\n` : ""}                    </h3>
                    <div class="log-body">
${log.lines != null ? `                            <div class="log-lines-badge">
                                <i class="fa-solid fa-code" aria-hidden="true"></i>
                                <span>${h(log.lines)} lines</span>
                            </div>\n` : ""}${evalHtml}${body}
${log.image != null ? `                            <img src="${h(log.image)}" class="log-image" alt="更新履歴の画面例" loading="lazy">\n` : ""}                    </div>
                </li>`;
}).join("\n")}
        </ol>

        <div class="logs-actions">
            <a href="../" class="logs-back-link">
                <i class="fa-solid fa-arrow-left" aria-hidden="true"></i> 通知ダッシュボードに戻る
            </a>
${logs.length > 10 ? `                <button id="load-more-btn" class="load-more-btn" type="button">もっと見る（古い履歴）</button>\n` : ""}        </div>
        </div><!-- /.logs-shell -->`;
  return out;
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
    // 先頭の $lastUpdatedDate 算出ブロック（updatelogs.json を読む）を除去し、値は JS 側で同じ規則で出す
    src = src.replace(/^<\?php\s+\$updateLogs = json_decode\([\s\S]*?\?>\s*/, "");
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
<link rel="alternate" type="text/plain" href="/llms.txt" title="llms.txt" />
<link rel="alternate" type="application/rss+xml" href="/api/feed.xml" title="まいちゃん通知 RSS" />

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
<!-- Font Awesome のフォント（3 つで約 237KB）は preload しない。CSS（all.min.css）自体が非ブロックで
     DOMContentLoaded 後に適用されるのに、フォントだけ最優先で先取りすると、遅い回線で LCP 画像・必須 CSS と
     帯域を取り合う（2026-12-01 の計測: フォントを外すとトップの Lighthouse Performance 中央値 73 → 80、
     LCP 5.6 秒 → 4.5 秒。定期評価 #185 の改善アクション 3）。フォントは CSS 適用後に必要な分だけ読まれる。 -->
${expandVersions(page.extraHead ?? "")}

<!-- スマホ用特化スタイル（必ず最後に読み込んでオーバーライドする） -->
<link rel="preload" href="/sp.min.css?v=${v("/sp.min.css")}" as="style" data-async-style="1"
  media="screen and (max-width: 800px)" />
<noscript>
  <link rel="stylesheet" href="/sp.min.css?v=${v("/sp.min.css")}" media="screen and (max-width: 800px)" />
</noscript>

<link rel="stylesheet" href="/css/header.css?v=${v("/css/header.css")}" />

<script src="/js/deferred-styles.js?v=${v("/js/deferred-styles.js")}" defer></script>
<script src="/js/visit-beacon.js?v=${v("/js/visit-beacon.js")}" defer></script>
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
export function renderPage(file, { runtime = null } = {}) {
  const { meta, body } = parsePageSource(file);
  let out = expandVersions(body);
  if (out.includes("{{header}}")) out = out.replace("{{header}}", () => renderPhpPartial("header.php").trimEnd());
  if (out.includes("{{footer}}")) out = out.replace("{{footer}}", () => renderPhpPartial("footer.php").trimEnd());
  // 外部本文を差し込む前に、ページ元のテンプレート骨格だけ検証する。
  assertTemplateSkeleton(out, file, meta);
  // 実行時ページ（meta.runtime）… Node が最新の JSON で書き出す。runtime が null ならデータ無しの控え（fallback）
  let runtimeHead = "";
  if (out.includes("{{logs}}")) out = out.replace("{{logs}}", () => renderLogsBody());
  if (meta.runtime === "history") {
    out = out.replace("{{history}}", () => renderHistorySsr(runtime?.history ?? null));
  } else if (meta.runtime === "archive") {
    const ar = renderArchiveSsr(runtime?.archive ?? null);
    out = out.replace("{{archive}}", () => ar.body);
    runtimeHead = ar.jsonLd ? `<script type="application/ld+json">${ar.jsonLd}</script>\n` : "";
  } else if (meta.runtime != null) {
    throw new Error(`${file}: 未知の runtime: ${meta.runtime}`);
  }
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
  // アプリ配布ページ（meta.download）… dl/android.json から版・更新内容・サイズ・リンクを差し込む（Windows 版表示は csproj 由来）
  let downloadHead = "";
  if (meta.download) {
    const dl = downloadValues();
    out = out.replace(/<!--dl-if:(\w+)-->([\s\S]*?)(?:<!--dl-else-->([\s\S]*?))?<!--dl-end-->/g, (_, key, yes, no) => {
      if (!(key in dl)) throw new Error(`${file}: 未知の条件 dl-if:${key}`);
      return dl[key] ? yes : no ?? "";
    });
    out = out.replace(/\{\{dl:(\w+)\}\}/g, (_, key) => {
      if (!(key in dl)) throw new Error(`${file}: 未知の差し込み dl:${key}`);
      return dl[key];
    });
    const leftoverDl = out.match(/\{\{dl:[^}]*\}\}|<!--dl-[^>]*-->/);
    if (leftoverDl) throw new Error(`${file}: 未展開の差し込み ${leftoverDl[0]} が残っています`);
    downloadHead = `<script type="application/ld+json">${dl.jsonLd}</script>\n`;
  }
  // Wiki ページ（meta.wiki）… webui/pages/wiki-data.json から数値・経歴・出典を差し込み、出典 ID 整合性を検証する
  if (meta.wiki) {
    out = expandWiki(out, loadWikiData(), file);
  }
  if (/<\?/.test(out)) throw new Error(`${file}: PHP 構文が残っています`);
  const head = (meta.rawHead != null ? expandVersions(meta.rawHead) + "\n" : renderHead(meta)) + faqHead + downloadHead + runtimeHead + expandVersions(meta.headTail ?? "");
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

/** 実行時ページか（Node が最新データで webui/<name>.html を書き出す。ビルドはデータ無しの <name>.fallback.html を作る） */
export function isRuntimePage(file) {
  return parsePageSource(file).meta.runtime != null;
}
/** ビルド時の出力ファイル名（実行時ページは <name>.fallback.html。実行時の <name>.html は git 管理外） */
export function buildOutputName(file) {
  return isRuntimePage(file) ? file.replace(/\.html$/, ".fallback.html") : file;
}

/**
 * 実行時ページを最新データで組み立てる（services/runtime-pages.js が使う）。
 * paths: { history: history.json のパス, archive: archive-snapshot.json のパス }。読めなければデータ無し（控えと同じ）
 */
export function renderRuntimePage(file, paths = {}) {
  const readJson = (p) => { try { return p ? JSON.parse(readFileSync(p, "utf8")) : null; } catch { return null; } };
  return renderPage(file, { runtime: { history: readJson(paths.history), archive: readJson(paths.archive) } });
}

/** 全ページを生成して書き出す（build.mjs からも使う） */
export function writePages({ log = true } = {}) {
  for (const file of listPages()) {
    const name = buildOutputName(file);
    const out = join(WEBUI, name);
    const html = renderPage(file);
    // 手書きの既存ファイル（生成物の印が無いもの）を誤って上書きしない
    if (existsSync(out) && !readFileSync(out, "utf8").includes("scripts/build/render-pages.mjs が webui/pages/")) {
      throw new Error(`webui/${name} は生成物ではない既存ファイルです。内容を確認して移すか削除してから再実行すること`);
    }
    writeFileSync(out, html);
    if (log) console.log(`[render-pages] 生成: webui/${name}`);
  }
}

/** 生成物が最新でないページの一覧 */
export function stalePages() {
  return listPages().filter((file) => {
    const out = join(WEBUI, buildOutputName(file));
    const cur = existsSync(out) ? readFileSync(out, "utf8").replace(/\r\n/g, "\n") : null;
    return cur !== renderPage(file);
  }).map((f) => `webui/${buildOutputName(f)}`);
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
