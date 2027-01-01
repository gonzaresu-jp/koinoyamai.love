"use strict";

/**
 * iOS ショートカット向け 読み上げエンドポイント（GET /api/shortcut）
 *
 * - 認証不要・公開・読み取り専用。レスポンスは text/plain; charset=utf-8 の読み上げ向き短文。
 * - 予定の取得は get_schedule（routes/mcp.js）や /api/schedule.ics と同じ
 *   events スナップショット（services/events-snapshot.js）→ DB フォールバック経路。
 * - 最新配信の取得は get_recent_streams と同じアーカイブスナップショット
 *   （services/archive-snapshot.js）→ nassy 上流フォールバックの最新 1 件。
 * - ?q= があれば MCP search_archive と同じ検索サービス層（services/hybrid-search.js）で
 *   ハイブリッド検索し、結果を読み上げ文で返す（MCP ハンドラは直接呼ばない）。
 */

const { getCachedEventsSnapshot } = require("../services/events-snapshot");
const { getArchiveSnapshot, querySnapshotVideos } = require("../services/archive-snapshot");
const { getArchiveClient } = require("../services/archive-client");
const { createHybridSearch, getHybridSearch, truncateExcerpt } = require("../services/hybrid-search");
const { str, ValidationError } = require("../lib/validate");
const { sharedSearchLimiter, limitSearchWhen, MAX_SEARCH_QUERY_CHARS } = require("../lib/search-limit");

const CACHE_CONTROL = "public, max-age=300";
const CONTENT_TYPE = "text/plain; charset=utf-8";
const TITLE_MAX_CHARS = 60;
const CONTEXT_MAX_CHARS = 60;
const QUERY_ECHO_MAX_CHARS = 30;
const SEARCH_Q_MAX_CHARS = MAX_SEARCH_QUERY_CHARS;
const SEARCH_LIMIT = 5;

const UNAVAILABLE_TEXT = "今は配信情報を取得できませんでした。";
const SEARCH_FAIL_TEXT = "今は検索できませんでした。";
const NO_NEXT_EVENT_TEXT = "次の配信は未定です。";

/**
 * 絵文字・装飾記号を除去する（音声読み上げで発音できない文字を落とす）。
 * 変化指示子（FE0E/FE0F）・ZWJ・合流キープロファイル・タグ文字を先に外してから
 * Extended_Pictographic 1 文字ずつを除去する（ZWJ シーケンスの残骸も残さない）。
 */
function stripEmoji(text) {
  return String(text || "")
    .replace(/[\u{FE0E}\u{FE0F}\u{200D}\u{20E3}\u{E0020}-\u{E007F}]/gu, "")
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** 読み上げ用にクリーニングし、maxChars を超えるときは切り詰める */
function cleanForSpeech(text, maxChars = TITLE_MAX_CHARS) {
  const s = stripEmoji(text);
  if (!s) return "";
  return s.length <= maxChars ? s : s.slice(0, maxChars);
}

/**
 * JST naive 文字列（"YYYY-MM-DD HH:MM:SS" / "YYYY-MM-DD"）を {month, day, hour, minute} へ。
 * events / アーカイブスナップショットの日時は JST 固定の naive 文字列なので、
 * タイムゾーン変換を介さずそのまま桁を拾う（server.js が TZ=Asia/Tokyo 固定であるのと同じ前提）。
 */
function parseJstParts(raw) {
  if (typeof raw !== "string") return null;
  const m = raw.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2}))?/);
  if (!m) return null;
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return {
    month,
    day,
    hour: m[4] !== undefined ? Number(m[4]) : null,
    minute: m[5] !== undefined ? Number(m[5]) : null,
  };
}

function formatJstNow(now = new Date()) {
  const p2 = (n) => String(n).padStart(2, "0");
  return (
    `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())} ` +
    `${p2(now.getHours())}:${p2(now.getMinutes())}:${p2(now.getSeconds())}`
  );
}

/**
 * 予定 + 最新配信から読み上げ文を組み立てる。
 * - 予定あり: 「次の配信は{M}月{D}日{H}時{mm}分から『{タイトル}』です。」
 * - 予定なし: 「次の配信は未定です。」
 * - 最新配信が取れない（タイトルか日付が無効）ときだけ異常時の一文を返す。
 */
