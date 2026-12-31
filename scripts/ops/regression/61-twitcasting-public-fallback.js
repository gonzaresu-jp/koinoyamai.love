"use strict";
// 回帰テスト [61] TwitCasting ブラウザチェック拡張（API 障害時の公開ライブつなぎ検知）
// 2026-12-31: 公式 API が 401 等で使えない間も、既存の 60 秒間引きブラウザチェックを拡張して
// 公開ライブの開始・終了を検知できるようにする。重複通知防止・状態遷移・バックオフを検証。
// ネットワーク・実ブラウザ・実通知無し。axios.get / checkPrivateLive / sendNotify / syncEventToSchedule /
// 時刻 / 監視タイマーを差し替えて検証する。
const fs = require("fs");
const path = require("path");

const T0 = 1_700_100_000_000;
const WATCH_INTERVAL_MS = 876_543;

async function withScraper(projectDir, { privateCheckMs = "60000" } = {}, fn) {
  const file = require.resolve(path.join(projectDir, "src", "scrapers", "twitcasting.js"));
  const axios = require("axios");
  const env = {
    DISABLE_NOTIFICATIONS: "1",
    INTERNAL_API_TOKEN: "",
    TC_PRIVATE_CHECK_MS: String(privateCheckMs),
    TWITCASTING_CLIENT_ID: "dummy-id",
    TWITCASTING_CLIENT_SECRET: "dummy-secret",
  };
  const saved = {
    env: Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]])),
    cache: require.cache[file],
    get: axios.get,
    now: Date.now,
    setTimeout: global.setTimeout,
    log: console.log, warn: console.warn, error: console.error,
  };
  const h = {
    now: T0,
    logs: [],
    apiCalls: 0,
    browserCalls: 0,
    notifies: [],
    schedules: [],
    timers: [],
    rejections: [],
    api: () => ({ status: 200, data: { movies: [] } }),
    browser: async () => ({ status: "offline" }),
  };
  const onRejection = (e) => h.rejections.push(e);
  h.count = (re) => h.logs.filter((l) => re.test(l)).length;
  h.last = (re) => h.logs.filter((l) => re.test(l)).pop() || "";
  h.flush = async () => { for (let i = 0; i < 5; i++) await new Promise((res) => setImmediate(res)); };
  h.tick = async (advanceMs = 0) => {
    const next = h.timers.shift();
    if (!next) return false;
    h.now += advanceMs;
    await next();
    await h.flush();
    return true;
  };
  try {
    Object.assign(process.env, env);
    process.on("unhandledRejection", onRejection);
    for (const k of ["log", "warn", "error"]) console[k] = (...a) => h.logs.push(a.map(String).join(" "));
    Date.now = () => h.now;
    global.setTimeout = (cb, ms, ...rest) => {
      if (ms !== WATCH_INTERVAL_MS) return saved.setTimeout(cb, ms, ...rest);
      h.timers.push(cb);
      return { unref() {} };
    };
    axios.get = async () => { h.apiCalls++; return h.api(); };
    delete require.cache[file];
    h.tc = require(file);
    h.tc.checkPrivateLive = async () => { h.browserCalls++; return h.browser(); };
    h.tc.sendNotify = async (screenId, movieId, title, body, image = null, sourceAt = null) => {
      h.notifies.push({ screenId, movieId, title, body, image, sourceAt });
    };
    h.tc.syncEventToSchedule = async (screenId, movieId, title, thumbnailUrl) => {
      h.schedules.push({ screenId, movieId, title, thumbnailUrl });
    };
    await fn(h);
  } finally {
    process.removeListener("unhandledRejection", onRejection);
    axios.get = saved.get;
    Date.now = saved.now;
    global.setTimeout = saved.setTimeout;
    console.log = saved.log; console.warn = saved.warn; console.error = saved.error;
    for (const [k, v] of Object.entries(saved.env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    if (saved.cache) require.cache[file] = saved.cache; else delete require.cache[file];
  }
  return h;
}

const httpStatus = (status) => () => ({ status, data: { error: {} } });
const apiLive = (id, title = "API配信タイトル") => () => ({
  status: 200,
  data: { movies: [{ id, status: "live", is_live: true, title }] },
});
const apiNoLive = () => ({ status: 200, data: { movies: [] } });

module.exports = {
  id: 61,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[61] TwitCasting ブラウザチェック拡張（公開ライブつなぎ検知）");
    const tcPath = path.join(projectDir, "src", "scrapers", "twitcasting.js");
    const tc = require(tcPath);
    const {
      parseBrowserSnapshot,
      extractMovieIdFromUrl,
      sanitizeTitle,
      sanitizeThumbnailUrl,
      browserCheckBackoffDelayMs,
      noteBrowserCheckResult,
      BROWSER_CHECK_MIN_BACKOFF_MS,
      BROWSER_CHECK_BACKOFF_MAX_MS,
      BROWSER_ERROR_LOG_INTERVAL_MS,
      BROWSER_TITLE_MAX_LEN,
    } = tc._test;

    // --- 1. DOM スナップショット解析・URL/タイトル/サムネイル検証 ---
    {
      ok("movie ID: 遷移先 URL から数字 ID を取得できる",
        extractMovieIdFromUrl("https://twitcasting.tv/c:koinoya_mai/movie/840060541?foo=1") === "840060541"
        && extractMovieIdFromUrl("https://en.twitcasting.tv/c:koinoya_mai/movie/840060541/") === "840060541");
      ok("movie ID: 数字以外・欠落・外部ホストは拒否する",
        extractMovieIdFromUrl("https://twitcasting.tv/c:koinoya_mai/movie/latest") === null
        && extractMovieIdFromUrl("https://twitcasting.tv/c:koinoya_mai/movie/abc") === null
        && extractMovieIdFromUrl("https://twitcasting.tv/c:koinoya_mai/movie/123abc") === null
        && extractMovieIdFromUrl("https://twitcasting.tv/c:koinoya_mai") === null
        && extractMovieIdFromUrl("https://evil.example/c:koinoya_mai/movie/840060541") === null
        && extractMovieIdFromUrl("https://evil-twitcasting.tv/c:koinoya_mai/movie/840060541") === null
        && extractMovieIdFromUrl("//evil.example/c:koinoya_mai/movie/840060541") === null);

      const fromCanonical = parseBrowserSnapshot({
        isPrivate: false,
        isLiveBadge: true,
        pageUrl: "https://twitcasting.tv/c:koinoya_mai/movie/latest",
        canonicalUrl: "https://twitcasting.tv/c:koinoya_mai/movie/9001001",
        ogTitle: "canonicalフォールバック",
      });
      ok("movie ID: page.url() で取れない場合は canonical へフォールバックする",
        fromCanonical.status === "public" && fromCanonical.movieId === "9001001" && fromCanonical.title === "canonicalフォールバック",
        JSON.stringify(fromCanonical));

      const fromOgUrl = parseBrowserSnapshot({
        isPrivate: false,
        isLiveBadge: true,
        pageUrl: "https://twitcasting.tv/c:koinoya_mai",
        canonicalUrl: "https://twitcasting.tv/c:koinoya_mai",
        ogUrl: "https://twitcasting.tv/c:koinoya_mai/movie/9001002",
        headingTitle: "見出しタイトル",
      });
      ok("movie ID: canonical でも取れない場合は og:url へフォールバックし、タイトルは見出しを使う",
        fromOgUrl.status === "public" && fromOgUrl.movieId === "9001002" && fromOgUrl.title === "見出しタイトル",
        JSON.stringify(fromOgUrl));

      const fromDocTitle = parseBrowserSnapshot({
        isPrivate: false,
        isLiveBadge: true,
        pageUrl: "https://twitcasting.tv/c:koinoya_mai/movie/9001003",
        docTitle: "雑談枠💗 - ツイキャス",
      });
      ok("タイトル: document.title からサイト名サフィックスを除いて取得できる",
        fromDocTitle.status === "public" && fromDocTitle.title === "雑談枠💗",
        JSON.stringify(fromDocTitle));

      const fallbackTitle = parseBrowserSnapshot({
        isPrivate: false,
        isLiveBadge: true,
        pageUrl: "https://twitcasting.tv/c:koinoya_mai/movie/9001004",
        docTitle: "ツイキャス",
      });
      ok("タイトル: 取れない／サイト名のみの場合は「タイトル不明」にフォールバックする",
        fallbackTitle.status === "public" && fallbackTitle.title === "タイトル不明",
        JSON.stringify(fallbackTitle));

      const longWithEmoji = "💗".repeat(BROWSER_TITLE_MAX_LEN + 20);
      const sanitized = sanitizeTitle("あ\u0000\u001b\r\n\tい\u007fう");
      const truncated = sanitizeTitle(longWithEmoji);
      ok("タイトル: 制御文字除去と長さ上限（サロゲートペア分断なし）が効く",
        sanitized === "あ いう" && Array.from(truncated).length === BROWSER_TITLE_MAX_LEN && truncated === "💗".repeat(BROWSER_TITLE_MAX_LEN),
        JSON.stringify({ sanitized, len: Array.from(truncated || "").length }));

      ok("サムネイル: https かつ twitcasting 系ホストのみ許可し、それ以外は null",
        sanitizeThumbnailUrl("https://imagegw02.twitcasting.tv/thumb.jpg") === "https://imagegw02.twitcasting.tv/thumb.jpg"
        && sanitizeThumbnailUrl("https://twitcasting.tv/c:koinoya_mai/twimage/840060541") === "https://twitcasting.tv/c:koinoya_mai/twimage/840060541"
        && sanitizeThumbnailUrl("http://imagegw02.twitcasting.tv/thumb.jpg") === null
        && sanitizeThumbnailUrl("https://evil.example/thumb.jpg") === null
        && sanitizeThumbnailUrl("https://evil-twitcasting.tv/thumb.jpg") === null
        && sanitizeThumbnailUrl("https://user:pass@twitcasting.tv/thumb.jpg") === null
        && sanitizeThumbnailUrl("javascript:alert(1)") === null);

      const privPriority = parseBrowserSnapshot({
        isPrivate: true,
        isLiveBadge: true,
        pageUrl: "https://twitcasting.tv/c:koinoya_mai/movie/840060541",
        ogTitle: "秘密のタイトル",
        ogImage: "https://imagegw02.twitcasting.tv/secret.jpg",
      });
      ok("合言葉判定が公開判定に優先し、タイトル・ID・サムネイルを含めない",
        privPriority.status === "private" && !("title" in privPriority) && !("movieId" in privPriority) && !("thumbnailUrl" in privPriority),
        JSON.stringify(privPriority));

      const offlineSnap = parseBrowserSnapshot({
        isPrivate: false,
        isLiveBadge: false,
        pageUrl: "https://twitcasting.tv/c:koinoya_mai/movie/840060541",
      });
      ok("live バッジなしは offline として確定する", offlineSnap.status === "offline");

      const unknownSnap = parseBrowserSnapshot({
        isPrivate: false,
        isLiveBadge: true,
        pageUrl: "https://twitcasting.tv/c:koinoya_mai/movie/not-a-number",
        ogTitle: "IDなしライブ",
      });
      ok("live バッジありで movie ID が数字でない／取れない場合は unknown になる",
        unknownSnap.status === "unknown", JSON.stringify(unknownSnap));
    }

    // --- 2. API 失敗中に公開ライブを検知して 1 回だけ通知し、既存経路を使う ---
    {
      const h = await withScraper(projectDir, {}, async (h) => {
        h.api = httpStatus(401);
        h.browser = async () => ({
          status: "public",
          movieId: "840060541",
          title: "つなぎ検知テスト",
          thumbnailUrl: "https://imagegw02.twitcasting.tv/thumb.jpg",
        });
        const id1 = await h.tc.checkLiveStatus("c:koinoya_mai");
        h.now += 5000; // キャッシュ再利用
        const id2 = await h.tc.checkLiveStatus("c:koinoya_mai");
        h.now += 60_000; // 再チェック（同じ ID）
        const id3 = await h.tc.checkLiveStatus("c:koinoya_mai");
        h.ids = [id1, id2, id3];
      });
      ok("API 失敗中に公開ライブを検知して 1 回だけ通知する",
        h.ids.every((x) => x === "840060541") && h.notifies.length === 1,
        JSON.stringify({ ids: h.ids, notifies: h.notifies }));
      const n = h.notifies[0] || {};
      const sc = h.schedules[0] || {};
      ok("通知・スケジュール同期は既存経路（【ツイキャス】ライブ開始＋配信タイトル）を使う",
        n.screenId === "c:koinoya_mai" && n.movieId === "840060541" && n.title === "【ツイキャス】ライブ開始"
        && n.body === "つなぎ検知テスト" && n.image === "https://imagegw02.twitcasting.tv/thumb.jpg" && n.sourceAt === null
        && h.schedules.length === 1 && sc.movieId === "840060541" && sc.title === "つなぎ検知テスト",
        JSON.stringify({ n, sc }));
    }

    // --- 3. API 復旧後の重複防止（型違い含む）と別 ID 通知・API 正常時の競合回避 ---
    {
      const h = await withScraper(projectDir, {}, async (h) => {
        h.api = httpStatus(401);
        h.browser = async () => ({ status: "public", movieId: "840060541", title: "ブラウザ検知" });
        await h.tc.checkLiveStatus("s"); // 1件目通知（ブラウザつなぎ）

        // API 復旧: 同じ ID を数値型で返す → 再通知しない
        h.api = apiLive(840060541, "API復帰同じID");
        h.now += 15 * 60 * 1000; // API バックオフ明け
        await h.tc.checkLiveStatus("s");
        h.afterSameNum = h.notifies.length;

        // API 復旧: 同じ ID を文字列型で返す → 再通知しない
        h.api = apiLive("840060541", "API復帰同じID文字列");
        h.now += 5000;
        await h.tc.checkLiveStatus("s");
        h.afterSameStr = h.notifies.length;

        // API 復旧: 別 ID（数値型）→ 通常どおり通知する
        h.api = apiLive(840060542, "次の配信");
        h.now += 5000;
        await h.tc.checkLiveStatus("s");
        h.afterNewId = h.notifies.length;

        // API 正常（配信なし）のときにブラウザが公開判定を返しても通知しない
        h.api = apiNoLive;
        h.browser = async () => ({ status: "public", movieId: "840060543", title: "ブラウザ誤検知" });
        h.now += 60_000;
        await h.tc.checkLiveStatus("s");
        h.afterApiNormal = h.notifies.length;
      });
      ok("API 復旧後に同じ movie ID（数値/文字列の型違い含む）で再通知しない",
        h.afterSameNum === 1 && h.afterSameStr === 1, JSON.stringify({ num: h.afterSameNum, str: h.afterSameStr }));
      ok("API 復旧後に別 movie ID なら通常どおり通知する",
        h.afterNewId === 2 && h.notifies[1].movieId === "840060542", JSON.stringify(h.notifies));
      ok("API 正常時はブラウザの公開判定で通知しない",
        h.afterApiNormal === 2, JSON.stringify(h.notifies));
    }

    // --- 4. 逆方向（API 数値 ID 検知 → API 失敗 → ブラウザ文字列 ID）でも再通知しない ---
    {
      const h = await withScraper(projectDir, {}, async (h) => {
        h.api = apiLive(777001, "API先検知");
        await h.tc.checkLiveStatus("s");
        h.api = httpStatus(401);
        h.browser = async () => ({ status: "public", movieId: "777001", title: "ブラウザ後検知" });
        h.now += 5000;
        await h.tc.checkLiveStatus("s");
      });
      ok("API で数値 ID 通知後に API 失敗→ブラウザが同 ID 文字列を返しても再通知しない",
        h.notifies.length === 1 && h.notifies[0].movieId === "777001", JSON.stringify(h.notifies));
    }

    // --- 5. 合言葉ライブ（タイトル漏れなし）と private <-> public 遷移 ---
    {
      const h = await withScraper(projectDir, {}, async (h) => {
        h.api = httpStatus(401);
        // 合言葉＋liveバッジ（parseBrowserSnapshot 経由の挙動をそのまま確認）
        h.browser = async () => parseBrowserSnapshot({
          isPrivate: true,
          isLiveBadge: true,
          pageUrl: "https://twitcasting.tv/s/movie/999001",
          ogTitle: "漏れてはいけないタイトル",
          ogImage: "https://imagegw02.twitcasting.tv/secret.jpg",
        });
        const r1 = await h.tc.checkLiveStatus("s"); // null -> private

        // private -> public
        h.browser = async () => ({ status: "public", movieId: "999002", title: "公開に切替" });
        h.now += 60_000;
        const r2 = await h.tc.checkLiveStatus("s");

        // public -> private
        h.browser = async () => ({ status: "private" });
        h.now += 60_000;
        const r3 = await h.tc.checkLiveStatus("s");
        h.seq = [r1, r2, r3];
      });
      ok("合言葉ライブは従来どおり private 通知でタイトル・ID が漏れない",
        h.seq[0] === "private" && h.notifies[0].movieId === "private"
        && h.notifies[0].title === "【ツイキャス】プライベートライブ" && h.notifies[0].body === "(合言葉あり)"
        && !h.logs.some((l) => l.includes("漏れてはいけないタイトル")),
        JSON.stringify(h.notifies[0]));
      ok("private → public → private の遷移で取りこぼし・二重通知がない",
        h.seq.join(",") === "private,999002,private"
        && h.notifies.map((n) => n.movieId).join(",") === "private,999002,private",
        JSON.stringify({ seq: h.seq, ids: h.notifies.map((n) => n.movieId) }));
    }

    // --- 5b. private の古いキャッシュが API 公開ライブ経由で誤発火しない ---
    {
      const h = await withScraper(projectDir, {}, async (h) => {
        h.api = apiNoLive;
        h.browser = async () => ({ status: "private" });
        await h.tc.checkLiveStatus("s"); // private 通知 (1件目)

        h.api = apiLive("999010", "公開配信");
        h.now += 10_000; // 60秒以内
        await h.tc.checkLiveStatus("s"); // public 通知 (2件目)。古い private キャッシュを破棄

        h.api = apiNoLive;
        h.now += 5000; // まだ 60 秒以内
        await h.tc.checkLiveStatus("s"); // ここで古い private キャッシュを再利用して誤通知しないこと
      });
      ok("API が公開ライブを確定したあとの終了で、古い private キャッシュが再通知されない",
        h.notifies.map((n) => n.movieId).join(",") === "private,999010",
        JSON.stringify(h.notifies.map((n) => n.movieId)));
    }

    // --- 6. 終了判定: 新規 offline でクリア、キャッシュ再利用・失敗・ID 不明ではクリアしない ---
    {
      // 6a: 新規 offline でクリアされ、次の配信を拾える
      const h1 = await withScraper(projectDir, {}, async (h) => {
        h.api = httpStatus(401);
        h.browser = async () => ({ status: "public", movieId: "5001", title: "1枠目" });
        await h.tc.checkLiveStatus("s");
        h.browser = async () => ({ status: "offline" });
        h.now += 60_000;
        await h.tc.checkLiveStatus("s");
        h.clearedStatus = h.tc._test.getLastLiveStatus("s");
        h.browser = async () => ({ status: "public", movieId: "5002", title: "2枠目" });
        h.now += 60_000;
        await h.tc.checkLiveStatus("s");
      });
      ok("API 失敗中でもブラウザ新規実行の offline で状態をクリアし、次の配信を検知できる",
        h1.clearedStatus === null && h1.notifies.map((n) => n.movieId).join(",") === "5001,5002"
        && h1.count(/Offline.*previous=5001/) === 1,
        JSON.stringify({ clearedStatus: h1.clearedStatus, ids: h1.notifies.map((n) => n.movieId) }));

      // 6b: キャッシュ再利用の offline ではクリアしない（＋キャッシュ再利用のたびに Offline 処理を繰り返さない）
      const h2 = await withScraper(projectDir, {}, async (h) => {
        h.api = apiNoLive;
        h.browser = async () => ({ status: "offline" });
        await h.tc.checkLiveStatus("s"); // offline がキャッシュされる

        h.api = apiLive("5010", "配信中");
        h.now += 10_000;
        await h.tc.checkLiveStatus("s"); // API で 5010 通知（ブラウザは走らない）

        h.api = httpStatus(503);
        h.now += 10_000; // 前回ブラウザチェックから 20 秒 → キャッシュ再利用
        await h.tc.checkLiveStatus("s");
        h.duringCache = h.tc._test.getLastLiveStatus("s");

        h.api = apiLive("5010", "配信中");
        h.now += 60_000; // API バックオフ明け
        await h.tc.checkLiveStatus("s");
      });
      ok("間引きキャッシュの offline 再利用では lastLiveStatus をクリアせず、API 復旧後も重複通知しない",
        h2.duringCache === "5010" && h2.browserCalls === 1 && h2.notifies.length === 1,
        JSON.stringify({ duringCache: h2.duringCache, browserCalls: h2.browserCalls, notifies: h2.notifies.length }));

      const h2b = await withScraper(projectDir, {}, async (h) => {
        h.api = httpStatus(401);
        h.browser = async () => ({ status: "offline" });
        await h.tc.checkLiveStatus("s"); // t=0: 新規実行で offline 確定 (Offline ログ 1 回)
        h.now += 5000;
        await h.tc.checkLiveStatus("s"); // t=5s: キャッシュ再利用（Offline 確定処理を走らせない）
        h.now += 5000;
        await h.tc.checkLiveStatus("s"); // t=10s: キャッシュ再利用
      });
      ok("API 失敗中のキャッシュ再利用 offline では終了判定（Offline クリア）を毎ループ実行しない",
        h2b.browserCalls === 1 && h2b.count(/Polling Result: .*Offline/) === 1,
        JSON.stringify({ browserCalls: h2b.browserCalls, offlineLogs: h2b.count(/Polling Result: .*Offline/) }));

      // 6c: ブラウザチェック失敗（例外・タイムアウト）ではクリアしない
      const h3 = await withScraper(projectDir, {}, async (h) => {
        h.api = httpStatus(401);
        h.browser = async () => ({ status: "public", movieId: "5020", title: "継続配信" });
        await h.tc.checkLiveStatus("s");

        h.browser = async () => { throw new Error("Navigation timeout of 60000 ms exceeded"); };
        h.now += 60_000;
        await h.tc.checkLiveStatus("s");
        h.afterFail = h.tc._test.getLastLiveStatus("s");

        h.api = apiLive("5020", "継続配信");
        h.now += 15 * 60 * 1000;
        await h.tc.checkLiveStatus("s");
      });
      ok("ブラウザチェック失敗時は lastLiveStatus をクリアせず、API 復旧後も重複通知しない",
        h3.afterFail === "5020" && h3.notifies.length === 1,
        JSON.stringify({ afterFail: h3.afterFail, notifies: h3.notifies.length }));

      // 6d: ID が取れない／数字でない live バッジでは通知せず、既存状態もクリアしない
      const h4 = await withScraper(projectDir, {}, async (h) => {
        h.api = httpStatus(401);
        h.browser = async () => ({ status: "public", movieId: "abc", title: "壊れたID" });
        await h.tc.checkLiveStatus("s");
        h.afterInvalid = h.notifies.length;

        h.browser = async () => ({ status: "unknown", reason: "missing_or_invalid_movie_id", pageUrl: "https://twitcasting.tv/s/movie/latest" });
        h.now += 60_000;
        await h.tc.checkLiveStatus("s");
        h.afterUnknown = h.notifies.length;
      });
      ok("movie ID が取れない／数字でない live バッジでは公開通知せず、警告ログを残す",
        h4.afterInvalid === 0 && h4.afterUnknown === 0 && h4.count(/without valid numeric movie ID/) === 2,
        JSON.stringify({ afterInvalid: h4.afterInvalid, afterUnknown: h4.afterUnknown, warn: h4.count(/without valid numeric movie ID/) }));
    }

    // --- 7. ブラウザチェック失敗時のバックオフ・ログ抑制・高速リトライ禁止 ---
    {
      ok("失敗時バックオフは 60 秒未満にならず、120→240→300 秒上限で伸びる",
        browserCheckBackoffDelayMs(1, 0) >= BROWSER_CHECK_MIN_BACKOFF_MS
        && browserCheckBackoffDelayMs(1, 5000) >= BROWSER_CHECK_MIN_BACKOFF_MS
        && browserCheckBackoffDelayMs(1, 60_000) === 120_000
        && browserCheckBackoffDelayMs(2, 60_000) === 240_000
        && browserCheckBackoffDelayMs(3, 60_000) === BROWSER_CHECK_BACKOFF_MAX_MS
        && browserCheckBackoffDelayMs(10, 60_000) === BROWSER_CHECK_BACKOFF_MAX_MS,
        [1, 2, 3, 10].map((n) => browserCheckBackoffDelayMs(n, 60_000)).join(","));

      const state = new Map();
      const b1 = noteBrowserCheckResult("s", false, T0, state, "timeout", 60_000);
      const b2 = noteBrowserCheckResult("s", false, T0 + 120_000, state, "timeout", 60_000);
      const b3 = noteBrowserCheckResult("s", false, T0 + 360_000, state, "timeout", 60_000);
      const bHour = noteBrowserCheckResult("s", false, T0 + BROWSER_ERROR_LOG_INTERVAL_MS, state, "timeout", 60_000);
      const bRec = noteBrowserCheckResult("s", true, T0 + BROWSER_ERROR_LOG_INTERVAL_MS + 300_000, state, null, 60_000);
      ok("ブラウザ失敗のログは初回・1時間サマリのみ出力し、成功でリセットされる",
        b1.shouldLog === true && b2.shouldLog === false && b3.shouldLog === false
        && bHour.shouldLog === true && bHour.suppressedForLog === 2
        && bRec.recovered === true && bRec.failures === 0 && bRec.delayMs === 60_000 && state.size === 0,
        JSON.stringify({ b1, b2, bHour, bRec }));

      // 結合: 実際の呼び出し間隔（120s -> 240s -> 300s -> 成功後 60s に復帰）＋ startWatcher ループ継続
      const errs = [];
      let recs = 0;
      const h = await withScraper(projectDir, {}, async (h) => {
        h.api = apiNoLive;
        h.browser = async () => { throw new Error("browser-timeout"); };
        h.tc.startWatcher("s", WATCH_INTERVAL_MS, (m) => errs.push(m), () => { recs++; });
        await h.flush(); // t=0: 1回目失敗 (calls=1, next=+120s)
        h.c1 = h.browserCalls;

        await h.tick(60_000); // t=60s: まだバックオフ中なので叩かない
        h.c60 = h.browserCalls;

        await h.tick(59_999); // t=119.999s: まだ叩かない
        h.c119 = h.browserCalls;

        await h.tick(1); // t=120s: 2回目失敗 (calls=2, next=+240s)
        h.c120 = h.browserCalls;

        await h.tick(239_999); // t=359.999s: まだ叩かない
        h.c359 = h.browserCalls;

        await h.tick(1); // t=360s: 3回目失敗 (calls=3, next=+300s 上限)
        h.c360 = h.browserCalls;

        await h.tick(299_999); // t=659.999s: まだ叩かない
        h.c659 = h.browserCalls;

        // 成功してリセット
        h.browser = async () => ({ status: "offline" });
        await h.tick(1); // t=660s: 成功 (calls=4)
        h.c660 = h.browserCalls;

        // 通常間隔 60s に戻っていること
        await h.tick(59_999);
        h.cResetBefore = h.browserCalls;
        await h.tick(1);
        h.cResetAt60 = h.browserCalls;
      });
      ok("結合: ブラウザ失敗時は 120→240→300 秒へ伸び、成功で 60 秒へリセットされる",
        h.c1 === 1 && h.c60 === 1 && h.c119 === 1 && h.c120 === 2 && h.c359 === 2
        && h.c360 === 3 && h.c659 === 3 && h.c660 === 4 && h.cResetBefore === 4 && h.cResetAt60 === 5,
        JSON.stringify({
          c1: h.c1, c60: h.c60, c119: h.c119, c120: h.c120, c359: h.c359,
          c360: h.c360, c659: h.c659, c660: h.c660, cResetBefore: h.cResetBefore, cResetAt60: h.cResetAt60,
        }));
      ok("結合: 失敗継続中は onError/ログが初回のみに抑制され、監視ループも止まらず復帰する",
        errs.length === 1 && /browser-timeout/.test(errs[0]) && h.count(/browser check failed/) === 1
        && h.count(/browser check recovered.*suppressed 2 logs/) === 1 && recs >= 1
        && h.timers.length === 1 && h.rejections.length === 0,
        JSON.stringify({ errs, recs, timers: h.timers.length, rejections: h.rejections.length }));

      // 静的確認: checkPrivateLive 内に retryAsync による高速リトライが残っていない
      const src = fs.readFileSync(tcPath, "utf8");
      const checkPrivateBody = src.slice(src.indexOf("async function checkPrivateLive"), src.indexOf("function startWatcher"));
      ok("checkPrivateLive は page.goto 周りで retryAsync（高速リトライ）を使わない",
        checkPrivateBody.includes("page.goto") && !/retryAsync\s*\(/.test(checkPrivateBody));
    }

    // --- 8. API バックオフ中（API 未呼出の回）でもブラウザ公開つなぎ検知が動く ---
    {
      const h = await withScraper(projectDir, {}, async (h) => {
        h.api = httpStatus(401);
        h.browser = async () => ({ status: "offline" });
        await h.tc.checkLiveStatus("s"); // t=0: API 401（10s バックオフ）、ブラウザ offline
        // 401 を数回踏んでバックオフを 60s 以上に伸ばす
        h.now += 10_000; await h.tc.checkLiveStatus("s"); // 2回目: 20s
        h.now += 20_000; await h.tc.checkLiveStatus("s"); // 3回目: 40s
        h.now += 40_000; await h.tc.checkLiveStatus("s"); // 4回目: 80s (t=70s, ブラウザも offline 実行)
        h.apiCallsBefore = h.apiCalls;

        // t=130s (前回 API から 60s < 80s → API バックオフ中、前回ブラウザから 60s → ブラウザ実行)
        h.browser = async () => ({ status: "public", movieId: "606060", title: "バックオフ中検知" });
        h.now += 60_000;
        h.detected = await h.tc.checkLiveStatus("s");
        h.apiCallsAfter = h.apiCalls;
      });
      ok("API バックオフ中（API 未呼出）でもブラウザ新規実行で公開ライブを検知して通知する",
        h.apiCallsBefore === h.apiCallsAfter && h.detected === "606060" && h.notifies.length === 1 && h.notifies[0].movieId === "606060",
        JSON.stringify({ before: h.apiCallsBefore, after: h.apiCallsAfter, detected: h.detected, notifies: h.notifies }));
    }

    // --- 9. checkPrivateLive 本体（getSharedBrowser 差し替え）: リクエストフィルタ・リトライなし・ページクローズ ---
    {
      const browserModPath = require.resolve(path.join(projectDir, "src", "core", "browser.js"));
      const tcModPath = require.resolve(tcPath);
      const savedBrowser = require.cache[browserModPath];
      const savedTc = require.cache[tcModPath];
      const savedSetTimeout = global.setTimeout;
      let gotoCount = 0;
      let closedCount = 0;
      const reqActions = [];
      let failGoto = false;
      const fakePage = {
        handlers: {},
        async setCacheEnabled() {},
        async setRequestInterception() {},
        on(ev, fn) { this.handlers[ev] = fn; },
        off(ev) { delete this.handlers[ev]; },
        async goto() {
          gotoCount++;
          // リクエストフィルタの動作確認
          if (this.handlers.request) {
            for (const type of ["document", "script", "image", "stylesheet", "font", "media"]) {
              this.handlers.request({
                resourceType: () => type,
                abort: () => reqActions.push(`abort:${type}`),
                continue: () => reqActions.push(`continue:${type}`),
              });
            }
          }
          if (failGoto) throw Object.assign(new Error("net::ERR_CONNECTION_RESET ECONNRESET"), { code: "ECONNRESET" });
        },
        url: () => "https://twitcasting.tv/c:koinoya_mai/movie/88812345",
        async evaluate() {
          return {
            isPrivate: false,
            isLiveBadge: true,
            canonicalUrl: "https://twitcasting.tv/c:koinoya_mai/movie/88812345",
            ogUrl: null,
            ogTitle: "実ページDOMモック",
            twitterTitle: null,
            headingTitle: null,
            docTitle: "実ページDOMモック - ツイキャス",
            ogImage: "https://imagegw02.twitcasting.tv/img.jpg",
          };
        },
        async close() { closedCount++; },
      };
      try {
        global.setTimeout = (cb, ms, ...rest) => {
          if (ms === 2000) { cb(); return { unref() {} }; }
          return savedSetTimeout(cb, ms, ...rest);
        };
        require.cache[browserModPath] = {
          id: browserModPath,
          filename: browserModPath,
          loaded: true,
          exports: { getSharedBrowser: async () => ({ newPage: async () => fakePage }), closeSharedBrowser: async () => {} },
        };
        delete require.cache[tcModPath];
        const freshTc = require(tcModPath);
        const res = await freshTc.checkPrivateLive("c:koinoya_mai");
        ok("checkPrivateLive 本体がリクエストフィルタを維持し構造化 public 結果を返す",
          res.status === "public" && res.movieId === "88812345" && res.title === "実ページDOMモック"
          && res.thumbnailUrl === "https://imagegw02.twitcasting.tv/img.jpg"
          && reqActions.includes("continue:document") && reqActions.includes("continue:script")
          && reqActions.includes("abort:image") && reqActions.includes("abort:stylesheet")
          && reqActions.includes("abort:font") && reqActions.includes("abort:media")
          && closedCount === 1,
          JSON.stringify({ res, reqActions, closedCount }));

        gotoCount = 0;
        failGoto = true;
        let threw = false;
        try { await freshTc.checkPrivateLive("c:koinoya_mai"); } catch { threw = true; }
        ok("checkPrivateLive 本体は一過性ネットワークエラーでも高速リトライせず 1 回で終了しページを閉じる",
          threw && gotoCount === 1 && closedCount === 2,
          JSON.stringify({ threw, gotoCount, closedCount }));
      } finally {
        global.setTimeout = savedSetTimeout;
        if (savedBrowser) require.cache[browserModPath] = savedBrowser; else delete require.cache[browserModPath];
        if (savedTc) require.cache[tcModPath] = savedTc; else delete require.cache[tcModPath];
      }
    }
  },
};
