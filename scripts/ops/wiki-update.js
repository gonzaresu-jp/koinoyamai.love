#!/usr/bin/env node
"use strict";
/**
 * wiki-update.js - 非公式 Wiki（webui/pages/wiki-data.json）の半自動更新エンジン
 *
 * 設計方針（誤変更の防止・PR 止まり）:
 *   1. 決定論的データ（登録者数・1万人単位マイルストーン・アーカイブ統計）は
 *      AI を使わず既存の一次データから正確に同期する。
 *   2. 経歴の追記候補は、直近の配信要約（video_minutes）・イベント・公式ニュース
 *      （vkano.jp/news）を一次情報として AI（services/ai-client.js）に抽出させる。
 *   3. 既存の経歴 HTML・既存本文・既存出典は一切編集・削除しない（append-only）。
 *   4. AI の提案はコード側で厳格に検証する:
 *      - confidence === "high" のみ自動追記（medium/low は手動確認メモへ降格）
 *      - sourceUrl は入力素材に実在した URL のみ許可（捏造 URL を機械的に遮断）
 *      - 未来日は拒否し、根拠の日付と一致しない・根拠の日付が不明なものは手動確認メモへ降格
 *      - evidenceQuote が根拠 URL の素材テキストに実在しないものは手動確認メモへ降格
 *      - 既存出典と同一 URL / 同一 YouTube video_id は重複スキップ
 *      - 1 回の実行で自動追記は最大 MAX_AI_ADDITIONS 件まで
 *   5. 本スクリプトはローカルファイルを更新し PR 本文を書き出すだけ。
 *      コミット・push・Draft PR 作成は scripts/ops/wiki-update-pr.sh が担う（自動マージなし）。
 *
 * 使い方:
 *   node scripts/ops/wiki-update.js [--dry-run] [--no-ai] [--no-web] [--days 14]
 *                                   [--db /path/to/data.db]
 *                                   [--archive-snapshot /path/to/archive-snapshot.json]
 *                                   [--subscribers /path/to/koinoyamaich.txt]
 *                                   [--pr-body-out /path/to/body.md]
 *                                   [--json-out /path/to/summary.json]
 */

const path = require("path");
const fs = require("fs");
const { pathToFileURL } = require("url");

const ROOT = path.join(__dirname, "..", "..");

/** .env ファイルを安全に読み込む（既存の process.env は上書きしない。node_modules 不要） */
function loadEnvFileSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return;
  try {
    const content = fs.readFileSync(filePath, "utf8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim().replace(/^export\s+/, "");
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      if (process.env[key] !== undefined) continue;
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      process.env[key] = val;
    }
  } catch (_) {}
}

// dotenv は呼び出し元リポジトリ直下（または --env-file 指定）を読む
loadEnvFileSafe(path.join(ROOT, ".env"));

const sqlite3 = require(path.join(ROOT, "services", "sqlite-compat"));
const aiClient = require(path.join(ROOT, "services", "ai-client"));

const DEFAULT_WIKI_DATA = path.join(ROOT, "webui", "pages", "wiki-data.json");
const DEFAULT_SUBSCRIBERS_FILE = path.join(ROOT, "webui", "data", "koinoyamaich.txt");
const DEFAULT_ARCHIVE_SNAPSHOT = path.join(ROOT, "webui", "archive-snapshot.json");
const DEFAULT_DB_PATH = process.env.RAG_DB_PATH || path.join(ROOT, "data.db");

// 外部取得は固定許可リストのみ（SSRF 防止）
const VKANO_NEWS_URL = "https://vkano.jp/news";
const MAX_FETCH_BYTES = 512 * 1024;
const MAX_AI_ADDITIONS = 5;
const MIN_EVIDENCE_QUOTE_LEN = 4;
const MIN_ARCHIVE_VIDEOS_SAFETY = 100;

function todayJstIso(now = new Date()) {
  const jst = new Date(now.getTime() + 9 * 3600 * 1000);
  return jst.toISOString().slice(0, 10);
}

function isoToYearMonthJa(iso) {
  const [y, m] = String(iso).split("-").map(Number);
  return `${y}年${m}月`;
}

function isValidIsoDate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
}

/** HTML タグを状態機械で除去してプレーンテキストにする（正規表現の部分除去を避ける） */
function stripHtmlToText(input, separator = "") {
  const s = String(input || "");
  let out = "";
  let inTag = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "<") {
      inTag = true;
      if (separator) out += separator;
    } else if (ch === ">") {
      inTag = false;
    } else if (!inTag) {
      out += ch;
    }
  }
  return out;
}

/** モデルの思考ブロック（<think>...</think>）をループで除去する */
function stripThinkBlocks(input) {
  let s = String(input || "");
  while (true) {
    const lower = s.toLowerCase();
    const start = lower.indexOf("<think>");
    if (start === -1) break;
    const end = lower.indexOf("</think>", start + 7);
    if (end === -1) {
      s = s.slice(0, start);
      break;
    }
    s = s.slice(0, start) + s.slice(end + 8);
  }
  return s;
}