function buildScheduleSpeech(nextEvent, latestVideo) {
  const latestParts = latestVideo ? parseJstParts(latestVideo.stream_at_jst || latestVideo.stream_date_jst) : null;
  const latestTitle = latestVideo ? cleanForSpeech(latestVideo.title) : "";
  if (!latestVideo || !latestParts || !latestTitle) return UNAVAILABLE_TEXT;

  const latestSentence = `最新の配信は${latestParts.month}月${latestParts.day}日の『${latestTitle}』です。`;
  if (!nextEvent) return `${NO_NEXT_EVENT_TEXT}${latestSentence}`;

  const nextParts = parseJstParts(nextEvent.start_time);
  const nextTitle = cleanForSpeech(nextEvent.title) || "配信";
  if (!nextParts) return `${NO_NEXT_EVENT_TEXT}${latestSentence}`;
  if (nextParts.hour === null) {
    return `次の配信は${nextParts.month}月${nextParts.day}日から『${nextTitle}』です。${latestSentence}`;
  }
  const minute = String(nextParts.minute || 0).padStart(2, "0");
  return (
    `次の配信は${nextParts.month}月${nextParts.day}日${nextParts.hour}時${minute}分から『${nextTitle}』です。` +
    latestSentence
  );
}

/**
 * 検索結果から読み上げ文を組み立てる。
 * - ヒットあり: 「『{q}』では{総件数}件見つかりました。最初の1件は{M}月{D}日の『{タイトル}』です。」
 *   （抜粋が取れればヒット箇所の文脈を短く1文添える。部分応答時は途中件数である旨を伝える）
 * - 部分応答かつ 0 件: 「『{q}』はまだ検索中です。少し待ってからもう一度お試しください。」
 * - ヒットなし: 「『{q}』では見つかりませんでした。」
 * - 検索失敗・タイムアウト: 「今は検索できませんでした。」
 */
function buildSearchSpeech(rawQuery, result) {
  const echo = cleanForSpeech(rawQuery, QUERY_ECHO_MAX_CHARS);
  const label = echo ? `『${echo}』` : "検索";
  if (!result || result.ok !== true) return SEARCH_FAIL_TEXT;

  const isPartial = Boolean(result.partial);
  const hits = Array.isArray(result.hits) ? result.hits : [];
  const total = typeof result.total === "number" && Number.isFinite(result.total) && result.total > 0
    ? result.total
    : hits.length;
  if (!hits.length || total <= 0) {
    if (isPartial) {
      return `${label}はまだ検索中です。少し待ってからもう一度お試しください。`;
    }
    return `${label}では見つかりませんでした。`;
  }

  const first = hits[0] || {};
  const title = cleanForSpeech(first.title);
  const parts = parseJstParts(first.stream_date_jst);
  const datePart = parts ? `${parts.month}月${parts.day}日の` : "";
  const titlePart = title ? `『${title}』` : "配信";
  let text = isPartial
    ? `${label}では現在${total}件見つかっています。最初の1件は${datePart}${titlePart}です。`
    : `${label}では${total}件見つかりました。最初の1件は${datePart}${titlePart}です。`;

  const context = cleanForSpeech(truncateExcerpt(first.excerpt || "", CONTEXT_MAX_CHARS), CONTEXT_MAX_CHARS);
  if (context && context !== title) text += `${context}。`;
  if (isPartial) text += "まだ検索中のため、少し待つと件数が増えることがあります。";
  return text;
}

/**
 * 今後の予定を 1 件取得する（get_schedule・/api/schedule.ics と同じ取得経路）。
 * events スナップショットが未来をカバーしているときはそれを信じ、
 * 無いときは DB から 1 件だけ引く。
 */
function loadUpcomingEvent(db, getEventsSnapshot, now = new Date()) {
  const nowStr = formatJstNow(now);
  const snap = typeof getEventsSnapshot === "function" ? getEventsSnapshot() : null;
  if (snap && Array.isArray(snap.events) && snap.rangeTo && String(snap.rangeTo) > nowStr) {
    const upcoming = snap.events
      .filter((e) => e && e.status !== "cancelled" && e.start_time && String(e.start_time) >= nowStr)
      .sort((a, b) => String(a.start_time).localeCompare(String(b.start_time)));
    return Promise.resolve(upcoming[0] || null);
  }
  return new Promise((resolve) => {
    if (!db) return resolve(null);
    db.all(
      "SELECT id, title, start_time, platform, status FROM events WHERE start_time >= ? AND status != 'cancelled' ORDER BY start_time ASC LIMIT 1",
      [nowStr],
      (err, rows) => {
        if (err) {
          console.error("[shortcut] events query err:", err.message);
          return resolve(null);
        }
        resolve((rows && rows[0]) || null);
      }
    );
  });
}

