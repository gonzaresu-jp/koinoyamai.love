"use strict";
// 回帰テスト [38] メイン Twitter（@koinoya_mai 限定）MCP ツール & サブ画像直叩き防止
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

module.exports = {
  id: 38,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[38] メイン Twitter（@koinoya_mai 限定）MCP ツール ＆ サブ隔離");

    const express = require(path.join(projectDir, "node_modules", "express"));
    const { DatabaseSync } = require("node:sqlite");
    const mcp = require(path.join(projectDir, "routes", "mcp.js"));
    const twitterMedia = require(path.join(projectDir, "routes", "twitter-media.js"));

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rt38-"));
    const mainImgPath = path.join(tmpDir, "main.jpg");
    const subImgPath = path.join(tmpDir, "sub.jpg");
    fs.writeFileSync(mainImgPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    fs.writeFileSync(subImgPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

    const rawDb = new DatabaseSync(":memory:");
    rawDb.exec(`
      CREATE TABLE notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT, body TEXT, url TEXT, icon TEXT,
        platform TEXT, status TEXT DEFAULT 'success',
        tweet_id TEXT, image TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP, data TEXT
      );
      CREATE TABLE twitter_media (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tweet_id TEXT NOT NULL,
        username TEXT NOT NULL,
        media_type TEXT NOT NULL,
        original_url TEXT,
        local_path TEXT NOT NULL,
        file_size INTEGER,
        tweet_text TEXT,
        tweet_date DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        media_hash TEXT
      );
      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL, start_time DATETIME, end_time DATETIME,
        url TEXT, thumbnail_url TEXT, platform TEXT, event_type TEXT,
        description TEXT, status TEXT DEFAULT 'scheduled'
      );
      CREATE TABLE video_minutes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        video_id TEXT, start_ms INTEGER, end_ms INTEGER, topic TEXT, summary TEXT
      );
    `);

    rawDb.prepare(`
      INSERT INTO notifications (title, body, url, platform, tweet_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      "新着ツイート (@koinoya_mai)",
      "今夜22時から100%歌枠やるよ！秘密じゃない告知",
      "https://x.com/koinoya_mai/status/1800000000000000001",
      "twitterMain",
      "1800000000000000001",
      "2026-12-06 13:00:00"
    );
    rawDb.prepare(`
      INSERT INTO notifications (title, body, url, platform, tweet_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      "新着ツイート (@koinoya_mai)",
      "おやすみ写真です",
      "https://x.com/koinoya_mai/status/1800000000000000002",
      "twitterMain",
      "1800000000000000002",
      "2026-12-06 14:00:00"
    );
    rawDb.prepare(`
      INSERT INTO notifications (title, body, url, platform, tweet_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      "新着ツイート (@koinoyamai17)",
      "サブ限定テスト秘密キーワード歌枠",
      "https://x.com/koinoyamai17/status/1800000000000000099",
      "twitterSub",
      "1800000000000000099",
      "2026-12-06 15:00:00"
    );
    // platform='twitter' でも別アカウント URL なら除外されることを確認
    rawDb.prepare(`
      INSERT INTO notifications (title, body, url, platform, tweet_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      "新着ツイート (@koinoyamai17)",
      "レガシーサブ混入ケース",
      "https://x.com/koinoyamai17/status/1800000000000000088",
      "twitter",
      "1800000000000000088",
      "2026-12-06 15:30:00"
    );

    rawDb.prepare(`
      INSERT INTO twitter_media (tweet_id, username, media_type, local_path, file_size, tweet_text)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run("1800000000000000002", "koinoya_mai", "image", mainImgPath, 4, "おやすみ写真です");
    rawDb.prepare(`
      INSERT INTO twitter_media (tweet_id, username, media_type, local_path, file_size, tweet_text)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run("1800000000000000099", "koinoyamai17", "image", subImgPath, 4, "限定画像");

    // callback style adapter matching ctx.db
    const dbCompat = {
      all(sql, params, cb) {
        if (typeof params === "function") { cb = params; params = []; }
        try { cb(null, rawDb.prepare(sql).all(...(params || []))); } catch (e) { cb(e); }
      },
      get(sql, params, cb) {
        if (typeof params === "function") { cb = params; params = []; }
        try { cb(null, rawDb.prepare(sql).get(...(params || []))); } catch (e) { cb(e); }
      },
    };

    const app = express();
    app.use(express.json());
    twitterMedia.register(app, dbCompat);
    mcp.register(app, dbCompat, { searchRateBuckets: new Map(), skipSnapshots: true });
    const srv = http.createServer(app);
    const port = await new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));

    const callMcp = (method, params) =>
      fetch(`http://127.0.0.1:${port}/api/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }).then((r) => r.json());

    try {
      // 0. メディア一覧の本文検索・年月の絞り込み（#344）。月は日本時間で数え、% や _ は文字として扱う
      {
        const insert = rawDb.prepare(`
          INSERT INTO twitter_media (tweet_id, username, media_type, local_path, file_size, tweet_text, tweet_date, created_at)
          VALUES (?, 'koinoya_mai', 'image', ?, 4, ?, ?, '2026-10-01 00:00:00')
        `);
        insert.run("1700000000000000001", mainImgPath, "100%かわいい", "2026-08-31T15:30:00.000Z"); // JST では 9/1
        insert.run("1700000000000000002", mainImgPath, "1000回かわいい", "2026-08-31T14:30:00.000Z"); // JST では 8/31
        const list = async (qs) => {
          const r = await fetch(`http://127.0.0.1:${port}/api/twitter-media?${qs}`);
          return (await r.json()).media.map((m) => m.tweet_text);
        };
        const literal = await list(`q=${encodeURIComponent("100%")}`);
        const september = await list("month=2026-09");
        const both = await list(`month=2026-08&q=${encodeURIComponent("かわいい")}`);
        const injected = await list(`q=${encodeURIComponent("' OR 1=1 --")}`);
        const ignored = await list("month=2026-13");
        const months = await (await fetch(`http://127.0.0.1:${port}/api/twitter-media/months`)).json();
        ok(
          "GET /api/twitter-media が本文と年月（日本時間）で絞り込める",
          literal.join() === "100%かわいい" && september.join() === "100%かわいい" && both.join() === "1000回かわいい"
            && injected.length === 0 && ignored.length === 3,
          JSON.stringify({ literal, september, both, injected, ignored })
        );
        ok(
          "GET /api/twitter-media/months がメインの年月だけを新しい順に返す",
          months.months.length === 3 && months.months[1].month === "2026-09" && months.months[2].month === "2026-08"
            && months.months.every((m) => m.count === 1),
          JSON.stringify(months)
        );
        rawDb.prepare("DELETE FROM twitter_media WHERE tweet_id LIKE '17%'").run();
      }

      // 1. /api/twitter-media/file/:id がサブ画像(id=2)を 404 で拒否し、メイン画像(id=1)を 200 で返すこと
      const mainRes = await fetch(`http://127.0.0.1:${port}/api/twitter-media/file/1`);
      const subRes = await fetch(`http://127.0.0.1:${port}/api/twitter-media/file/2`);
      ok(
        "GET /api/twitter-media/file/:id がメイン(koinoya_mai)は200、サブ(koinoyamai17)は404を返す",
        mainRes.status === 200 && subRes.status === 404,
        `main=${mainRes.status}, sub=${subRes.status}`
      );

      // 1b. 保存先に無い画像は X の元画像へ転送し、動画・許可外ホストは 404（#344）
      {
        const insert = rawDb.prepare(`
          INSERT INTO twitter_media (tweet_id, username, media_type, original_url, local_path, file_size, tweet_text)
          VALUES (?, 'koinoya_mai', ?, ?, ?, 4, '欠損')
        `);
        const gone = "/nonexistent-media-dir/x.jpg";
        const original = "https://pbs.twimg.com/media/AbC?format=jpg&name=orig";
        const idOf = (...args) => Number(insert.run(...args).lastInsertRowid);
        const imageId = idOf("1600000000000000001", "image", original, gone);
        const videoId = idOf("1600000000000000002", "video", "https://x.com/koinoya_mai/status/1600000000000000002#a.mp4", gone);
        const evilId = idOf("1600000000000000003", "image", "https://evil-twimg.com/a.jpg", gone);
        const get = (id) => fetch(`http://127.0.0.1:${port}/api/twitter-media/file/${id}`, { redirect: "manual" });
        const brokenId = idOf("1600000000000000004", "image", "https://pbs.twimg.com/media/A\r\nX: 1?format=jpg", gone);
        const broken = await get(brokenId);
        ok("GET /api/twitter-media/file/:id は元画像 URL に改行が混じっていても、正規化した URL へ転送する",
          broken.status === 302 && new URL(broken.headers.get("location")).hostname === "pbs.twimg.com" && !broken.headers.get("x"),
          `${broken.status} ${broken.headers.get("location")}`);
        const [image, video, evil] = await Promise.all([get(imageId), get(videoId), get(evilId)]);
        ok(
          "GET /api/twitter-media/file/:id は保存先に無い画像を X の元画像へ転送し、動画と許可外ホストは 404 にする",
          image.status === 302 && image.headers.get("location") === original && image.headers.get("cache-control") === "no-store"
            && video.status === 404 && evil.status === 404 && !evil.headers.get("location"),
          JSON.stringify({ image: image.status, location: image.headers.get("location"), video: video.status, evil: evil.status })
        );
        const { media } = await (await fetch(`http://127.0.0.1:${port}/api/twitter-media?q=${encodeURIComponent("欠損")}`)).json();
        const availableOf = (id) => media.find((m) => m.id === id)?.available;
        const { media: all } = await (await fetch(`http://127.0.0.1:${port}/api/twitter-media`)).json();
        ok(
          "GET /api/twitter-media は表示できるメディアかどうかを available で返し、保存先のパスは返さない",
          availableOf(imageId) === true && availableOf(videoId) === false && availableOf(evilId) === false
            && all.find((m) => m.id === 1)?.available === true && !JSON.stringify(all).includes("nonexistent-media-dir"),
          JSON.stringify(media)
        );
        rawDb.prepare("DELETE FROM twitter_media WHERE tweet_id LIKE '16%'").run();

        const { isMediaDirUnmounted } = require(path.join(projectDir, "src", "scrapers", "twitter-media-saver.js"));
        const statOf = (devs) => (p) => { if (!(p in devs)) throw new Error("ENOENT"); return { dev: devs[p] }; };
        ok(
          "twitter-media-saver: 保存先の専用ディスクが未マウントなら検出する",
          isMediaDirUnmounted("/mnt/ssd/media", statOf({ "/": 1, "/mnt": 1, "/mnt/ssd": 1 })) === true
            && isMediaDirUnmounted("/mnt/ssd/media", statOf({ "/": 1, "/mnt": 1, "/mnt/ssd": 2 })) === false
            && isMediaDirUnmounted("/srv/media", statOf({ "/": 1, "/srv": 1 })) === false
        );
      }

      // 2. tools/list に get_tweets が含まれ outputSchema と _meta.ui を持つこと
      const listJson = await callMcp("tools/list", {});
      const getTweetsTool = (listJson?.result?.tools || []).find((t) => t.name === "get_tweets");
      ok(
        "tools/list に get_tweets が含まれ outputSchema と _meta.ui.resourceUri を持つ",
        Boolean(getTweetsTool && getTweetsTool.outputSchema && getTweetsTool._meta?.ui?.resourceUri === "ui://koinoyamai/viewer.html"),
        JSON.stringify(getTweetsTool)
      );

      // 3. get_tweets 全件取得でサブ(twitterSub・別アカウントURL)が一切含まれず UTC->JST(+09:00) 変換されること
      const allTweets = await callMcp("tools/call", { name: "get_tweets", arguments: { limit: 10 } });
      const scAll = allTweets?.result?.structuredContent;
      const noSubLeaks = Array.isArray(scAll?.tweets)
        && scAll.tweets.every((t) => t.url && t.url.includes("/koinoya_mai/status/") && !t.text.includes("サブ限定") && !t.text.includes("レガシーサブ"));
      const jstOk = scAll?.tweets?.[0]?.posted_at_jst === "2026-12-06T23:00:00+09:00";
      ok(
        "get_tweets が @koinoya_mai のみ2件返し twitterSub を除外＋UTC→JST(+09:00) 変換する",
        !allTweets?.result?.isError && scAll?.account === "@koinoya_mai" && scAll?.total === 2 && scAll?.returned === 2 && noSubLeaks && jstOk,
        JSON.stringify(scAll)
      );

      // 4. media_only=true と q 検索（% エスケープ含む）が動作すること
      const mediaTweets = await callMcp("tools/call", { name: "get_tweets", arguments: { media_only: true } });
      const scMedia = mediaTweets?.result?.structuredContent;
      const qTweets = await callMcp("tools/call", { name: "get_tweets", arguments: { q: "100%歌枠" } });
      const scQ = qTweets?.result?.structuredContent;
      const subSearch = await callMcp("tools/call", { name: "get_tweets", arguments: { q: "サブ限定" } });
      const scSub = subSearch?.result?.structuredContent;
      ok(
        "get_tweets の media_only=true・%エスケープ付き q 検索・サブ限定語句非露出が正常動作する",
        scMedia?.returned === 1 && scMedia?.tweets?.[0]?.media_url === "https://koinoyamai.love/api/twitter-media/file/1"
          && scQ?.returned === 1 && scQ?.tweets?.[0]?.tweet_id === "1800000000000000001"
          && scSub?.returned === 0,
        JSON.stringify({ scMedia, scQ, scSub })
      );

      // 5. MCP App バンドル HTML に get_tweets / renderTweetsView が含まれること
      const appHtml = mcp.loadMcpAppHtml();
      ok(
        "webui/dist/mcp-app-viewer.html に X ツイートビュー(get_tweets)が組み込まれている",
        appHtml.includes("get_tweets") && appHtml.includes("@koinoya_mai"),
        `bytes=${Buffer.byteLength(appHtml, "utf8")}`
      );
    } finally {
      await new Promise((r) => srv.close(r));
      rawDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  },
};