/** PR 本文用のテキストを安全化（改行・HTMLタグ/コメント・Markdownリンク/画像・GitHubメンション・Issue参照を無害化） */
function sanitizePrText(input) {
  return String(input || "")
    .replace(/\r?\n/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\[/g, "\\[")
    .replace(/@/g, "@\u200B")
    .replace(/#(\d+)/g, "#\u200B$1");
}

/** Markdown テーブルセル用にバックスラッシュ・パイプ・改行・メンション・リンク等を安全にエスケープする */
function escapeMarkdownCell(input) {
  return String(input || "")
    .replace(/\r?\n/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\[/g, "\\[")
    .replace(/@/g, "@\u200B")
    .replace(/#(\d+)/g, "#\u200B$1");
}

/** 構造化出典に書ける安全な https:// URL か（制御文字・空白・バックスラッシュ・ホスト無しを拒否） */
function isSafeHttpsUrl(url) {
  if (typeof url !== "string" || /[\u0000-\u001f\u007f-\u009f\s\\]/.test(url)) return false;
  if (!/^https:\/\/[^/?#]/.test(url)) return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname !== "";
  } catch (_) {
    return false;
  }
}

/**
 * 検証済み URL を PR 本文用の [根拠](URL) リンクにする（URL は改変しないので @ を含んでも開ける）。
 * Markdown や表を壊しうる文字（括弧・| ・` ・<> 等の URL 非標準文字）やユーザー情報（user@host）を含む場合は "" を返す。
 */
function evidenceLink(url) {
  if (!isSafeHttpsUrl(url)) return "";
  if (!/^https:\/\/[A-Za-z0-9.:-]+(?:[/?#][A-Za-z0-9\-._~:/?#@!$&'*+,;=%[\]]*)?$/.test(url)) return "";
  return `[根拠](${url})`;
}

/** テキスト中に含まれる http(s) URL を抽出する */
function extractInlineUrls(text) {
  const found = [];
  for (const m of String(text || "").matchAll(/https?:\/\/[^\s<>「」『』（）()[\]"'、。]+/gi)) {
    found.push(m[0]);
  }
  return found;
}

/** YouTube URL から 11 桁の video_id を抽出する（該当しなければ null） */
function extractYoutubeVideoId(url) {
  if (typeof url !== "string") return null;
  try {
    const u = new URL(url.trim());
    if (u.hostname === "youtu.be") {
      const id = u.pathname.replace(/^\/+/, "").split("/")[0];
      return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
    }
    if (/^(?:www\.|m\.)?youtube\.com$/i.test(u.hostname)) {
      const v = u.searchParams.get("v");
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
      const m = u.pathname.match(/^\/(?:live|shorts|embed)\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/);
      if (m) return m[1];
    }
  } catch (_) {}
  return null;
}

/** 比較用の URL 正規化（YouTube は video_id 統一、末尾スラッシュ統一） */
function canonicalizeUrl(url) {
  if (typeof url !== "string") return "";
  const trimmed = url.trim();
  const vid = extractYoutubeVideoId(trimmed);
  if (vid) return `https://www.youtube.com/watch?v=${vid}`;
  try {
    const u = new URL(trimmed);
    u.hash = "";
    const s = u.toString();
    return s.endsWith("/") && u.pathname !== "/" ? s.slice(0, -1) : s;
  } catch (_) {
    return trimmed;
  }
}

/**
 * webui/data/koinoyamaich.txt を解析する。
 * 各行は "YYYY/MM/DD:29.7" 形式（単位は万人）。
 * @returns {{ latest: { date: string, value: string, num: number, asOf: string } | null, rows: Array<{ date: string, value: string, num: number }> }}
 */
function parseSubscribersText(content) {
  const rows = [];
  for (const rawLine of String(content || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2}):(\d+(?:\.\d+)?)$/);
    if (!m) continue;
    const iso = `${m[1]}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}`;
    if (!isValidIsoDate(iso)) continue;
    const num = parseFloat(m[4]);
    if (!Number.isFinite(num) || num <= 0) continue;
    rows.push({ date: iso, value: m[4], num });
  }
  rows.sort((a, b) => a.date.localeCompare(b.date));
  const last = rows.length ? rows[rows.length - 1] : null;
  const latest = last
    ? { ...last, asOf: isoToYearMonthJa(last.date) }
    : null;
  return { latest, rows };
}

/**
 * 既存の milestones（例: ["10万", "27万", "28万", "29万"]）に含まれない
 * 整数万（30万以上）の「新規突破」マイルストーンを検出する。
 *
 * sinceDate が指定された場合:
 *   - sinceDate より前の行で既に一度でも到達していた整数万は「過去達成済み」とみなして対象外にする
 *   - sinceDate 以降の行で初めて到達した整数万だけを新規マイルストーンとして返す
 */
function detectNewMilestones(rows, existingMilestones = [], { sinceDate = null } = {}) {
  const existingNums = new Set();
  for (const label of existingMilestones) {
    const m = String(label).match(/^(\d+)万$/);
    if (m) existingNums.add(Number(m[1]));
  }
  let maxPrior = existingNums.size ? Math.max(...existingNums) : 29;
  if (sinceDate) {
    for (const row of rows) {
      if (row.date < sinceDate) {
        const floored = Math.floor(row.num);
        if (floored > maxPrior) maxPrior = floored;
      }
    }
  }
  const found = [];
  let target = Math.max(30, maxPrior + 1);
  for (const row of rows) {
    if (sinceDate && row.date < sinceDate) continue;
    while (row.num >= target) {
      if (!existingNums.has(target)) {
        found.push({
          milestone: target,
          label: `${target}万`,
          date: row.date,
        });
        existingNums.add(target);
      }
      target++;
    }
  }
  return found;
}

/**
 * archive-snapshot.json から Wiki 向けの丸め済み統計を算出する。
 * 安全弁: 動画本数が MIN_ARCHIVE_VIDEOS_SAFETY 未満なら異常データとみなして null。
 */
function computeArchiveStats(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.videos)) return null;
  const videos = snapshot.videos;
  if (videos.length < MIN_ARCHIVE_VIDEOS_SAFETY) return null;

  const totalCount = videos.length;
  const roundedCount = Math.floor(totalCount / 10) * 10;
  const videoCountText = `約${roundedCount.toLocaleString("en-US")}本`;

  let totalSec = 0;
  let asmrCount = 0;
  for (const v of videos) {
    if (!v || typeof v !== "object") continue;
    const sec = Number(v.duration_sec);
    if (Number.isFinite(sec) && sec > 0) totalSec += sec;
    const cats = Array.isArray(v.categories) ? v.categories : (v.category ? [v.category] : []);
    if (cats.some((c) => /asmr/i.test(String(c)))) asmrCount++;
  }

  let totalHoursText = null;
  if (totalSec > 0) {
    const totalHours = totalSec / 3600;
    const roundedHours = Math.floor(totalHours / 100) * 100;
    if (roundedHours >= 1000) {
      totalHoursText = `${roundedHours.toLocaleString("en-US")}時間以上`;
    }
  }

  let asmrRatioText = null;
  if (totalCount > 0 && asmrCount > 0) {
    const tenths = Math.round((asmrCount / totalCount) * 10);
    if (tenths >= 1 && tenths <= 9) {
      asmrRatioText = `約${tenths}割`;
    }
  }

  return {
    rawVideoCount: totalCount,
    rawTotalHours: Math.floor(totalSec / 3600),
    videoCountText,
    totalHoursText,
    asmrRatioText,
  };
}

/** 既存 wiki-data.json（および任意のページ本文 HTML）から既出の URL / YouTube video_id 集合を集める */
function collectExistingReferences(wikiData, extraHtml = "") {
  const urls = new Set();
  const videoIds = new Set();
  const addUrl = (raw) => {
    if (!raw || typeof raw !== "string") return;
    const clean = raw.replace(/&amp;/g, "&");
    const canon = canonicalizeUrl(clean);
    if (canon) urls.add(canon);
    const vid = extractYoutubeVideoId(clean);
    if (vid) videoIds.add(vid);
  };
  const scanHtml = (html) => {
    if (typeof html !== "string") return;
    for (const m of html.matchAll(/href="(https?:\/\/[^"]+)"/g)) addUrl(m[1]);
  };
  scanHtml(extraHtml);
  for (const s of wikiData.sources || []) {
    if (s.url) addUrl(s.url);
    scanHtml(s.html);
    scanHtml(s.htmlTemplate);
  }
  for (const h of wikiData.history || []) {
    scanHtml(h.html);
    for (const e of h.entries || []) {
      for (const l of e.links || []) addUrl(l.url);
    }
  }
  return { urls, videoIds };
}

/** 次の出典 ID（例: src-36）を採番する */
function nextSourceNumber(sources) {
  let maxNum = 0;
  for (const s of sources || []) {
    const m = String(s.id || "").match(/^src-(\d+)$/);
    if (m) maxNum = Math.max(maxNum, Number(m[1]));
  }
  return maxNum + 1;
}

/**
 * ぶいカノ公式ニュース HTML から記事候補（日付・タイトル・URL）を抽出する。
 * サイト構造が変わっても落とさず 0 件として扱う。
 */
function parseVkanoNewsHtml(html, baseUrl = VKANO_NEWS_URL) {
  const items = [];
  const seen = new Set();
  const text = String(html || "");
  const anchorRe = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = anchorRe.exec(text))) {
    const href = m[1].trim();
    if (!href || href.startsWith("#")) continue;
    let parsedUrl;
    try {
      parsedUrl = new URL(href, baseUrl);
    } catch (_) {
      continue;
    }
    // 許可リスト方式: https://vkano.jp/news/<slug> のみ受理（javascript: / data: / vbscript: 等を全排除）
    if (parsedUrl.protocol !== "https:") continue;
    if (parsedUrl.hostname.toLowerCase() !== "vkano.jp") continue;
    if (!parsedUrl.pathname.startsWith("/news/") || parsedUrl.pathname.length <= "/news/".length) continue;
    const absUrl = parsedUrl.toString();
    const plain = stripHtmlToText(m[2], " ").replace(/\s+/g, " ").trim();
    if (!plain || plain.length < 4) continue;
    const dm = plain.match(/(20\d{2})[.\-/年](\d{1,2})[.\-/月](\d{1,2})/);
    const date = dm
      ? `${dm[1]}-${String(dm[2]).padStart(2, "0")}-${String(dm[3]).padStart(2, "0")}`
      : null;
    const title = plain.replace(/(20\d{2})[.\-/年]\d{1,2}[.\-/月]\d{1,2}日?/, "").trim() || plain;
    const key = canonicalizeUrl(absUrl);
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      date: date && isValidIsoDate(date) ? date : null,
      title: title.slice(0, 140),
      url: absUrl,
    });
    if (items.length >= 20) break;
  }
  return items;
}

async function fetchVkanoNews() {
  try {
    const res = await fetch(VKANO_NEWS_URL, {
      headers: { "User-Agent": "koinoyamai-wiki-updater/1.0 (+https://koinoyamai.love)" },
      redirect: "error", // 許可リスト外のホストへ追従しない
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return [];
    const cl = Number(res.headers && typeof res.headers.get === "function" ? res.headers.get("content-length") : 0);
    if (Number.isFinite(cl) && cl > MAX_FETCH_BYTES) return [];
    let html = "";
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_FETCH_BYTES) {
          await reader.cancel().catch(() => {});
          return [];
        }
        chunks.push(Buffer.from(value));
      }
      html = Buffer.concat(chunks).toString("utf8");
    } else {
      const buf = await res.arrayBuffer();
      if (buf.byteLength > MAX_FETCH_BYTES) return [];
      html = Buffer.from(buf).toString("utf8");
    }
    return parseVkanoNewsHtml(html);
  } catch (e) {
    console.warn(`[wiki-update] vkano.jp/news 取得スキップ: ${e.message}`);
    return [];
  }
}

function dbAll(db, sql, params = []) {
  return new Promise((resolve, reject) => db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || []))));
}

