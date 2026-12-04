"use strict";

/**
 * 汎用プロトコルによる推し活データ購読（Phase 3）
 *
 * - GET /api/schedule.ics : RFC 5545 準拠 iCalendar（配信・動画投稿予定）
 * - GET /api/feed.xml     : RSS 2.0 フィード（通知履歴・?platform= で絞り込み可）
 */

const crypto = require("crypto");
const { getCachedEventsSnapshot } = require("../services/events-snapshot");

const BASE_URL = "https://koinoyamai.love";
const MAX_FEED_LIMIT = 100;
const DEFAULT_FEED_LIMIT = 30;
const MAX_ICS_EVENTS = 500;
const ICS_LOOKBACK_DAYS = 30;

const PLATFORM_ALIASES = {
  x: ["twitter", "twittermain", "twittersub", "x"],
  twitter: ["twitter", "twittermain", "twittersub", "x"],
  twittermain: ["twittermain"],
  twittersub: ["twittersub"],
  youtube: ["youtube", "youtubecommunity", "youtube_community", "youtube community"],
  twitcasting: ["twitcasting"],
  fanbox: ["fanbox", "pixiv_fanbox"],
  twitch: ["twitch"],
  bilibili: ["bilibili", "bilibili_live", "bilibili_dynamic"],
};

/** http(s) のみ許可（XSS/javascript: 防止） */
function safeHttpUrl(u) {
  if (!u || typeof u !== "string") return null;
  try {
    const parsed = new URL(u.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

/** RFC 5545 TEXT 値のエスケープ */
function escapeIcsText(text) {
  if (text == null) return "";
  return String(text)
    .replace(/\r\n|\r|\n/g, "\n")
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\n/g, "\\n");
}

/** RFC 5545 準拠の 75 オクテット行折り返し（UTF-8 マルチバイト境界を壊さない） */
function foldIcsLine(line) {
  const s = String(line || "");
  if (Buffer.byteLength(s, "utf8") <= 75) return s;
  const out = [];
  let current = "";
  let limit = 75;
  for (const ch of s) {
    const next = current + ch;
    if (Buffer.byteLength(next, "utf8") > limit) {
      if (current) out.push(current);
      current = ch;
      limit = 74; // 継続行は先頭スペース 1 バイト分を引く
    } else {
      current = next;
    }
  }
  if (current) out.push(current);
  return out.join("\r\n ");
}

function formatUtcIcs(ms) {
  const d = new Date(ms);
  const p2 = (n) => String(n).padStart(2, "0");
  return (
    `${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}` +
    `T${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}${p2(d.getUTCSeconds())}Z`
  );
}

function parseDateTimeWithTz(raw, defaultTz) {
  if (!raw || typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return { allDay: true, ymd: s.replace(/-/g, ""), ms: Date.parse(`${s}T00:00:00${defaultTz}`) };
  }
  const normalized = s.replace(" ", "T");
  let iso = normalized;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(normalized)) {
    iso = `${normalized}:00${defaultTz}`;
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(normalized)) {
    iso = `${normalized}${defaultTz}`;
  }
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  return { allDay: false, ms };
}

function parseEventDateTime(raw) {
  return parseDateTimeWithTz(raw, "+09:00");
}

function parseUtcDateTime(raw) {
  return parseDateTimeWithTz(raw, "Z");
}

function formatIcsDateAddOneDay(ymd) {
  const y = Number(ymd.slice(0, 4));
  const m = Number(ymd.slice(4, 6)) - 1;
  const d = Number(ymd.slice(6, 8));
  const dt = new Date(Date.UTC(y, m, d + 1));
  const p2 = (n) => String(n).padStart(2, "0");
  return `${dt.getUTCFullYear()}${p2(dt.getUTCMonth() + 1)}${p2(dt.getUTCDate())}`;
}

/** RFC 5545 準拠の iCalendar 文字列を生成する */
function buildScheduleIcs(events, fallbackNowMs = Date.now()) {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//koinoyamai.love//Schedule//JA",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "X-WR-CALNAME:まいちゃん配信予定",
    "X-WR-TIMEZONE:Asia/Tokyo",
    "REFRESH-INTERVAL;VALUE=DURATION:PT15M",
    "X-PUBLISHED-TTL:PT15M",
  ];

  const list = Array.isArray(events) ? events : [];
  for (const ev of list) {
    if (!ev || typeof ev !== "object" || ev.status === "cancelled") continue;
    const start = parseEventDateTime(ev.start_time);
    if (!start) continue;

    const uidId = ev.id != null ? String(ev.id) : crypto.createHash("sha1").update(String(ev.title || "") + String(ev.start_time || "")).digest("hex").slice(0, 12);
    const stampParsed = parseUtcDateTime(ev.updated_at) || parseUtcDateTime(ev.created_at);
    const dtstamp = formatUtcIcs(stampParsed ? stampParsed.ms : (Number.isFinite(start.ms) ? start.ms : fallbackNowMs));

    const endParsed = parseEventDateTime(ev.end_time);
    const url = safeHttpUrl(ev.url);
    const summaryPrefix = ev.platform ? `[${ev.platform}] ` : "";
    const summary = `${summaryPrefix}${ev.title || "配信予定"}`;
    const descParts = [];
    if (ev.description) descParts.push(String(ev.description).trim());
    if (ev.platform) descParts.push(`プラットフォーム: ${ev.platform}`);
    if (url) descParts.push(`URL: ${url}`);

    lines.push("BEGIN:VEVENT");
    lines.push(`UID:event-${uidId}@koinoyamai.love`);
    lines.push(`DTSTAMP:${dtstamp}`);
    if (start.allDay) {
      lines.push(`DTSTART;VALUE=DATE:${start.ymd}`);
      const endYmd = endParsed && endParsed.allDay && endParsed.ymd > start.ymd
        ? endParsed.ymd
        : formatIcsDateAddOneDay(start.ymd);
      lines.push(`DTEND;VALUE=DATE:${endYmd}`);
    } else {
      lines.push(`DTSTART:${formatUtcIcs(start.ms)}`);
      const endMs = endParsed && !endParsed.allDay && endParsed.ms > start.ms
        ? endParsed.ms
        : start.ms + 3600 * 1000;
      lines.push(`DTEND:${formatUtcIcs(endMs)}`);
    }
    lines.push(`SUMMARY:${escapeIcsText(summary)}`);
    if (descParts.length) lines.push(`DESCRIPTION:${escapeIcsText(descParts.join("\n"))}`);
    if (url) lines.push(`URL:${url}`);
    lines.push(`STATUS:${ev.confirmed === 0 ? "TENTATIVE" : "CONFIRMED"}`);
    lines.push("END:VEVENT");
  }

  lines.push("END:VCALENDAR");
  return lines.map(foldIcsLine).join("\r\n") + "\r\n";
}

