"use strict";
// 回帰テスト [32] Phase 3 iCalendar (.ics) & 汎用 RSS (/api/feed.xml)
const fs = require("fs");
const path = require("path");

module.exports = {
  id: 32,
  async run(ctx) {
    const { ok, request, projectDir, hmacOf, TOKEN } = ctx;
    console.log("\n[32] iCalendar (.ics) & RSS (/api/feed.xml)");

    const feeds = require(path.join(projectDir, "routes", "feeds.js"));

    // 1. 純粋ヘルパー: RFC 5545 エスケープ・UTF-8 75オクテット折り返し・buildScheduleIcs
    const esc = feeds.escapeIcsText("テスト; カンマ, バックスラッシュ\\ と\n改行");
    ok("escapeIcsText が RFC 5545 特殊文字と改行をエスケープする", esc === "テスト\\; カンマ\\, バックスラッシュ\\\\ と\\n改行", esc);

    const longJp = "SUMMARY:" + "あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめも";
    const folded = feeds.foldIcsLine(longJp);
    const foldedParts = folded.split("\r\n");
    const allWithin75 = foldedParts.every((line) => Buffer.byteLength(line, "utf8") <= 75);
    const unfolded = foldedParts[0] + foldedParts.slice(1).map((l) => l.slice(1)).join("");
    ok(
      "foldIcsLine が日本語文字列を 75 オクテット以内で壊さず折り返す",
      foldedParts.length >= 2 && allWithin75 && unfolded === longJp,
      `parts=${foldedParts.length}, max=${Math.max(...foldedParts.map((x) => Buffer.byteLength(x, "utf8")))}`
    );

    const icsSample = feeds.buildScheduleIcs([
      {
        id: 101,
        title: "雑談,配信;テスト",
        start_time: "2026-12-10 21:00:00",
        end_time: null,
        url: "https://www.youtube.com/watch?v=Qs2UPojkiSw",
        platform: "youtube",
        description: "1行目\n2行目",
        status: "scheduled",
        confirmed: 1,
        updated_at: "2026-12-04 00:00:00",
      },
      {
        id: 102,
        title: "終日予定",
        start_time: "2026-12-11",
        url: "javascript:alert(1)",
        platform: "other",
        status: "scheduled",
        confirmed: 0,
      },
      {
        id: 103,
        title: "キャンセル済み",
        start_time: "2026-12-12 20:00:00",
        status: "cancelled",
      },
    ]);
    ok(
      "buildScheduleIcs が CRLF・UID・VALUE=DATE・STATUS を出力し javascript: URL と cancelled を除外する",
      icsSample.includes("BEGIN:VCALENDAR\r\n")
        && icsSample.includes("UID:event-101@koinoyamai.love\r\n")
        && icsSample.includes("DTSTAMP:20261204T000000Z\r\n")
        && icsSample.includes("DTSTART:20261210T120000Z\r\n")
        && icsSample.includes("DTEND:20261210T130000Z\r\n")
        && icsSample.includes("DTSTART;VALUE=DATE:20261211\r\n")
        && icsSample.includes("DTEND;VALUE=DATE:20261212\r\n")
        && icsSample.includes("STATUS:TENTATIVE\r\n")
        && !icsSample.includes("javascript:")
        && !icsSample.includes("event-103")
    );

    // 2. GET /api/schedule.ics のヘッダ・ETag・304
    const ics1 = await request("GET", "/api/schedule.ics");
    const etagIcs = ics1.headers["etag"];
    ok(
      "GET /api/schedule.ics が 200・text/calendar・VCALENDAR・ETag を返す",
      ics1.status === 200
        && String(ics1.headers["content-type"] || "").includes("text/calendar")
        && ics1.headers["access-control-allow-origin"] === "*"
        && String(ics1.headers["cache-control"] || "").includes("max-age=300")
        && typeof etagIcs === "string" && etagIcs.startsWith('W/"')
        && ics1.raw.includes("BEGIN:VCALENDAR")
        && ics1.raw.includes("END:VCALENDAR"),
      `status=${ics1.status}, etag=${etagIcs}`
    );
    const ics304 = await request("GET", "/api/schedule.ics", { headers: { "If-None-Match": etagIcs } });
    ok("GET /api/schedule.ics が If-None-Match 一致で 304 を返す", ics304.status === 304, `got ${ics304.status}`);

    // 3. 通知投入後の GET /api/feed.xml・platform フィルタ・limit・ETag 304
    const tag = `RT32-${Date.now()}`;
    const postNotify = async (settingKey, title) => {
      const body = JSON.stringify({ type: "live", settingKey, data: { title, body: `${title} 本文`, url: "https://example.com/live" } });
      const sig = hmacOf(body);
      return request("POST", "/api/notify", {
        body,
        headers: { "x-notify-token": TOKEN, "x-notify-hmac": sig.hmac, "x-notify-timestamp": sig.ts },
      });
    };
    const rYt = await postNotify("youtube", `${tag}-YT`);
    const rTc = await postNotify("twitcasting", `${tag}-TC`);
    ok("テスト通知 2 件（youtube / twitcasting）を受理", rYt.status === 200 && rTc.status === 200);

    const feedAll = await request("GET", "/api/feed.xml");
    const etagFeed = feedAll.headers["etag"];
    ok(
      "GET /api/feed.xml が 200・application/rss+xml・RSS 2.0・ETag を返し投入通知を含む",
      feedAll.status === 200
        && String(feedAll.headers["content-type"] || "").includes("application/rss+xml")
        && feedAll.headers["access-control-allow-origin"] === "*"
        && typeof etagFeed === "string" && etagFeed.startsWith('W/"')
        && feedAll.raw.includes('<rss version="2.0"')
        && feedAll.raw.includes(`${tag}-YT`)
        && feedAll.raw.includes(`${tag}-TC`),
      `status=${feedAll.status}`
    );
    const feed304 = await request("GET", "/api/feed.xml", { headers: { "If-None-Match": etagFeed } });
    ok("GET /api/feed.xml が If-None-Match 一致で 304 を返す", feed304.status === 304, `got ${feed304.status}`);

    const feedTc = await request("GET", "/api/feed.xml?platform=twitcasting&limit=5");
    ok(
      "GET /api/feed.xml?platform=twitcasting が対象プラットフォームのみ返す",
      feedTc.status === 200
        && feedTc.raw.includes(`${tag}-TC`)
        && !feedTc.raw.includes(`${tag}-YT`)
    );

    const xmlClean = feeds.buildNotificationFeedXml([{ id: 1, title: "a\x00b&c<d>", body: "x\x07y", platform: "youtube", timestamp: 1700000000 }]);
    ok("buildNotificationFeedXml が XML 制御文字を除去し特殊文字をエスケープする", xmlClean.includes("ab&amp;c&lt;d&gt;") && !xmlClean.includes("\x00") && !xmlClean.includes("\x07"));

    // 4. OpenAPI / llms.txt / guide.html / alternate link の整合
    const oa = await request("GET", "/api/openapi.json");
    const oaPaths = oa.json && oa.json.paths ? Object.keys(oa.json.paths) : [];
    const llms = fs.readFileSync(path.join(projectDir, "webui", "llms.txt"), "utf8");
    const guideHtml = fs.readFileSync(path.join(projectDir, "webui", "guide.html"), "utf8");
    const infoHtml = fs.readFileSync(path.join(projectDir, "webui", "info.html"), "utf8");
    ok(
      "OpenAPI・llms.txt・guide.html・HTML alternate link が Phase 3 エンドポイントと整合している",
      oaPaths.includes("/api/schedule.ics")
        && oaPaths.includes("/api/feed.xml")
        && llms.includes("https://koinoyamai.love/api/schedule.ics")
        && llms.includes("https://koinoyamai.love/api/feed.xml")
        && guideHtml.includes("webcal://koinoyamai.love/api/schedule.ics")
        && infoHtml.includes('<link rel="alternate" type="application/rss+xml" href="/api/feed.xml"')
    );
  },
};