// events.start_time は naive(JST) と UTC ISO(Z付き) が混在している（services/scheduler.js 参照）。
// 文字列のまま比較すると最大 9 時間ずれるため、"YYYY-MM-DD HH:MM:SS"（JST）に揃えて比較する。
const EVENT_START_JST_SQL =
  "CASE WHEN start_time LIKE '%Z' OR start_time GLOB '*[+-][0-9][0-9]:[0-9][0-9]' " +
  "THEN datetime(start_time, '+9 hours') ELSE datetime(start_time) END";

/**
 * SQLite (data.db) から直近 days 日間の配信要約（video_minutes）とイベントを収集する。
 * DB が存在しない・テーブルがない場合も空配列で安全に続行する。
 */
async function collectDbSignals(dbPath, days, now = new Date()) {
  if (!dbPath || !fs.existsSync(dbPath)) return { videos: [], events: [] };
  const cutoffDate = new Date(now.getTime() - days * 86400 * 1000);
  const cutoffIso = todayJstIso(cutoffDate);
  const nowJst = new Date(now.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 19).replace("T", " ");
  let db;
  try {
    db = new sqlite3.Database(dbPath, sqlite3.OPEN_READONLY);
  } catch (e) {
    console.warn(`[wiki-update] DB オープン失敗（スキップ）: ${e.message}`);
    return { videos: [], events: [] };
  }
  try {
    const tables = await dbAll(db, "SELECT name FROM sqlite_master WHERE type='table'");
    const tableSet = new Set(tables.map((t) => t.name));

    const videosMap = new Map();
    if (tableSet.has("video_minutes")) {
      const rows = await dbAll(
        db,
        `SELECT video_id, title, stream_date_jst, url, section, topic, facts, summary
         FROM video_minutes
         WHERE substr(stream_date_jst, 1, 10) >= ?
         ORDER BY stream_date_jst DESC, start_ms ASC
         LIMIT 400`,
        [cutoffIso]
      );
      for (const r of rows) {
        const vid = String(r.video_id || "").trim();
        if (!vid) continue;
        const date = String(r.stream_date_jst || "").slice(0, 10);
        const url = r.url && /^https?:\/\//.test(r.url) ? r.url : `https://www.youtube.com/watch?v=${vid}`;
        if (!videosMap.has(vid)) {
          videosMap.set(vid, {
            videoId: vid,
            date: isValidIsoDate(date) ? date : null,
            title: String(r.title || "").trim(),
            url: canonicalizeUrl(url),
            highlights: [],
          });
        }
        const entry = videosMap.get(vid);
        if (entry.highlights.length < 12) {
          let facts = [];
          try {
            const parsed = JSON.parse(r.facts || "[]");
            if (Array.isArray(parsed)) facts = parsed.map((x) => String(x).trim()).filter(Boolean);
          } catch (_) {}
          const summaryStr = String(r.summary || "").trim();
          const line = [r.topic || r.section, facts.join(" / "), summaryStr].filter(Boolean).join(" — ");
          if (line) entry.highlights.push(line.slice(0, 220));
        }
      }
    }

    const events = [];
    if (tableSet.has("events")) {
      const rows = await dbAll(
        db,
        `SELECT title, start_jst, url, platform, event_type, description
         FROM (SELECT *, ${EVENT_START_JST_SQL} AS start_jst FROM events)
         WHERE substr(start_jst, 1, 10) >= ? AND start_jst <= ? AND confirmed = 1
           AND status != 'cancelled' AND event_type != 'memo'
         ORDER BY start_jst DESC
         LIMIT 60`,
        [cutoffIso, nowJst]
      );
      for (const r of rows) {
        const date = String(r.start_jst || "").slice(0, 10);
        const url = r.url && /^https?:\/\//.test(r.url) ? canonicalizeUrl(r.url) : null;
        events.push({
          date: isValidIsoDate(date) ? date : null,
          title: String(r.title || "").trim(),
          platform: String(r.platform || "").trim(),
          eventType: String(r.event_type || "").trim(),
          url,
          description: String(r.description || "").trim().slice(0, 200),
        });
      }
    }

    return { videos: [...videosMap.values()], events };
  } catch (e) {
    console.warn(`[wiki-update] DB 読み取り失敗（スキップ）: ${e.message}`);
    return { videos: [], events: [] };
  } finally {
    try { db.close(); } catch (_) {}
  }
}