function escapeXml(unsafe) {
  if (unsafe == null) return "";
  // XML 1.0 で禁止される制御文字（TAB/LF/CR を除く）を除去してからエスケープ
  return String(unsafe)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** ?platform=youtube,twitcasting 等を正規化し、SQL/フィルタ用の小文字名配列を返す */
function normalizePlatformFilter(raw) {
  if (!raw || typeof raw !== "string") return [];
  const tokens = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 10);
  if (!tokens.length) return [];
  const out = new Set();
  for (const tok of tokens) {
    const mapped = PLATFORM_ALIASES[tok];
    if (mapped) {
      for (const m of mapped) out.add(m);
    } else {
      out.add(tok);
    }
  }
  return [...out];
}

/** 通知履歴行から RSS 2.0 XML を生成する */
function buildNotificationFeedXml(rows, { baseUrl = BASE_URL, selfUrl = `${BASE_URL}/api/feed.xml`, platformLabel = "" } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  let maxTs = 0;
  for (const r of list) {
    const ts = Number(r && r.timestamp) || 0;
    if (ts > maxTs) maxTs = ts;
  }
  const lastBuildDate = maxTs > 0 ? new Date(maxTs * 1000).toUTCString() : new Date(0).toUTCString();
  const titleSuffix = platformLabel ? ` (${platformLabel})` : "";

  const itemsXml = list.map((r) => {
    const id = r && r.id != null ? String(r.id) : "";
    const plat = (r && r.platform) || "通知";
    const title = (r && r.title) ? String(r.title) : plat;
    const body = (r && r.body) ? String(r.body) : "";
    const url = safeHttpUrl(r && r.url) || `${baseUrl}/`;
    const ts = Number(r && r.timestamp) || 0;
    const pubDate = new Date((ts > 0 ? ts : 0) * 1000).toUTCString();
    const guid = id ? `notify-${id}@koinoyamai.love` : `notify-${crypto.createHash("sha1").update(title + pubDate).digest("hex").slice(0, 12)}@koinoyamai.love`;

    let item = `    <item>\n`;
    item += `      <title>${escapeXml(`[${plat}] ${title}`)}</title>\n`;
    item += `      <link>${escapeXml(url)}</link>\n`;
    item += `      <description>${escapeXml(body || title)}</description>\n`;
    item += `      <pubDate>${escapeXml(pubDate)}</pubDate>\n`;
    item += `      <guid isPermaLink="false">${escapeXml(guid)}</guid>\n`;
    if (plat) item += `      <category>${escapeXml(plat)}</category>\n`;
    item += `    </item>`;
    return item;
  }).join("\n");

  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">\n` +
    `  <channel>\n` +
    `    <title>${escapeXml(`まいちゃん通知 配信・投稿フィード${titleSuffix}`)}</title>\n` +
    `    <link>${escapeXml(baseUrl)}/</link>\n` +
    `    <description>恋乃夜まい（まいちゃん）の配信開始・ツイート・投稿のリアルタイム通知履歴フィード</description>\n` +
    `    <language>ja</language>\n` +
    `    <lastBuildDate>${escapeXml(lastBuildDate)}</lastBuildDate>\n` +
    `    <atom:link href="${escapeXml(selfUrl)}" rel="self" type="application/rss+xml" />\n` +
    (itemsXml ? `${itemsXml}\n` : "") +
    `  </channel>\n` +
    `</rss>\n`
  );
}

