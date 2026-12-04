"use strict";
// 回帰テスト [37] iOS ショートカット用読み上げエンドポイント（GET /api/shortcut）
//
// 純粋ヘルパー（絵文字除去・読み上げ文組み立て）→ 注入スタブで分離 HTTP アプリ
// （予定あり/なし・検索ヒット/なし/失敗・上流フォールバック・q 上限）→ 本サーバーの挙動、の順に確認する。
const http = require("http");
const path = require("path");

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

module.exports = {
  id: 37,
  async run(ctx) {
    const { ok, request, projectDir } = ctx;
    console.log("\n[37] iOS ショートカット用読み上げエンドポイント（GET /api/shortcut）");

    const shortcut = require(path.join(projectDir, "routes", "shortcut.js"));

    // 1. 純粋ヘルパー: 絵文字除去・JST naive 日時解析
    ok(
      "stripEmoji が絵文字・装飾記号を除去し日本語を保持する",
      shortcut.stripEmoji("🍷晩酌 配信✨") === "晩酌 配信",
      shortcut.stripEmoji("🍷晩酌 配信✨")
    );
    ok(
      "parseJstParts が JST naive 文字列を解析する（日付のみは hour=null・不正入力は null）",
      JSON.stringify(shortcut.parseJstParts("2026-12-05 21:05:00")) === '{"month":12,"day":5,"hour":21,"minute":5}'
        && shortcut.parseJstParts("2026-12-05").hour === null
        && shortcut.parseJstParts("2026-12-05T21:05:00").hour === 21
        && shortcut.parseJstParts("不正な文字列") === null
        && shortcut.parseJstParts("2026-13-99 25:00") === null,
      JSON.stringify(shortcut.parseJstParts("2026-12-05 21:05:00"))
    );

    // 2. 純粋ヘルパー: 予定あり/なし・異常時の読み上げ文
    const nextEvent = { id: 1, title: "🍷年末感謝🍷雑談配信", start_time: "2026-12-05 21:00:00", status: "scheduled" };
    const latestVideo = { video_id: "Qs2UPojkiSw", title: "歌枠🫧", stream_at_jst: "2026-12-04 23:00:29" };
    ok(
      "buildScheduleSpeech が予定ありの読み上げ文を組み立てる（絵文字除去・mm ゼロ埋め）",
      shortcut.buildScheduleSpeech(nextEvent, latestVideo)
        === "次の配信は12月5日21時00分から『年末感謝雑談配信』です。最新の配信は12月4日の『歌枠』です。",
      shortcut.buildScheduleSpeech(nextEvent, latestVideo)
    );
    ok(
      "buildScheduleSpeech が予定なし（未定）の読み上げ文を組み立てる",
      shortcut.buildScheduleSpeech(null, latestVideo) === "次の配信は未定です。最新の配信は12月4日の『歌枠』です。",
      shortcut.buildScheduleSpeech(null, latestVideo)
    );
    ok(
      "buildScheduleSpeech が日付のみの予定を『{M}月{D}日から』で読み上げる",
      shortcut.buildScheduleSpeech({ title: "生誕祭", start_time: "2026-12-24" }, latestVideo)
        === "次の配信は12月24日から『生誕祭』です。最新の配信は12月4日の『歌枠』です。",
      shortcut.buildScheduleSpeech({ title: "生誕祭", start_time: "2026-12-24" }, latestVideo)
    );
    ok(
      "buildScheduleSpeech は最新配信が取れないときだけ異常時の一文を返す",
      shortcut.buildScheduleSpeech(nextEvent, null) === shortcut.UNAVAILABLE_TEXT
        && shortcut.buildScheduleSpeech(null, null) === shortcut.UNAVAILABLE_TEXT
        && shortcut.buildScheduleSpeech(null, { title: "日付なし", stream_at_jst: null }) === shortcut.UNAVAILABLE_TEXT
        && shortcut.buildScheduleSpeech(null, { title: "", stream_at_jst: "2026-12-04 23:00:29" }) === shortcut.UNAVAILABLE_TEXT,
      shortcut.UNAVAILABLE_TEXT
    );
    const longTitle = "あ".repeat(80);
    const speechLong = shortcut.buildScheduleSpeech({ title: longTitle, start_time: "2026-12-05 21:00:00" }, latestVideo);
    ok(
      "buildScheduleSpeech が長いタイトルを60文字で丸める",
      speechLong.includes(`『${"あ".repeat(60)}』`) && !speechLong.includes(`『${"あ".repeat(61)}』`),
      speechLong.slice(0, 100)
    );

    // 3. 純粋ヘルパー: 検索結果の読み上げ文
    const searchHit = {
      ok: true,
      status: 200,
      total: 12,
      hits: [
        {
          video_id: "Qs2UPojkiSw",
          title: "歌枠リクエスト🎤",
          kind: "transcript",
          stream_date_jst: "2026-11-20",
          excerpt: "<mark>マリーゴールド</mark>を 歌唱 しました",
        },
      ],
    };
    ok(
      "buildSearchSpeech がヒットありの読み上げ文を組み立てる（mark除去・文脈1文付き・タイトル絵文字除去）",
      shortcut.buildSearchSpeech("マリーゴールド", searchHit)
        === "『マリーゴールド』では12件見つかりました。最初の1件は11月20日の『歌枠リクエスト』です。マリーゴールドを 歌唱 しました。",
      shortcut.buildSearchSpeech("マリーゴールド", searchHit)
    );
    ok(
      "buildSearchSpeech がヒットなし・検索失敗の読み上げ文を組み立てる",
      shortcut.buildSearchSpeech("マリーゴールド", { ok: true, total: 0, hits: [] })
        === "『マリーゴールド』では見つかりませんでした。"
        && shortcut.buildSearchSpeech("マリーゴールド", { ok: false, error: "upstream_timeout" })
        === shortcut.SEARCH_FAIL_TEXT
        && shortcut.buildSearchSpeech("マリーゴールド", null) === shortcut.SEARCH_FAIL_TEXT,
      shortcut.SEARCH_FAIL_TEXT
    );

    // 4. 分離アプリ + 注入スタブ: 予定あり / なし / 上流フォールバック / 検索
    const express = require(path.join(projectDir, "node_modules", "express"));
    const searchCalls = [];
    let upstreamVideoCalls = 0;
    let eventsSnapState = {
      rangeFrom: "2026-01-01 00:00:00",
      rangeTo: "2100-01-01 00:00:00",
      events: [
        { id: 1, title: "年末感謝配信", start_time: "2099-01-01 21:00:00", status: "scheduled" },
        { id: 2, title: "キャンセル", start_time: "2099-01-02 21:00:00", status: "cancelled" },
      ],
    };
    let archiveSnapState = {
      version: 1,
      total: 1,
      stats: {},
      videos: [{ video_id: "Qs2UPojkiSw", title: "晩酌ASMR", stream_at_jst: "2026-12-03 23:00:29" }],
    };
    const stubSearch = {
      async search(args) {
        searchCalls.push(args);
        if (args.q === "検索できない") return { ok: false, status: 504, error: "upstream_timeout" };
        return {
          ok: true,
          status: 200,
          total: 12,
          hits: [
            {
              video_id: "Qs2UPojkiSw",
              title: "歌枠リクエスト",
              kind: "transcript",
              stream_date_jst: "2026-11-20",
              excerpt: "<mark>マリーゴールド</mark>を歌唱しました",
            },
          ],
        };
      },
    };
    const stubClient = {
      searchTimeoutMs: 1000,
      async fetchJson(p) {
        upstreamVideoCalls++;
        if (!String(p).startsWith("/api/videos")) return { ok: false, status: 404, body: {} };
        return {
          ok: true,
          status: 200,
          body: { total: 1, videos: [{ video_id: "Qs2UPojkiSw", title: "上流フォールバック配信", stream_at_jst: "2026-12-01 20:00:00" }] },
        };
      },
    };

    const app2 = express();
    shortcut.register(app2, null, {
      client: stubClient,
      hybridSearch: stubSearch,
      getEventsSnapshot: () => eventsSnapState,
      getArchiveSnapshot: () => archiveSnapState,
    });
    const srv2 = http.createServer(app2);
    const port2 = await listen(srv2);
    const getText = async (urlPath) => {
      const r = await fetch(`http://127.0.0.1:${port2}${urlPath}`);
      return { status: r.status, type: r.headers.get("content-type"), cache: r.headers.get("cache-control"), text: await r.text() };
    };

    try {
      const r1 = await getText("/api/shortcut");
      ok(
        "GET /api/shortcut（予定あり）が 200・text/plain・max-age=300・読み上げ文を返す",
        r1.status === 200
          && /text\/plain;\s*charset=utf-8/i.test(r1.type)
          && /max-age=300/.test(r1.cache)
          && r1.text === "次の配信は1月1日21時00分から『年末感謝配信』です。最新の配信は12月3日の『晩酌ASMR』です。",
        `status=${r1.status}, type=${r1.type}, cache=${r1.cache}, text=${r1.text}`
      );

      eventsSnapState = { ...eventsSnapState, events: [] };
      const r2 = await getText("/api/shortcut");
      ok(
        "GET /api/shortcut（予定なし）が『次の配信は未定です。』を読み上げる",
        r2.status === 200 && r2.text === "次の配信は未定です。最新の配信は12月3日の『晩酌ASMR』です。",
        r2.text
      );

      // スナップショットが無い（初回起動時など）→ nassy 上流フォールバック
      eventsSnapState = null;
      archiveSnapState = null;
      const r3 = await getText("/api/shortcut");
      ok(
        "スナップショット無しのとき上流クライアントへフォールバックする（予定はDB無しで未定・最新は上流1件）",
        r3.status === 200
          && r3.text === "次の配信は未定です。最新の配信は12月1日の『上流フォールバック配信』です。"
          && upstreamVideoCalls === 1,
        `text=${r3.text}, upstreamCalls=${upstreamVideoCalls}`
      );

      const r4 = await getText("/api/shortcut?q=%E3%83%9E%E3%83%AA%E3%83%BC%E3%82%B4%E3%83%BC%E3%83%AB%E3%83%89");
      ok(
        "GET /api/shortcut?q= が検索ヒットを読み上げ、ハイブリッド検索を mode=hybrid で呼ぶ",
        r4.status === 200
          && r4.text === "『マリーゴールド』では12件見つかりました。最初の1件は11月20日の『歌枠リクエスト』です。マリーゴールドを歌唱しました。"
          && searchCalls.length >= 1
          && searchCalls[searchCalls.length - 1].q === "マリーゴールド"
          && searchCalls[searchCalls.length - 1].mode === "hybrid",
        `text=${r4.text}`
      );

      const r5 = await getText("/api/shortcut?q=" + encodeURIComponent("検索できない"));
      ok("GET /api/shortcut?q= が検索失敗時に『今は検索できませんでした。』を返す", r5.status === 200 && r5.text === "今は検索できませんでした。", r5.text);

      const r6 = await getText("/api/shortcut?q=%20%E3%80%80");
      ok("空白のみの q は検索せず予定の読み上げに戻る", r6.status === 200 && r6.text.startsWith("次の配信は"), r6.text);

      const longQ = "ク".repeat(101);
      const r7 = await getText("/api/shortcut?q=" + encodeURIComponent(longQ));
      ok(
        "101 文字の q を 400 のテキストで拒否する（search_archive と同じ上限）",
        r7.status === 400 && /text\/plain/.test(r7.type) && r7.text === "検索キーワードが長すぎます。",
        `status=${r7.status}, text=${r7.text}`
      );
      const r8 = await getText("/api/shortcut?q=a&q=b");
      ok("配列で来た q を 400 のテキストで拒否する", r8.status === 400 && r8.text === "検索キーワードが不正です。", `status=${r8.status}, text=${r8.text}`);
    } finally {
      await new Promise((r) => srv2.close(r));
    }

    // 5. 本サーバー（runner が起動した server.js）: ヘッダと既知形式の応答
    //    （最新配信は環境によりアーカイブ上流の成否が変わるため、3 形式のいずれかであることを確認する）
    const live = await request("GET", "/api/shortcut", { timeoutMs: 30000 });
    const liveOkShape =
      live.raw === shortcut.UNAVAILABLE_TEXT
      || /^次の配信は未定です。最新の配信は\d+月\d+日の『.+』です。$/.test(live.raw)
      || /^次の配信は\d+月\d+日\d+時\d{2}分から『.+』です。最新の配信は\d+月\d+日の『.+』です。$/.test(live.raw)
      || /^次の配信は\d+月\d+日から『.+』です。最新の配信は\d+月\d+日の『.+』です。$/.test(live.raw);
    ok(
      "本サーバーの GET /api/shortcut が 200・text/plain・max-age=300・既知の読み上げ形式を返す",
      live.status === 200
        && /text\/plain;\s*charset=utf-8/i.test(live.headers["content-type"])
        && /max-age=300/.test(live.headers["cache-control"])
        && liveOkShape,
      `status=${live.status}, ct=${live.headers["content-type"]}, cache=${live.headers["cache-control"]}, body=${live.raw.slice(0, 120)}`
    );

    // 6. 導線: llms.txt・OpenAPI・ガイドページに /api/shortcut が掲載されている
    const fs = require("fs");
    const llms = fs.readFileSync(path.join(projectDir, "webui", "llms.txt"), "utf8");
    const guideSrc = fs.readFileSync(path.join(projectDir, "webui", "pages", "guide.html"), "utf8");
    const guideBuilt = fs.readFileSync(path.join(projectDir, "webui", "guide.html"), "utf8");
    const openapi = await request("GET", "/api/openapi.json");
    const oaPaths = openapi.json && openapi.json.paths ? Object.keys(openapi.json.paths) : [];
    ok(
      "llms.txt・OpenAPI・ガイドページ（元ファイルと生成物）に /api/shortcut が掲載されている",
      llms.includes("https://koinoyamai.love/api/shortcut")
        && oaPaths.includes("/api/shortcut")
        && guideSrc.includes("https://koinoyamai.love/api/shortcut")
        && guideBuilt.includes("https://koinoyamai.love/api/shortcut")
    );
  },
};