/** 既存の .env 設定から ai-client 用のフォールバック経路一覧を組み立てる */
function buildAiRoutes() {
  const routes = [];
  if (process.env.WIKI_AI_ENDPOINT && process.env.WIKI_AI_MODEL) {
    routes.push({
      name: process.env.WIKI_AI_PROVIDER || "custom",
      endpoint: process.env.WIKI_AI_ENDPOINT,
      apiKey: process.env.WIKI_AI_API_KEY || "",
      model: process.env.WIKI_AI_MODEL,
    });
  }
  if (process.env.GEMINI_API_KEY) {
    routes.push({
      name: "gemini",
      endpoint: process.env.GEMINI_URL || "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      apiKey: process.env.GEMINI_API_KEY,
      model: process.env.WIKI_GEMINI_MODEL || process.env.RAG_CHAT_MODEL || "gemini-3.5-flash-lite",
    });
  }
  if (process.env.MINUTES_API_URL && process.env.MINUTES_API_KEY && process.env.MINUTES_MODEL) {
    routes.push({
      name: "cloudflare",
      endpoint: process.env.MINUTES_API_URL,
      apiKey: process.env.MINUTES_API_KEY,
      model: process.env.MINUTES_MODEL,
      body: { chat_template_kwargs: { enable_thinking: false } },
    });
  }
  if (process.env.GROQ_API_KEY) {
    routes.push({
      name: "groq",
      endpoint: process.env.MINUTES_GROQ_URL || "https://api.groq.com/openai/v1/chat/completions",
      apiKey: process.env.GROQ_API_KEY,
      model: process.env.MINUTES_GROQ_MODEL || "qwen/qwen3.8-27b",
    });
  }
  return routes;
}

/** AI に渡した一次情報から許可済み根拠 URL マップを構築する */
function buildAllowedEvidenceUrls(signals) {
  // canonicalUrl -> { url, title, date, records: [{ date, texts }] }
  // チャンネル URL のように複数のイベントが同じ URL を持つことがあるため、
  // 日付と素材テキストの組は混ぜずに records へ 1 件ずつ残す（別の日の引用で通さない）
  const map = new Map();
  const add = (item, texts) => {
    if (!item.url) return;
    const c = canonicalizeUrl(item.url);
    if (!map.has(c)) map.set(c, { url: c, title: item.title, date: item.date, records: [] });
    map.get(c).records.push({ date: item.date, texts: texts.filter(Boolean) });
  };
  for (const v of signals.videos || []) add(v, [v.title, ...(v.highlights || [])]);
  const videoUrls = new Set(map.keys());
  for (const e of signals.events || []) {
    // 配信要約がある動画は、その配信日を正とする（登録上の予定日が食い違うイベントは根拠にしない）
    const c = e.url ? canonicalizeUrl(e.url) : "";
    if (videoUrls.has(c) && map.get(c).date !== e.date) continue;
    add(e, [e.title, e.description]);
  }
  for (const n of signals.news || []) add(n, [n.title]);
  return map;
}

/** 引用照合用に連続する空白・改行を 1 個の半角スペースへ揃える */
function normalizeWhitespace(s) {
  return String(s || "").replace(/\s+/g, " ").trim();
}

/**
 * AI の生レスポンスを厳格に検証し、安全な追記候補と手動確認メモに振り分ける。
 *
 * ガードレール:
 * - 入力素材に存在しない URL（ハルシネーション）は即拒否（rejected へ記録）
 * - 未来日（JST）の提案は拒否
 * - confidence !== "high" は自動追記せず manualReviewNotes へ降格
 * - 根拠の日付と一致しない / 根拠の日付が不明な提案は manualReviewNotes へ降格
 * - evidenceQuote が空、または根拠 URL の素材テキストに含まれない提案は manualReviewNotes へ降格
 * - 既存出典と同一 URL / video_id の重複はスキップ
 * - HTML タグを含む提案は拒否
 * - 自動追記は最大 MAX_AI_ADDITIONS 件まで
 */