function computeWeakEtag(body) {
  const hash = crypto.createHash("sha256").update(body, "utf8").digest("hex").slice(0, 16);
  return `W/"${hash}"`;
}

function isEtagMatch(ifNoneMatchHeader, etag) {
  if (!ifNoneMatchHeader || typeof ifNoneMatchHeader !== "string") return false;
  const trimmed = ifNoneMatchHeader.trim();
  if (trimmed === "*") return true;
  return trimmed.split(",").map((s) => s.trim()).includes(etag);
}

function formatJstCutoff(daysAgo) {
  const d = new Date(Date.now() - daysAgo * 86400 * 1000 + 9 * 3600 * 1000);
  const p2 = (n) => String(n).padStart(2, "0");
  return (
    `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())} ` +
    `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`
  );
}

function loadScheduleEvents(db) {
  const cutoff = formatJstCutoff(ICS_LOOKBACK_DAYS);
  const snap = getCachedEventsSnapshot();
  if (snap && Array.isArray(snap.events)) {
    const filtered = snap.events
      .filter((e) => e && e.status !== "cancelled" && e.start_time && String(e.start_time) >= cutoff)
      .sort((a, b) => String(a.start_time).localeCompare(String(b.start_time)))
      .slice(0, MAX_ICS_EVENTS);
    return Promise.resolve(filtered);
  }
  return new Promise((resolve, reject) => {
    if (!db) return resolve([]);
    db.all(
      "SELECT * FROM events WHERE start_time >= ? AND status != 'cancelled' ORDER BY start_time ASC LIMIT ?",
      [cutoff, MAX_ICS_EVENTS],
      (err, rows) => (err ? reject(err) : resolve(rows || []))
    );
  });
}

function register(app, db) {
  app.get("/api/schedule.ics", async (req, res) => {
    try {
      const events = await loadScheduleEvents(db);
      const body = buildScheduleIcs(events, 0);
      const etag = computeWeakEtag(body);
      res.set("Content-Type", "text/calendar; charset=utf-8");
      res.set("Content-Disposition", 'inline; filename="koinoyamai-schedule.ics"');
      res.set("Cache-Control", "public, max-age=300");
      res.set("ETag", etag);
      res.set("Access-Control-Allow-Origin", "*");
      if (isEtagMatch(req.headers["if-none-match"], etag)) {
        return res.status(304).end();
      }
      return res.send(body);
    } catch (err) {
      return res.status(500).type("text/plain; charset=utf-8").send("Failed to generate calendar feed");
    }
  });

  app.get("/api/feed.xml", (req, res) => {
    if (!db) {
      return res.status(503).type("text/plain; charset=utf-8").send("Database unavailable");
    }
    const rawLimit = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(MAX_FEED_LIMIT, Math.max(1, rawLimit)) : DEFAULT_FEED_LIMIT;
    const rawPlatform = typeof req.query.platform === "string" ? req.query.platform.trim() : "";
    const platforms = normalizePlatformFilter(rawPlatform);

    let sql = "SELECT id, title, body, url, platform, strftime('%s', created_at) AS timestamp FROM notifications";
    const params = [];
    if (platforms.length) {
      sql += ` WHERE LOWER(TRIM(COALESCE(platform, ''))) IN (${platforms.map(() => "?").join(",")})`;
      params.push(...platforms);
    }
    sql += " ORDER BY id DESC LIMIT ?";
    params.push(limit);

    db.all(sql, params, (err, rows) => {
      if (err) {
        return res.status(500).type("text/plain; charset=utf-8").send("Failed to generate RSS feed");
      }
      const selfQuery = rawPlatform ? `?platform=${encodeURIComponent(rawPlatform)}` : "";
      const selfUrl = `${BASE_URL}/api/feed.xml${selfQuery}`;
      const xml = buildNotificationFeedXml(rows || [], {
        baseUrl: BASE_URL,
        selfUrl,
        platformLabel: rawPlatform,
      });
      const etag = computeWeakEtag(xml);
      res.set("Content-Type", "application/rss+xml; charset=utf-8");
      res.set("Cache-Control", "public, max-age=300");
      res.set("ETag", etag);
      res.set("Access-Control-Allow-Origin", "*");
      if (isEtagMatch(req.headers["if-none-match"], etag)) {
        return res.status(304).end();
      }
      return res.send(xml);
    });
  });
}

module.exports = {
  register,
  escapeIcsText,
  foldIcsLine,
  safeHttpUrl,
  buildScheduleIcs,
  normalizePlatformFilter,
  buildNotificationFeedXml,
  computeWeakEtag,
  isEtagMatch,
};