/**
 * 最新の配信 1 件を取得する（get_recent_streams と同じ archive snapshot → nassy フォールバック経路）。
 */
async function loadLatestVideo({ getSnapshot = getArchiveSnapshot, client = getArchiveClient() } = {}) {
  const snap = typeof getSnapshot === "function" ? getSnapshot() : null;
  if (snap && Array.isArray(snap.videos)) {
    const res = querySnapshotVideos(snap, { sort: "stream_at_desc", limit: 1, offset: 0 });
    return (res.videos && res.videos[0]) || null;
  }
  try {
    const upstream = await client.fetchJson("/api/videos?sort=stream_at_desc&limit=1&offset=0");
    if (!upstream.ok || !upstream.body || !Array.isArray(upstream.body.videos) || !upstream.body.videos.length) {
      return null;
    }
    return upstream.body.videos[0];
  } catch (err) {
    console.warn("[shortcut] latest video fetch failed:", err && err.message ? err.message : err);
    return null;
  }
}

function sendSpeech(res, text) {
  res.set("Cache-Control", CACHE_CONTROL);
  res.set("Content-Type", CONTENT_TYPE);
  return res.send(text);
}

function register(app, db, opts = {}) {
  const hasCustomClient = Boolean(opts && opts.client);
  const client = hasCustomClient ? opts.client : getArchiveClient();
  const hybridSearch = (opts && opts.hybridSearch)
    || (hasCustomClient ? createHybridSearch({ archiveClient: client }) : getHybridSearch());
  const getEventsSnapshot = (opts && opts.getEventsSnapshot) || getCachedEventsSnapshot;
  const getArchiveSnapshotFn = (opts && opts.getArchiveSnapshot) || getArchiveSnapshot;

  // ?q= 付き（ハイブリッド検索）だけ公開検索共通のレート制限を掛ける。予定の読み上げは対象外（issue #283）
  const searchLimiter = (opts && opts.searchLimiter) || sharedSearchLimiter();
  const hasSearchQuery = (req) => typeof req.query.q === "string" ? req.query.q.trim() !== "" : req.query.q != null;
  app.get("/api/shortcut", limitSearchWhen(hasSearchQuery, searchLimiter), async (req, res) => {
    // ?q=（任意）: 音声入力で聞き取った語でのアーカイブ検索。空・未指定なら予定の読み上げに戻る。
    let q = "";
    if (req.query.q != null) {
      try {
        q = str(req.query.q, { field: "q", max: SEARCH_Q_MAX_CHARS, trim: true });
      } catch (err) {
        if (err instanceof ValidationError) {
          const msg = /too long/i.test(err.message) ? "検索キーワードが長すぎます。" : "検索キーワードが不正です。";
          return res.status(400).set("Content-Type", CONTENT_TYPE).send(msg);
        }
        throw err;
      }
    }

    if (q) {
      let result = null;
      try {
        result = await hybridSearch.search({
          q,
          kind: "all",
          category: "",
          limit: SEARCH_LIMIT,
          offset: 0,
          mode: "hybrid",
        });
      } catch (err) {
        console.error("[shortcut] hybrid search error:", err && err.message ? err.message : err);
      }
      return sendSpeech(res, buildSearchSpeech(q, result));
    }

    let nextEvent = null;
    let latestVideo = null;
    try {
      [nextEvent, latestVideo] = await Promise.all([
        loadUpcomingEvent(db, getEventsSnapshot),
        loadLatestVideo({ getSnapshot: getArchiveSnapshotFn, client }),
      ]);
    } catch (err) {
      console.error("[shortcut] schedule fetch error:", err && err.message ? err.message : err);
    }
    return sendSpeech(res, buildScheduleSpeech(nextEvent, latestVideo));
  });
}

module.exports = {
  register,
  stripEmoji,
  cleanForSpeech,
  parseJstParts,
  buildScheduleSpeech,
  buildSearchSpeech,
  loadUpcomingEvent,
  loadLatestVideo,
  UNAVAILABLE_TEXT,
  SEARCH_FAIL_TEXT,
  NO_NEXT_EVENT_TEXT,
};