function filterAiProposals(rawParsed, { allowedUrlMap, existingRefs, todayIso = todayJstIso(), maxAdditions = MAX_AI_ADDITIONS }) {
  const accepted = [];
  const manualNotes = [];
  const rejected = [];

  const parsed = rawParsed && typeof rawParsed === "object" ? rawParsed : {};
  const rawAdditions = Array.isArray(parsed.historyAdditions) ? parsed.historyAdditions : [];
  const rawNotes = Array.isArray(parsed.manualReviewNotes) ? parsed.manualReviewNotes : [];

  const seenAddedUrls = new Set();

  for (const item of rawAdditions) {
    if (!item || typeof item !== "object") continue;
    const date = String(item.date || "").trim();
    const text = String(item.text || "").trim();
    const sourceUrlRaw = String(item.sourceUrl || "").trim();
    const sourceTitle = String(item.sourceTitle || "").trim();
    const sourceNote = String(item.sourceNote || "").trim();
    const evidenceQuote = String(item.evidenceQuote || "").trim();
    const confidence = String(item.confidence || "").toLowerCase().trim();

    if (!isValidIsoDate(date)) {
      rejected.push({ reason: `不正な日付: ${date}`, item });
      continue;
    }
    const yearNum = Number(date.slice(0, 4));
    if (yearNum < 2020 || yearNum > 2100) {
      rejected.push({ reason: `年が許容範囲外 (2020〜2100): ${date}`, item });
      continue;
    }
    if (date > todayIso) {
      rejected.push({ reason: `未来の日付: ${date}（本日 ${todayIso}）`, item });
      continue;
    }
    if (text.length < 5 || text.length > 200) {
      rejected.push({ reason: `テキスト長が範囲外 (${text.length}字)`, item });
      continue;
    }
    if (/[<>]/.test(text) || /[<>]/.test(sourceTitle) || /[<>]/.test(sourceNote)) {
      rejected.push({ reason: "HTML タグ文字 (< / >) を含むため拒否", item });
      continue;
    }
    const canonUrl = canonicalizeUrl(sourceUrlRaw);
    if (!canonUrl || !allowedUrlMap.has(canonUrl)) {
      rejected.push({ reason: `入力素材に存在しない根拠 URL（ハルシネーション疑い）: ${sourceUrlRaw}`, item });
      continue;
    }
    if (!isSafeHttpsUrl(canonUrl)) {
      rejected.push({ reason: `安全な https:// URL ではないため拒否: ${canonUrl}`, item });
      continue;
    }
    // 本文・出典タイトル・補足に書かれた URL も許可リスト外なら拒否（捏造 URL の混入防止）
    const inlineUrls = [...extractInlineUrls(text), ...extractInlineUrls(sourceTitle), ...extractInlineUrls(sourceNote)];
    const badInlineUrl = inlineUrls.find((u) => !allowedUrlMap.has(canonicalizeUrl(u)));
    if (badInlineUrl) {
      rejected.push({ reason: `本文・補足に許可外 URL を含むため拒否: ${badInlineUrl}`, item });
      continue;
    }
    const vid = extractYoutubeVideoId(canonUrl);
    if (existingRefs.urls.has(canonUrl) || (vid && existingRefs.videoIds.has(vid))) {
      rejected.push({ reason: `既存出典と重複: ${canonUrl}`, item });
      continue;
    }
    if (seenAddedUrls.has(canonUrl)) {
      rejected.push({ reason: `同一実行内の重複 URL: ${canonUrl}`, item });
      continue;
    }
    if (confidence !== "high") {
      manualNotes.push({
        section: "経歴（信頼度中/低のため自動反映せず）",
        suggestion: `${date}: ${text}`,
        sourceUrl: canonUrl,
        evidenceQuote: evidenceQuote || sourceNote,
      });
      continue;
    }
    const ev = allowedUrlMap.get(canonUrl);
    const sameDateRecords = ev.records.filter((r) => r.date && r.date === date);
    if (!sameDateRecords.length) {
      const evDates = [...new Set(ev.records.map((r) => r.date).filter(Boolean))].join(", ");
      manualNotes.push({
        section: `経歴（根拠の日付${evDates ? ` ${evDates} と不一致` : "が不明"}のため自動反映せず）`,
        suggestion: `${date}: ${text}`,
        sourceUrl: canonUrl,
        evidenceQuote,
      });
      continue;
    }
    const quote = normalizeWhitespace(evidenceQuote);
    if (!quote || quote.length < MIN_EVIDENCE_QUOTE_LEN) {
      manualNotes.push({
        section: `経歴（根拠の引用が${quote ? `短すぎる（${MIN_EVIDENCE_QUOTE_LEN}文字未満）` : "ない"}ため自動反映せず）`,
        suggestion: `${date}: ${text}`,
        sourceUrl: canonUrl,
        evidenceQuote,
      });
      continue;
    }
    if (!sameDateRecords.some((r) => r.texts.some((t) => normalizeWhitespace(t).includes(quote)))) {
      manualNotes.push({
        section: "経歴（根拠の引用が素材に見つからないため自動反映せず）",
        suggestion: `${date}: ${text}`,
        sourceUrl: canonUrl,
        evidenceQuote,
      });
      continue;
    }
    if (accepted.length >= maxAdditions) {
      manualNotes.push({
        section: "経歴（上限件数超過のため手動確認）",
        suggestion: `${date}: ${text}`,
        sourceUrl: canonUrl,
        evidenceQuote: evidenceQuote || sourceNote,
      });
      continue;
    }

    seenAddedUrls.add(canonUrl);
    accepted.push({
      date,
      text,
      sourceTitle: sourceTitle || ev.title || canonUrl,
      sourceUrl: canonUrl,
      sourceNote: sourceNote || evidenceQuote || "一次情報に基づく自動抽出",
      evidenceQuote: evidenceQuote || sourceNote || "",
      confidence: "high",
    });
  }

  for (const n of rawNotes) {
    if (!n || typeof n !== "object") continue;
    const suggestion = String(n.suggestion || "").trim();
    if (!suggestion) continue;
    const rawUrl = String(n.sourceUrl || "").trim();
    const canonUrl = rawUrl ? canonicalizeUrl(rawUrl) : "";
    manualNotes.push({
      section: String(n.section || "その他").trim().slice(0, 60),
      suggestion: suggestion.slice(0, 300),
      sourceUrl: canonUrl && allowedUrlMap.has(canonUrl) ? canonUrl : "",
      evidenceQuote: String(n.evidenceQuote || "").trim().slice(0, 200),
    });
  }

  return { accepted, manualNotes, rejected };
}

/** AI へ渡すプロンプトを組み立てる */
function buildAiMessages(wikiData, signals, todayIso) {
  const recentHistorySummary = (wikiData.history || [])
    .slice(-8)
    .map((h) => `- ${h.year}年${h.month}月: ${stripHtmlToText(h.html || (h.entries || []).map((e) => e.text).join(" / ")).slice(0, 200)}`)
    .join("\n");

  const payload = {
    recentVideos: signals.videos.slice(0, 20),
    recentEvents: signals.events.slice(0, 20),
    vkanoNews: signals.news.slice(0, 15),
  };

  return [
    {
      role: "system",
      content:
        "あなたは VTuber「恋乃夜まい」の非公式 Wiki 更新アシスタントです。\n" +
        "与えられた直近の一次情報（配信要約・確定イベント・ぶいカノ公式ニュース）だけから、" +
        "Wiki の「経歴（年表）」に追記すべき【明確な節目・重要出来事】だけを厳選して JSON で出力してください。\n\n" +
        "【経歴に追加してよい例】\n" +
        "- 新衣装・3Dモデル・新髪型のお披露目\n" +
        "- 記念配信（周年、誕生日、登録者マイルストーン記念）\n" +
        "- 商品・ボイス作品（DLsite等）・グッズ・楽曲・コラボ企画の発売や発表\n" +
        "- 外部イベント・番組出演、ぶいカノ公式ニュース（新メンバーデビュー、事務所重要発表など）\n" +
        "- 活動方針の大きな変更（チャンネル開設、定期枠の開始/終了など）\n\n" +
        "【絶対に追加してはいけない例】\n" +
        "- 通常の雑談・ASMR・歌枠・ゲーム配信（特別な発表がない日常配信）\n" +
        "- 入力データに含まれない日付・数値・URL・事実の推測や補完\n" +
        "- 既存の経歴にすでにある出来事の重複\n" +
        "- 未確定の噂や予定（予定段階のものは manualReviewNotes に留める）\n" +
        "- 今日の日付より後の出来事\n\n" +
        "【出力フォーマット】\n" +
        "次の JSON オブジェクト 1 つだけを返してください（Markdown コードブロックや説明文は禁止）。\n" +
        "該当する出来事が無ければ空配列にしてください。\n" +
        "{\n" +
        '  "historyAdditions": [\n' +
        "    {\n" +
        '      "date": "YYYY-MM-DD（根拠にした入力データの date と同じ日付）",\n' +
        '      "text": "経歴に載せる簡潔な1文（HTMLタグ禁止、日付接頭辞は不要、例: 誕生日記念配信を実施）",\n' +
        '      "sourceTitle": "出典表示名（例: YouTube「タイトル」（YYYY年M月D日））",\n' +
        '      "sourceUrl": "入力データ内に記載されたURLをそのまま完全一致でコピー",\n' +
        '      "sourceNote": "出典欄に書く補足説明（1文）",\n' +
        '      "evidenceQuote": "sourceUrl と同じ項目の title / highlights / description から根拠部分を一字一句そのまま抜粋（必須・要約や言い換え禁止）",\n' +
        '      "confidence": "high" | "medium"\n' +
        "    }\n" +
        "  ],\n" +
        '  "manualReviewNotes": [\n' +
        "    {\n" +
        '      "section": "人物 / プロフィール / 衣装 等",\n' +
        '      "suggestion": "既存本文の確認・更新提案（自動編集はされない）",\n' +
        '      "sourceUrl": "入力データ内のURL（あれば）",\n' +
        '      "evidenceQuote": "根拠の抜粋"\n' +
        "    }\n" +
        "  ]\n" +
        "}",
    },
    {
      role: "user",
      content:
        `【今日の日付（JST）】\n${todayIso}\n\n` +
        `【既存の最新経歴（重複防止用）】\n${recentHistorySummary}\n\n` +
        `【直近の一次情報（JSON）】\n${JSON.stringify(payload)}`,
    },
  ];
}

/** AI を呼び出して直近の一次情報から経歴追記候補を抽出する */
async function askAiForProposals(wikiData, signals, todayIso) {
  const routes = buildAiRoutes();
  if (!routes.length) {
    console.log("[wiki-update] AI API キー未設定のため AI 抽出をスキップします");
    return { raw: null, skipped: "no_ai_routes" };
  }
  if (!signals.videos.length && !signals.events.length && !signals.news.length) {
    console.log("[wiki-update] 直近の一次情報が 0 件のため AI 抽出をスキップします");
    return { raw: null, skipped: "no_signals" };
  }

  const r = await aiClient.chat({
    kind: "wiki-update",
    routes,
    messages: buildAiMessages(wikiData, signals, todayIso),
    temperature: 0.1,
    maxTokens: 3200,
    timeoutMs: 90000,
  });
  const finishReason = r.data?.choices?.[0]?.finish_reason || null;
  if (finishReason === "length") {
    const err = new Error(`AI 出力がトークン上限で途切れました (finish_reason=length, provider=${r.provider}, model=${r.model})`);
    err.classification = "truncated";
    err.provider = r.provider;
    err.model = r.model;
    throw err;
  }
  const cleaned = stripThinkBlocks(r.content || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/, "")
    .trim();
  return { raw: JSON.parse(cleaned), provider: r.provider, model: r.model, finishReason };
}

/** wikiData の history 配列へ（年月昇順・同月内 day 昇順を保って）構造化エントリを追記する */
function appendHistoryEntry(wikiData, { year, month, entry }) {
  let bucket = wikiData.history.find((h) => h.year === year && h.month === month);
  if (!bucket) {
    bucket = { year, month, entries: [] };
    wikiData.history.push(bucket);
    wikiData.history.sort((a, b) => (a.year * 100 + a.month) - (b.year * 100 + b.month));
  }
  if (!Array.isArray(bucket.entries)) bucket.entries = [];
  bucket.entries.push(entry);
  bucket.entries.sort((a, b) => (a.day != null ? a.day : 99) - (b.day != null ? b.day : 99));
}

/**
 * 決定論的更新と検証済み AI 提案を wikiData のディープコピーに適用する。
 * 既存エントリは破壊しない。
 */
function applyWikiUpdates(originalData, {
  todayIso,
  subscribers,
  archiveStats,
  acceptedAi = [],
}) {
  const next = JSON.parse(JSON.stringify(originalData));
  const changes = [];

  // 1. 登録者数（数値が変わった場合のみ更新。数値不変なら単体では更新しない）
  if (subscribers && subscribers.latest) {
    const curVal = next.stats.subscribers.value;
    if (subscribers.latest.value !== curVal) {
      next.stats.subscribers.value = subscribers.latest.value;
      next.stats.subscribers.asOf = subscribers.latest.asOf;
      changes.push({
        kind: "subscribers",
        summary: `登録者数を 約${curVal}万人 → 約${subscribers.latest.value}万人（${subscribers.latest.asOf}時点）へ更新`,
        evidence: `webui/data/koinoyamaich.txt (${subscribers.latest.date}:${subscribers.latest.value})`,
      });
    }
    const milestoneSinceDate = originalData.stats.subscribers.milestoneCheckedUntil || originalData.lastUpdated;
    const newMilestones = detectNewMilestones(subscribers.rows, next.stats.subscribers.milestones, {
      sinceDate: milestoneSinceDate,
    });
    for (const ms of newMilestones) {
      next.stats.subscribers.milestones.push(ms.label);
      const [y, m, d] = ms.date.split("-").map(Number);
      appendHistoryEntry(next, {
        year: y,
        month: m,
        entry: {
          day: d,
          text: `チャンネル登録者${ms.label}人を突破`,
          cites: ["src-30"],
        },
      });
      changes.push({
        kind: "milestone",
        summary: `経歴に「${y}年${m}月${d}日: チャンネル登録者${ms.label}人を突破」を追加`,
        evidence: `webui/data/koinoyamaich.txt (${ms.date})`,
      });
    }
  }

  // 2. アーカイブ統計（丸め後の表記が変わった項目のみ更新）
  if (archiveStats) {
    const curArch = next.stats.archive;
    const archDiffs = [];
    if (archiveStats.videoCountText && archiveStats.videoCountText !== curArch.videoCountText) {
      archDiffs.push(`収録本数 ${curArch.videoCountText} → ${archiveStats.videoCountText}`);
      curArch.videoCountText = archiveStats.videoCountText;
    }
    if (archiveStats.totalHoursText && archiveStats.totalHoursText !== curArch.totalHoursText) {
      archDiffs.push(`総配信時間 ${curArch.totalHoursText} → ${archiveStats.totalHoursText}`);
      curArch.totalHoursText = archiveStats.totalHoursText;
    }
    if (archiveStats.asmrRatioText && archiveStats.asmrRatioText !== curArch.asmrRatioText) {
      archDiffs.push(`ASMR比率 ${curArch.asmrRatioText} → ${archiveStats.asmrRatioText}`);
      curArch.asmrRatioText = archiveStats.asmrRatioText;
    }
    if (archDiffs.length) {
      curArch.asOf = isoToYearMonthJa(todayIso);
      changes.push({
        kind: "archiveStats",
        summary: `アーカイブ統計を更新（${archDiffs.join("、")}）`,
        evidence: `archive-snapshot.json (実測 ${archiveStats.rawVideoCount}本 / ${archiveStats.rawTotalHours}時間)`,
      });
    }
  }

  // 3. 検証済み AI 経歴追記（append-only + 新規出典自動採番）
  let srcNum = nextSourceNumber(next.sources);
  for (const item of acceptedAi) {
    const srcId = `src-${srcNum++}`;
    next.sources.push({
      id: srcId,
      title: item.sourceTitle,
      url: item.sourceUrl,
      note: item.sourceNote,
    });
    const [y, m, d] = item.date.split("-").map(Number);
    appendHistoryEntry(next, {
      year: y,
      month: m,
      entry: {
        day: d,
        text: item.text,
        cites: [srcId],
      },
    });
    changes.push({
      kind: "aiHistory",
      date: item.date,
      sourceId: srcId,
      sourceUrl: item.sourceUrl,
      evidenceQuote: item.evidenceQuote,
      summary: `経歴に追記: ${item.date} — ${item.text} [${srcId}]`,
      evidence: item.sourceUrl,
    });
  }

  if (changes.length > 0) {
    // 他の更新が入ったタイミングで、登録者数の時点年月・マイルストーン確認済み日付も最新に揃える
    if (subscribers && subscribers.latest) {
      if (subscribers.latest.asOf !== next.stats.subscribers.asOf) {
        next.stats.subscribers.asOf = subscribers.latest.asOf;
      }
      next.stats.subscribers.milestoneCheckedUntil = subscribers.latest.date;
    }
    next.lastUpdated = todayIso;
  }

  return { changed: changes.length > 0, data: next, changes };
}

/** 人間レビュー・ファクトチェック用の PR 本文を生成する */
function buildPrBody({ todayIso, changes, manualNotes = [], rejected = [], aiMeta = null, aiError = null }) {
  const lines = [];
  lines.push("## 変更概要");
  lines.push(`\`scripts/ops/wiki-update.js\` による非公式 Wiki の自動更新提案（${todayIso}）です。`);
  lines.push("誤変更防止のため **Draft PR で留めています**。内容と根拠を確認のうえ、問題なければマージしてください。");
  lines.push("");

  if (aiError) {
    lines.push("> [!WARNING]");
    lines.push(`> 今回の実行では AI 抽出が失敗したため、決定論的データ（登録者数・アーカイブ統計等）のみ反映しています。`);
    lines.push(`> 詳細: ${sanitizePrText(aiError.message || String(aiError))}`);
    lines.push("");
  }

  lines.push("### 自動反映した変更（ファクトチェック対象）");
  lines.push("| 種別 | 内容 | 根拠 |");
  lines.push("|---|---|---|");
  for (const c of changes) {
    const safeSummary = escapeMarkdownCell(c.summary);
    // sourceUrl は filterAiProposals の許可リスト検証を通った URL のみ。それ以外の evidence はリンク化しない
    const safeEvidence = evidenceLink(c.sourceUrl) || escapeMarkdownCell(c.evidence);
    const quote = c.evidenceQuote ? `<br>抜粋: ${escapeMarkdownCell(String(c.evidenceQuote).slice(0, 120))}` : "";
    lines.push(`| ${escapeMarkdownCell(c.kind)} | ${safeSummary} | ${safeEvidence}${quote} |`);
  }
  lines.push("");

  if (manualNotes.length) {
    lines.push("### 手動確認メモ（既存本文は自動改変していません）");
    for (const n of manualNotes) {
      const evidence = evidenceLink(n.sourceUrl);
      const link = evidence ? ` (${evidence})` : "";
      const q = n.evidenceQuote ? ` — 抜粋: ${sanitizePrText(n.evidenceQuote)}` : "";
      lines.push(`- **[${sanitizePrText(n.section)}]** ${sanitizePrText(n.suggestion)}${link}${q}`);
    }
    lines.push("");
  }

  if (rejected.length) {
    lines.push("<details>");
    lines.push(`<summary>ガードレールで自動除外した AI 提案（${rejected.length} 件）</summary>`);
    lines.push("");
    for (const r of rejected) {
      lines.push(`- ${sanitizePrText(r.reason)}`);
    }
    lines.push("</details>");
    lines.push("");
  }

  lines.push("## 変更の種類");
  lines.push("- [ ] 感度の高い変更（AGENTS.md §13 の一覧に該当）→ 独立レビュー必須");
  lines.push("- [x] 通常の変更（Wiki コンテンツの更新提案）");
  lines.push("- [ ] ドキュメントのみ");
  lines.push("- [ ] データ更新のみ");
  lines.push("");

  lines.push("## この PR が含むべきファイル（AGENTS.md §14）");
  lines.push("```");
  lines.push("webui/pages/wiki-data.json");
  lines.push("webui/wiki.html");
  lines.push("```");
  lines.push("");

  lines.push("## 検証内容");
  lines.push("- [x] `node scripts/build/render-pages.mjs --check`（生成物鮮度・出典 ID 整合性チェック）");
  lines.push("- [ ] CI の `check` / `links`（リンク切れ検査）の通過を確認");
  lines.push("- [ ] 追加・更新内容の事実確認（人間レビュー）");
  if (aiMeta && aiMeta.provider) {
    lines.push(`- AI 抽出経路: \`${aiMeta.provider}\` / \`${aiMeta.model}\``);
  }
  lines.push("");

  lines.push("## 影響範囲");
  lines.push("- 仮公開中の Wiki ページ（`/wiki.php` → `webui/wiki.html`）のみ。API・DB・バックグラウンドプロセスへの影響なし。");
  lines.push("");

  return lines.join("\n");
}

function parseCliArgs(argv) {
  const opts = {
    dryRun: false,
    noAi: false,
    noWeb: false,
    days: 14,
    wikiDataPath: DEFAULT_WIKI_DATA,
    subscribersPath: DEFAULT_SUBSCRIBERS_FILE,
    archiveSnapshotPath: DEFAULT_ARCHIVE_SNAPSHOT,
    dbPath: DEFAULT_DB_PATH,
    envFile: null,
    prBodyOut: null,
    jsonOut: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--no-ai") opts.noAi = true;
    else if (a === "--no-web") opts.noWeb = true;
    else if (a === "--days" && argv[i + 1]) opts.days = Math.max(1, Math.min(90, parseInt(argv[++i], 10) || 14));
    else if (a === "--wiki-data" && argv[i + 1]) opts.wikiDataPath = argv[++i];
    else if (a === "--subscribers" && argv[i + 1]) opts.subscribersPath = argv[++i];
    else if (a === "--archive-snapshot" && argv[i + 1]) opts.archiveSnapshotPath = argv[++i];
    else if (a === "--db" && argv[i + 1]) opts.dbPath = argv[++i];
    else if (a === "--env-file" && argv[i + 1]) opts.envFile = argv[++i];
    else if (a === "--pr-body-out" && argv[i + 1]) opts.prBodyOut = argv[++i];
    else if (a === "--json-out" && argv[i + 1]) opts.jsonOut = argv[++i];
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.envFile) loadEnvFileSafe(opts.envFile);
  const todayIso = todayJstIso();

  const renderPages = await import(pathToFileURL(path.join(ROOT, "scripts", "build", "render-pages.mjs")).href);
  const currentData = renderPages.loadWikiData(opts.wikiDataPath);
  const wikiPageHtmlPath = path.join(path.dirname(opts.wikiDataPath), "wiki.html");
  const wikiPageHtml = fs.existsSync(wikiPageHtmlPath) ? fs.readFileSync(wikiPageHtmlPath, "utf8") : "";
  const existingRefs = collectExistingReferences(currentData, wikiPageHtml);

  // 1. 決定論的データ読み込み
  let subscribers = null;
  if (opts.subscribersPath && fs.existsSync(opts.subscribersPath)) {
    subscribers = parseSubscribersText(fs.readFileSync(opts.subscribersPath, "utf8"));
  }
  let archiveStats = null;
  if (opts.archiveSnapshotPath && fs.existsSync(opts.archiveSnapshotPath)) {
    try {
      const snap = JSON.parse(fs.readFileSync(opts.archiveSnapshotPath, "utf8"));
      archiveStats = computeArchiveStats(snap);
    } catch (e) {
      console.warn(`[wiki-update] archive-snapshot 読み込みスキップ: ${e.message}`);
    }
  }

  // 2. AI 抽出（--no-ai 時はスキップ）
  let acceptedAi = [];
  let manualNotes = [];
  let rejected = [];
  let aiMeta = null;
  let aiError = null;

  if (!opts.noAi) {
    const dbSignals = await collectDbSignals(opts.dbPath, opts.days);
    const news = opts.noWeb ? [] : await fetchVkanoNews();
    const signals = { ...dbSignals, news };
    const allowedUrlMap = buildAllowedEvidenceUrls(signals);
    try {
      const aiRes = await askAiForProposals(currentData, signals, todayIso);
      if (aiRes.raw) {
        aiMeta = { provider: aiRes.provider, model: aiRes.model };
        const filtered = filterAiProposals(aiRes.raw, { allowedUrlMap, existingRefs, todayIso });
        acceptedAi = filtered.accepted;
        manualNotes = filtered.manualNotes;
        rejected = filtered.rejected;
      }
    } catch (e) {
      // AI 失敗でも決定論的データの更新は落とさないが、summary.aiError に記録してラッパーから WARN 通知させる
      aiError = {
        message: String(e && e.message ? e.message : e).slice(0, 300),
        classification: e && e.classification ? e.classification : null,
        status: e && e.status ? e.status : null,
        provider: e && e.provider ? e.provider : null,
        model: e && e.model ? e.model : null,
      };
      console.warn(`[wiki-update] AI 抽出が失敗したため決定論的更新のみ継続: ${aiError.message}`);
    }
  }

  // 3. 変更適用 + スキーマ検証
  const result = applyWikiUpdates(currentData, {
    todayIso,
    subscribers,
    archiveStats,
    acceptedAi,
  });

  if (result.changed) {
    renderPages.validateWikiData(result.data);
  }

  const prBody = result.changed
    ? buildPrBody({ todayIso, changes: result.changes, manualNotes, rejected, aiMeta, aiError })
    : "";

  const summary = {
    changed: result.changed,
    todayIso,
    changesCount: result.changes.length,
    changes: result.changes,
    manualNotesCount: manualNotes.length,
    manualNotes,
    rejectedCount: rejected.length,
    aiMeta,
    aiError,
  };

  if (opts.jsonOut) {
    fs.writeFileSync(opts.jsonOut, JSON.stringify(summary, null, 2) + "\n", "utf8");
  }
  if (opts.prBodyOut && prBody) {
    fs.writeFileSync(opts.prBodyOut, prBody, "utf8");
  }

  if (!result.changed) {
    console.log("[wiki-update] 変更なし（PR 作成不要）");
    if (manualNotes.length) {
      console.log(`[wiki-update] 参考メモ ${manualNotes.length} 件あり（自動反映対象なし）:`);
      for (const n of manualNotes) {
        const src = n.sourceUrl ? ` (${n.sourceUrl})` : "";
        console.log(`  - [${n.section}] ${n.suggestion}${src}`);
      }
    }
    return;
  }

  if (opts.dryRun) {
    console.log("[wiki-update] --dry-run モード（ファイル書き込みなし）");
    console.log(JSON.stringify(summary, null, 2));
    console.log("\n--- PR BODY PREVIEW ---\n" + prBody);
    return;
  }

  fs.writeFileSync(opts.wikiDataPath, JSON.stringify(result.data, null, 2) + "\n", "utf8");
  renderPages.writePages({ log: true });
  console.log(`[wiki-update] 更新完了（変更 ${result.changes.length} 件 / 除外 ${rejected.length} 件）`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[wiki-update] ERROR: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  todayJstIso,
  isoToYearMonthJa,
  stripHtmlToText,
  stripThinkBlocks,
  sanitizePrText,
  escapeMarkdownCell,
  isSafeHttpsUrl,
  extractYoutubeVideoId,
  canonicalizeUrl,
  parseSubscribersText,
  detectNewMilestones,
  computeArchiveStats,
  collectExistingReferences,
  nextSourceNumber,
  parseVkanoNewsHtml,
  fetchVkanoNews,
  collectDbSignals,
  buildAiMessages,
  askAiForProposals,
  buildAllowedEvidenceUrls,
  filterAiProposals,
  applyWikiUpdates,
  buildPrBody,
};
