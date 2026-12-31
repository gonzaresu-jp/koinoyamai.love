"use strict";
// 回帰テスト [61] TwitCasting ブラウザチェック拡張（API 障害時の公開ライブつなぎ検知）
// 2026-12-31: 公式 API が 401 等で使えない間も、既存の 60 秒間引きブラウザチェックを拡張して
// 公開ライブの開始・終了を検知できるようにする。実 HTML フィクスチャ・重複通知防止・状態遷移・
// バックオフ・NB1〜NB5 を検証。
// ネットワーク・実ブラウザ・実通知無し。parse5 DOM アダプタ / axios.get / checkPrivateLive /
// sendNotify / syncEventToSchedule / 時刻 / 監視タイマーを差し替えて検証する。
const fs = require("fs");
const path = require("path");
const parse5 = require("parse5");

const T0 = 1_700_100_000_000;
const WATCH_INTERVAL_MS = 876_543;

// ---- 実 HTML フィクスチャを checkPrivateLive の page.evaluate にそのまま通す最小 DOM アダプタ ----
function createDocumentFromHtml(html) {
  const root = parse5.parse(html);
  const allElements = [];
  const wrap = (node, parent = null) => {
    if (!node || typeof node !== "object") return;
    if (node.tagName) {
      node._parent = parent;
      allElements.push(node);
    }
    if (Array.isArray(node.childNodes)) {
      for (const c of node.childNodes) wrap(c, node.tagName ? node : parent);
    }
  };
  wrap(root, null);

  const getAttr = (el, name) => {
    const a = (el.attrs || []).find((x) => x.name.toLowerCase() === name.toLowerCase());
    return a ? a.value : null;
  };
  const getText = (node) => {
    if (!node) return "";
    if (node.nodeName === "#text") return node.value || "";
    return (node.childNodes || []).map(getText).join("");
  };
  const matchSimple = (el, simple) => {
    let rest = simple.trim();
    if (!rest) return false;
    const tagMatch = /^[a-z0-9-]+/i.exec(rest);
    if (tagMatch) {
      if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    const tokenRe = /#([a-zA-Z0-9_-]+)|\.([a-zA-Z0-9_-]+)|\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g;
    let m;
    while ((m = tokenRe.exec(rest)) !== null) {
      if (m[1]) {
        if (getAttr(el, "id") !== m[1]) return false;
      } else if (m[2]) {
        const classes = (getAttr(el, "class") || "").split(/\s+/).filter(Boolean);
        if (!classes.includes(m[2])) return false;
      } else if (m[3]) {
        const val = getAttr(el, m[3]);
        if (m[4] !== undefined) {
          if (val !== m[4]) return false;
        } else if (val === null) {
          return false;
        }
      }
    }
    return true;
  };
  const matchSelector = (el, selector) => {
    const parts = selector.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return false;
    if (!matchSimple(el, parts[parts.length - 1])) return false;
    let cur = el._parent;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (cur && !matchSimple(cur, parts[i])) cur = cur._parent;
      if (!cur) return false;
      cur = cur._parent;
    }
    return true;
  };
  const toDomEl = (el) => ({
    getAttribute: (n) => getAttr(el, n),
    get textContent() { return getText(el); },
  });
  const querySelectorAll = (selectorList) => {
    const selectors = selectorList.split(",").map((s) => s.trim()).filter(Boolean);
    return allElements.filter((el) => selectors.some((sel) => matchSelector(el, sel))).map(toDomEl);
  };
  const bodyNode = allElements.find((el) => el.tagName === "body") || null;
  const titleNode = allElements.find((el) => el.tagName === "title") || null;
  return {
    body: bodyNode ? toDomEl(bodyNode) : null,
    title: titleNode ? getText(titleNode).trim() : "",
    querySelectorAll,
    querySelector: (s) => querySelectorAll(s)[0] || null,
  };
}

// 2026-12-31 実測の TwitCasting 公開ライブ実ページ構造（URL・canonical に movie ID 無し、
// .tw-movie-thumbnail2-badge[data-status="live"] 無し、body[data-is-onlive="true"] + #comment-list-app[data-movie-id]）
const REAL_LIVE_PUBLIC_HTML = `<!doctype html>
<html lang="ja">
<head>
  <link rel="canonical" href="https://twitcasting.tv/c:suganostaff"/>
  <meta name="twitter:title" content="12/31（木）朝刊チェック：大晦日！2026年">
  <meta name="twitter:creator" content="c:suganostaff">
  <meta property="og:image" content="https://imagegw03.twitcasting.tv/image3/image.twitcasting.tv/image159_1/35/71/32597135-2.jpg"/>
  <meta property="og:title" content="12/31（木）朝刊チェック：大晦日！2026年"/>
  <title>菅野完 (@c:SUGANOstaff) さんのライブ - ツイキャス</title>
</head>
<body data-is-mobile="false" data-is-onlive="true" data-view-mode="wide-view">
  <div class="tw-player-wrapper">
    <div class="tw-player partially-dark">
      <div class="tw-player__body"><div id="player"></div></div>
    </div>
  </div>
  <div class="tw-player-page-title-title"><h2 id="player-title">12/31（木）朝刊チェック：大晦日！2026年</h2></div>
  <span id="tw-player-page-title-scope" class="tw-player-page-title-scope" style="display: '';"></span>
  <div id="comment-list-app" data-broadcaster-id="c:suganostaff" data-broadcaster-screen-name="c:SUGANOstaff" data-movie-id="844722485" data-passcode=""></div>
</body>
</html>`;

// 2026-12-31 実測の c:koinoya_mai オフライン実ページ構造（data-is-onlive="false"、data-movie-id="0"、
// data-pin-message に「合言葉」文言あり、他配信の .tw-movie-thumbnail-badge[data-status="live"] が 4 件あり）
const REAL_OFFLINE_HTML = `<!doctype html>
<html lang="ja">
<head>
  <link rel="canonical" href="https://twitcasting.tv/c:koinoya_mai"/>
  <meta name="twitter:creator" content="c:koinoya_mai">
  <meta property="og:title" content="恋乃夜まい💗🥄"/>
  <title>恋乃夜まい💗🥄 (@c:koinoya_mai) さんのライブ - ツイキャス</title>
</head>
<body data-is-mobile="false" data-is-onlive="false" data-view-mode="default">
  <div class="tw-player-wrapper"><div class="tw-player"><div class="tw-player__body"><div id="player"></div></div></div></div>
  <h2 id="player-title">c:koinoya_mai キャス</h2>
  <span id="tw-player-page-title-scope" class="tw-player-page-title-scope" style="display: none;"></span>
  <div id="comment-list-app" data-broadcaster-id="c:koinoya_mai" data-broadcaster-screen-name="c:koinoya_mai" data-movie-id="0" data-passcode="" data-pin-message="FANBOXに合言葉あります！"></div>
  <div class="recommend">
    <span class="tw-movie-thumbnail-badge" data-status="live">LIVE</span>
    <span class="tw-movie-thumbnail-badge" data-status="live">LIVE</span>
    <span class="tw-movie-thumbnail-badge" data-status="live">LIVE</span>
    <span class="tw-movie-thumbnail-badge" data-status="live">LIVE</span>
  </div>
</body>
</html>`;

const REAL_PRIVATE_HTML = `<!doctype html>
<html lang="ja">
<head>
  <link rel="canonical" href="https://twitcasting.tv/c:koinoya_mai"/>
  <meta property="og:title" content="漏れてはいけない合言葉タイトル"/>
  <meta property="og:image" content="https://imagegw02.twitcasting.tv/secret.jpg"/>
  <title>合言葉配信 - ツイキャス</title>
</head>
<body data-is-onlive="true">
  <div class="tw-empty-state-text">このライブを見るには合言葉が必要です</div>
  <span class="tw-movie-thumbnail2-badge" data-status="live">LIVE</span>
  <div id="comment-list-app" data-broadcaster-id="c:koinoya_mai" data-movie-id="844799999"></div>
</body>
</html>`;

const MAINTENANCE_200_HTML = `<!doctype html>
<html lang="ja">
<head><title>メンテナンス中 - ツイキャス</title></head>
<body><h1>ただいまメンテナンス中です</h1></body>
</html>`;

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

// checkPrivateLive 本体を実 HTML フィクスチャ＋疑似 HTTP 応答で実行するヘルパ
async function withBrowserFixture(projectDir, fn) {
  const browserModPath = require.resolve(path.join(projectDir, "src", "core", "browser.js"));
  const tcModPath = require.resolve(path.join(projectDir, "src", "scrapers", "twitcasting.js"));
  const axios = require("axios");
  const env = {
    DISABLE_NOTIFICATIONS: "1",
    INTERNAL_API_TOKEN: "",
    TC_PRIVATE_CHECK_MS: "60000",
    TWITCASTING_CLIENT_ID: "dummy-id",
    TWITCASTING_CLIENT_SECRET: "dummy-secret",
  };
  const saved = {
    env: Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]])),
    browser: require.cache[browserModPath],
    tc: require.cache[tcModPath],
    get: axios.get,
    now: Date.now,
    setTimeout: global.setTimeout,
    document: global.document,
    log: console.log, warn: console.warn, error: console.error,
  };
  const ctx = {
    now: T0,
    logs: [],
    notifies: [],
    schedules: [],
    gotoCount: 0,
    closedCount: 0,
    reqActions: [],
    pageConfig: { status: 200, url: "https://twitcasting.tv/c:koinoya_mai", html: REAL_OFFLINE_HTML, throwErr: null, noResponse: false },
    api: () => ({ status: 200, data: { movies: [] } }),
  };
  const fakePage = {
    handlers: {},
    async setCacheEnabled() {},
    async setRequestInterception() {},
    on(ev, handler) { this.handlers[ev] = handler; },
    off(ev) { delete this.handlers[ev]; },
    async goto() {
      ctx.gotoCount++;
      if (this.handlers.request) {
        for (const type of ["document", "script", "image", "stylesheet", "font", "media"]) {
          this.handlers.request({
            resourceType: () => type,
            abort: () => ctx.reqActions.push(`abort:${type}`),
            continue: () => ctx.reqActions.push(`continue:${type}`),
          });
        }
      }
      if (ctx.pageConfig.throwErr) throw ctx.pageConfig.throwErr;
      if (ctx.pageConfig.noResponse) return null;
      return { status: () => ctx.pageConfig.status };
    },
    url: () => ctx.pageConfig.url,
    async evaluate(evalFn) {
      global.document = createDocumentFromHtml(ctx.pageConfig.html);
      try {
        return evalFn();
      } finally {
        if (saved.document === undefined) delete global.document; else global.document = saved.document;
      }
    },
    async close() { ctx.closedCount++; },
  };
  try {
    Object.assign(process.env, env);
    for (const k of ["log", "warn", "error"]) console[k] = (...a) => ctx.logs.push(a.map(String).join(" "));
    Date.now = () => ctx.now;
    global.setTimeout = (cb, ms, ...rest) => {
      if (ms === 2000) { cb(); return { unref() {} }; }
      return saved.setTimeout(cb, ms, ...rest);
    };
    axios.get = async () => ctx.api();
    require.cache[browserModPath] = {
      id: browserModPath,
      filename: browserModPath,
      loaded: true,
      exports: { getSharedBrowser: async () => ({ newPage: async () => fakePage }), closeSharedBrowser: async () => {} },
    };
    delete require.cache[tcModPath];
    ctx.tc = require(tcModPath);
    ctx.tc.sendNotify = async (screenId, movieId, title, body, image = null, sourceAt = null) => {
      ctx.notifies.push({ screenId, movieId, title, body, image, sourceAt });
    };
    ctx.tc.syncEventToSchedule = async (screenId, movieId, title, thumbnailUrl) => {
      ctx.schedules.push({ screenId, movieId, title, thumbnailUrl });
    };
    await fn(ctx);
  } finally {
    axios.get = saved.get;
    Date.now = saved.now;
    global.setTimeout = saved.setTimeout;
    if (saved.document === undefined) delete global.document; else global.document = saved.document;
    console.log = saved.log; console.warn = saved.warn; console.error = saved.error;
    for (const [k, v] of Object.entries(saved.env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    if (saved.browser) require.cache[browserModPath] = saved.browser; else delete require.cache[browserModPath];
    if (saved.tc) require.cache[tcModPath] = saved.tc; else delete require.cache[tcModPath];
  }
  return ctx;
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
      noteBrowserUnknownLog,
      BROWSER_CHECK_MIN_BACKOFF_MS,
      BROWSER_CHECK_BACKOFF_MAX_MS,
      BROWSER_ERROR_LOG_INTERVAL_MS,
      BROWSER_TITLE_MAX_LEN,
    } = tc._test;

    // --- 1. DOM スナップショット解析・URL/タイトル/サムネイル/ユーザー照合 ---
    {
      ok("movie ID: 遷移先 URL から正の数字 ID を対象ユーザー一致で取得できる（NB5）",
        extractMovieIdFromUrl("https://twitcasting.tv/c:koinoya_mai/movie/840060541?foo=1", "c:koinoya_mai") === "840060541"
        && extractMovieIdFromUrl("https://en.twitcasting.tv/c:Koinoya_Mai/movie/840060541/", "c:koinoya_mai") === "840060541"
        && extractMovieIdFromUrl("https://twitcasting.tv/other_user/movie/840060541", "c:koinoya_mai") === null);
      ok("movie ID: 0・数字以外・欠落・外部ホストは拒否する",
        extractMovieIdFromUrl("https://twitcasting.tv/c:koinoya_mai/movie/0") === null
        && extractMovieIdFromUrl("https://twitcasting.tv/c:koinoya_mai/movie/latest") === null
        && extractMovieIdFromUrl("https://twitcasting.tv/c:koinoya_mai/movie/abc") === null
        && extractMovieIdFromUrl("https://twitcasting.tv/c:koinoya_mai/movie/123abc") === null
        && extractMovieIdFromUrl("https://twitcasting.tv/c:koinoya_mai") === null
        && extractMovieIdFromUrl("https://evil.example/c:koinoya_mai/movie/840060541") === null
        && extractMovieIdFromUrl("https://evil-twitcasting.tv/c:koinoya_mai/movie/840060541") === null
        && extractMovieIdFromUrl("//evil.example/c:koinoya_mai/movie/840060541") === null);

      const fromDomMovieId = parseBrowserSnapshot({
        screenId: "c:suganostaff",
        isOnLive: true,
        hasPublicPlayer: true,
        domMovieId: "844722485",
        broadcasterId: "c:suganostaff",
        pageUrl: "https://twitcasting.tv/c:suganostaff",
        canonicalUrl: "https://twitcasting.tv/c:suganostaff",
        ogTitle: "実ページDOM公開配信",
      });
      ok("B1: URL/canonical に ID が無くても data-is-onlive=true + 公開プレイヤー + data-movie-id で public になる",
        fromDomMovieId.status === "public" && fromDomMovieId.movieId === "844722485" && fromDomMovieId.title === "実ページDOM公開配信",
        JSON.stringify(fromDomMovieId));

      const wrongOwner = parseBrowserSnapshot({
        screenId: "c:koinoya_mai",
        isOnLive: true,
        hasPublicPlayer: true,
        domMovieId: "844722485",
        broadcasterId: "c:suganostaff",
        pageUrl: "https://twitcasting.tv/c:suganostaff",
      });
      ok("NB5: 別ユーザーのページ／data-broadcaster-id 不一致は unknown で拒否する",
        wrongOwner.status === "unknown" && wrongOwner.reason === "unexpected_page_or_user",
        JSON.stringify(wrongOwner));

      const wrongDomOwner = parseBrowserSnapshot({
        screenId: "c:koinoya_mai",
        isOnLive: true,
        hasPublicPlayer: true,
        domMovieId: "844722485",
        domMovieOwnerId: "other_user",
        broadcasterId: "c:koinoya_mai",
        pageUrl: "https://twitcasting.tv/c:koinoya_mai",
      });
      ok("NB5: data-movie-id 要素の所有者が別ユーザーならその ID を使わず unknown にする",
        wrongDomOwner.status === "unknown" && wrongDomOwner.reason === "missing_or_invalid_movie_id",
        JSON.stringify(wrongDomOwner));

      const fromCanonical = parseBrowserSnapshot({
        screenId: "c:koinoya_mai",
        isOnLive: true,
        hasPublicPlayer: true,
        pageUrl: "https://twitcasting.tv/c:koinoya_mai/movie/latest",
        canonicalUrl: "https://twitcasting.tv/c:koinoya_mai/movie/9001001",
        ogTitle: "canonicalフォールバック",
      });
      ok("movie ID: data-movie-id が無い場合は canonical へフォールバックする",
        fromCanonical.status === "public" && fromCanonical.movieId === "9001001" && fromCanonical.title === "canonicalフォールバック",
        JSON.stringify(fromCanonical));

      const fromOgUrl = parseBrowserSnapshot({
        screenId: "c:koinoya_mai",
        isOnLive: true,
        hasPublicPlayer: true,
        pageUrl: "https://twitcasting.tv/c:koinoya_mai",
        canonicalUrl: "https://twitcasting.tv/c:koinoya_mai",
        ogUrl: "https://twitcasting.tv/c:koinoya_mai/movie/9001002",
        headingTitle: "見出しタイトル",
      });
      ok("movie ID: og:url フォールバックとタイトル見出しフォールバックが効く",
        fromOgUrl.status === "public" && fromOgUrl.movieId === "9001002" && fromOgUrl.title === "見出しタイトル",
        JSON.stringify(fromOgUrl));

      const fromDocTitle = parseBrowserSnapshot({
        screenId: "c:koinoya_mai",
        isOnLive: true,
        hasPublicPlayer: true,
        domMovieId: "9001003",
        pageUrl: "https://twitcasting.tv/c:koinoya_mai",
        docTitle: "雑談枠💗 - ツイキャス",
      });
      ok("タイトル: document.title からサイト名サフィックスを除いて取得できる",
        fromDocTitle.status === "public" && fromDocTitle.title === "雑談枠💗",
        JSON.stringify(fromDocTitle));

      const fallbackTitle = parseBrowserSnapshot({
        screenId: "c:koinoya_mai",
        isOnLive: true,
        hasPublicPlayer: true,
        domMovieId: "9001004",
        pageUrl: "https://twitcasting.tv/c:koinoya_mai",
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
        screenId: "c:koinoya_mai",
        isPrivate: true,
        isLiveBadge: true,
        isOnLive: true,
        hasPublicPlayer: true,
        domMovieId: "840060541",
        pageUrl: "https://twitcasting.tv/c:koinoya_mai",
        ogTitle: "秘密のタイトル",
        ogImage: "https://imagegw02.twitcasting.tv/secret.jpg",
      });
      ok("合言葉判定が公開判定に優先し、タイトル・ID・サムネイルを含めない",
        privPriority.status === "private" && !("title" in privPriority) && !("movieId" in privPriority) && !("thumbnailUrl" in privPriority),
        JSON.stringify(privPriority));

      // NB1: 合言葉文言を見逃しても、empty-state / password / scope / 公開プレイヤー不在では public にしない
      const nb1Empty = parseBrowserSnapshot({
        screenId: "c:koinoya_mai", isOnLive: true, hasPublicPlayer: true, hasEmptyState: true,
        domMovieId: "840060541", pageUrl: "https://twitcasting.tv/c:koinoya_mai", ogTitle: "秘密タイトル",
      });
      const nb1Pwd = parseBrowserSnapshot({
        screenId: "c:koinoya_mai", isOnLive: true, hasPublicPlayer: true, hasPasswordGate: true,
        domMovieId: "840060541", pageUrl: "https://twitcasting.tv/c:koinoya_mai", ogTitle: "秘密タイトル",
      });
      const nb1Scope = parseBrowserSnapshot({
        screenId: "c:koinoya_mai", isOnLive: true, hasPublicPlayer: true, scopeText: "グループ限定",
        domMovieId: "840060541", pageUrl: "https://twitcasting.tv/c:koinoya_mai", ogTitle: "秘密タイトル",
      });
      const nb1NoPlayer = parseBrowserSnapshot({
        screenId: "c:koinoya_mai", isOnLive: true, hasPublicPlayer: false,
        domMovieId: "840060541", pageUrl: "https://twitcasting.tv/c:koinoya_mai", ogTitle: "秘密タイトル",
      });
      ok("NB1: 合言葉文言が無くても限定ゲートや公開プレイヤー不在では public にせず unknown（情報漏れ防止）",
        nb1Empty.status === "unknown" && nb1Pwd.status === "unknown"
        && nb1Scope.status === "unknown" && nb1NoPlayer.status === "unknown",
        JSON.stringify({ nb1Empty, nb1Pwd, nb1Scope, nb1NoPlayer }));

      // B2: offline は対象ユーザー + data-is-onlive="false" の積極確認時のみ。欠落時は unknown
      const offlineConfirmed = parseBrowserSnapshot({
        screenId: "c:koinoya_mai", isOnLive: false, isLiveBadge: false,
        broadcasterId: "c:koinoya_mai", pageUrl: "https://twitcasting.tv/c:koinoya_mai",
      });
      const missingOnLive = parseBrowserSnapshot({
        screenId: "c:koinoya_mai", isOnLive: null, isLiveBadge: false,
        pageUrl: "https://twitcasting.tv/c:koinoya_mai",
      });
      const offlineWrongUser = parseBrowserSnapshot({
        screenId: "c:koinoya_mai", isOnLive: false, isLiveBadge: false,
        broadcasterId: "other_user", pageUrl: "https://twitcasting.tv/other_user",
      });
      ok("B2: 対象ユーザーかつ data-is-onlive=false のみ offline、欠落や別ユーザーは unknown",
        offlineConfirmed.status === "offline"
        && missingOnLive.status === "unknown" && missingOnLive.reason === "missing_onlive_state"
        && offlineWrongUser.status === "unknown" && offlineWrongUser.reason === "unexpected_page_or_user",
        JSON.stringify({ offlineConfirmed, missingOnLive, offlineWrongUser }));
    }

    // --- 2. 実 HTML フィクスチャで checkPrivateLive 本体を検証（B1 / B2 / NB1 / NB5） ---
    {
      const r = {};
      await withBrowserFixture(projectDir, async (f) => {
        // B1: 実公開ライブ HTML（バッジなし・URL/canonical に ID なし）→ public 検知
        f.pageConfig = { status: 200, url: "https://twitcasting.tv/c:suganostaff", html: REAL_LIVE_PUBLIC_HTML };
        r.liveRes = await f.tc.checkPrivateLive("c:suganostaff");
        r.reqActions = [...f.reqActions];
        r.closedAfterLive = f.closedCount;

        // B1/B2: 実オフライン HTML（他配信の .tw-movie-thumbnail-badge[data-status="live"] 4件＋pin-messageに「合言葉」＋data-movie-id="0"）→ offline
        f.pageConfig = { status: 200, url: "https://twitcasting.tv/c:koinoya_mai", html: REAL_OFFLINE_HTML };
        r.offRes = await f.tc.checkPrivateLive("c:koinoya_mai");

        // Private HTML → private（タイトル・ID なし）
        f.pageConfig = { status: 200, url: "https://twitcasting.tv/c:koinoya_mai/movie/latest", html: REAL_PRIVATE_HTML };
        r.privRes = await f.tc.checkPrivateLive("c:koinoya_mai");

        // NB1: 英語化などで「合言葉」文言が無くても password input / empty-state があれば unknown（public 漏れ防止）
        const missedPrivateHtml = REAL_LIVE_PUBLIC_HTML.replace(
          '<div id="player"></div>',
          '<div class="tw-empty-state-text">Enter secret word</div><input type="password" name="password">'
        );
        f.pageConfig = { status: 200, url: "https://twitcasting.tv/c:suganostaff", html: missedPrivateHtml };
        r.missedPrivRes = await f.tc.checkPrivateLive("c:suganostaff");

        // B2: メンテ画面（HTTP 200・data-is-onlive なし）→ unknown（offline にしない）
        f.pageConfig = { status: 200, url: "https://twitcasting.tv/c:koinoya_mai", html: MAINTENANCE_200_HTML };
        r.maintRes = await f.tc.checkPrivateLive("c:koinoya_mai");

        // NB5: 別ユーザーの公開ライブ HTML を対象ユーザーで開いた扱い → unknown
        f.pageConfig = { status: 200, url: "https://twitcasting.tv/c:suganostaff", html: REAL_LIVE_PUBLIC_HTML };
        r.otherRes = await f.tc.checkPrivateLive("c:koinoya_mai");

        // B2: HTTP 503 / 429 応答は例外として投げ、リトライせずページを閉じる
        r.httpErrors = [];
        for (const code of [503, 429]) {
          const beforeGoto = f.gotoCount;
          const beforeClose = f.closedCount;
          f.pageConfig = { status: code, url: "https://twitcasting.tv/c:koinoya_mai", html: MAINTENANCE_200_HTML };
          let caught = null;
          try { await f.tc.checkPrivateLive("c:koinoya_mai"); } catch (e) { caught = e; }
          r.httpErrors.push({ code, caught, gotos: f.gotoCount - beforeGoto, closes: f.closedCount - beforeClose });
        }

        // 一過性ネットワーク例外でもリトライしない
        const beforeGotoNet = f.gotoCount;
        const beforeCloseNet = f.closedCount;
        f.pageConfig = { status: 200, url: "https://twitcasting.tv/c:koinoya_mai", html: REAL_OFFLINE_HTML, throwErr: Object.assign(new Error("net::ERR_CONNECTION_RESET ECONNRESET"), { code: "ECONNRESET" }) };
        r.netThrew = false;
        try { await f.tc.checkPrivateLive("c:koinoya_mai"); } catch { r.netThrew = true; }
        r.netGotos = f.gotoCount - beforeGotoNet;
        r.netCloses = f.closedCount - beforeCloseNet;
      });

      ok("実HTMLフィクスチャ(B1): 公開ライブ実ページ（バッジなし・URLにIDなし）を public として検知できる",
        r.liveRes.status === "public"
        && r.liveRes.movieId === "844722485"
        && r.liveRes.title === "12/31（木）朝刊チェック：大晦日！2026年"
        && r.liveRes.thumbnailUrl === "https://imagegw03.twitcasting.tv/image3/image.twitcasting.tv/image159_1/35/71/32597135-2.jpg"
        && r.reqActions.includes("continue:document") && r.reqActions.includes("continue:script")
        && r.reqActions.includes("abort:image") && r.reqActions.includes("abort:stylesheet")
        && r.reqActions.includes("abort:font") && r.reqActions.includes("abort:media")
        && r.closedAfterLive === 1,
        JSON.stringify(r.liveRes));
      ok("実HTMLフィクスチャ(B1/B2): オフライン実ページ（他配信liveバッジ4件・data-movie-id=0・pin合言葉）を誤検知せず offline にする",
        r.offRes.status === "offline", JSON.stringify(r.offRes));
      ok("実HTMLフィクスチャ: 合言葉ライブ HTML は private を返しタイトル・ID を含めない",
        r.privRes.status === "private" && !("title" in r.privRes) && !("movieId" in r.privRes),
        JSON.stringify(r.privRes));
      ok("実HTMLフィクスチャ(NB1): 合言葉文言を見逃した限定配信 HTML を public にせず unknown にする",
        r.missedPrivRes.status === "unknown" && r.missedPrivRes.reason === "restricted_or_private_live",
        JSON.stringify(r.missedPrivRes));
      ok("実HTMLフィクスチャ(B2): メンテ画面（HTTP 200・data-is-onlive なし）は offline ではなく unknown にする",
        r.maintRes.status === "unknown", JSON.stringify(r.maintRes));
      ok("実HTMLフィクスチャ(NB5): 別ユーザーの実ページへ遷移した場合は unknown として拒否する",
        r.otherRes.status === "unknown" && r.otherRes.reason === "unexpected_page_or_user",
        JSON.stringify(r.otherRes));
      for (const e of r.httpErrors) {
        ok(`B2: page.goto が HTTP ${e.code} を返したら失敗例外を投げ、高速リトライせずページを閉じる`,
          Boolean(e.caught) && e.caught.status === e.code && e.gotos === 1 && e.closes === 1,
          e.caught ? e.caught.message : "did not throw");
      }
      ok("checkPrivateLive 本体は一過性ネットワークエラーでも高速リトライせず 1 回で終了しページを閉じる",
        r.netThrew && r.netGotos === 1 && r.netCloses === 1);
    }

    // --- 3. B2 レビュー指摘の 2 シナリオ結合（API 復旧後に二重通知しない＋503バックオフ） ---
    {
      // シナリオ 1: API で通知 → 401 ＋ 実ページ相当（ライブ中・バッジなし） → API 復旧、同じ ID → 通知 1 回
      let preservedId, s1Notifies;
      await withBrowserFixture(projectDir, async (f) => {
        f.api = apiLive("844722485", "公開ライブ");
        await f.tc.checkLiveStatus("c:suganostaff");

        f.api = httpStatus(401);
        f.pageConfig = { status: 200, url: "https://twitcasting.tv/c:suganostaff", html: REAL_LIVE_PUBLIC_HTML };
        f.now += 5000;
        await f.tc.checkLiveStatus("c:suganostaff"); // 実公開ページを public(844722485) と判定し同一 ID 保持

        // さらに data-is-onlive 欠落の 200 メンテ画面でも状態保持
        f.pageConfig = { status: 200, url: "https://twitcasting.tv/c:suganostaff", html: MAINTENANCE_200_HTML };
        f.now += 60_000;
        await f.tc.checkLiveStatus("c:suganostaff");
        preservedId = f.tc._test.getLastLiveStatus("c:suganostaff");

        f.api = apiLive("844722485", "公開ライブ");
        f.now += 15 * 60 * 1000;
        await f.tc.checkLiveStatus("c:suganostaff");
        s1Notifies = f.notifies.length;
      });
      ok("B2 シナリオ1: API 通知 → 401＋実公開ページ／メンテ画面 → API 復旧（同 ID）で二重通知しない",
        preservedId === "844722485" && s1Notifies === 1,
        JSON.stringify({ preservedId, notifies: s1Notifies }));

      // シナリオ 2: API で通知 → API もページも 503 → 60秒後はバックオフで叩かない → API 復旧（同 ID）→ 通知 1 回
      let stateAfter503, gotoAfterFirst503, gotoDuringBackoff, s2Notifies;
      await withBrowserFixture(projectDir, async (f) => {
        f.api = apiLive("844722485", "公開ライブ");
        await f.tc.checkLiveStatus("c:suganostaff");

        f.api = httpStatus(503);
        f.pageConfig = { status: 503, url: "https://twitcasting.tv/c:suganostaff", html: MAINTENANCE_200_HTML };
        f.now += 5000;
        await f.tc.checkLiveStatus("c:suganostaff"); // 1回目 503 → バックオフ 120s、状態保持
        gotoAfterFirst503 = f.gotoCount;
        stateAfter503 = f.tc._test.getLastLiveStatus("c:suganostaff");

        // 60 秒後: 503 バックオフ中（120s 未満）なのでページを叩かない
        f.now += 60_000;
        await f.tc.checkLiveStatus("c:suganostaff");
        gotoDuringBackoff = f.gotoCount;

        // API 復旧（同じ ID）
        f.api = apiLive("844722485", "公開ライブ");
        f.now += 15 * 60 * 1000;
        await f.tc.checkLiveStatus("c:suganostaff");
        s2Notifies = f.notifies.length;
      });
      ok("B2 シナリオ2: API 通知 → API もページも 503 → バックオフ動作＆状態保持 → API 復旧（同 ID）で二重通知しない",
        stateAfter503 === "844722485" && gotoAfterFirst503 === 1 && gotoDuringBackoff === 1 && s2Notifies === 1,
        JSON.stringify({ stateAfter503, gotoAfterFirst503, gotoDuringBackoff, notifies: s2Notifies }));
    }

    // --- 4. API 失敗中に公開ライブを検知して 1 回だけ通知し、既存経路を使う ---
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

    // --- 5. API 復旧後の重複防止（型違い含む）と別 ID 通知・API 正常時の競合回避 ---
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

    // --- 6. 逆方向（API 数値 ID 検知 → API 失敗 → ブラウザ文字列 ID）でも再通知しない ---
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

    // --- 7. 合言葉ライブ（タイトル漏れなし）と private <-> public 遷移・NB3 キャッシュ検証 ---
    {
      const h = await withScraper(projectDir, {}, async (h) => {
        h.api = httpStatus(401);
        h.browser = async () => parseBrowserSnapshot({
          screenId: "s",
          isPrivate: true,
          isLiveBadge: true,
          isOnLive: true,
          hasPublicPlayer: true,
          domMovieId: "999001",
          pageUrl: "https://twitcasting.tv/s",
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

      // 古い private キャッシュが API 公開ライブ経由で誤発火しない
      const hCache = await withScraper(projectDir, {}, async (h) => {
        h.api = apiNoLive;
        h.browser = async () => ({ status: "private" });
        await h.tc.checkLiveStatus("s");

        h.api = apiLive("999010", "公開配信");
        h.now += 10_000;
        await h.tc.checkLiveStatus("s");

        h.api = apiNoLive;
        h.now += 5000;
        await h.tc.checkLiveStatus("s");
      });
      ok("API が公開ライブを確定したあとの終了で、古い private キャッシュが再通知されない",
        hCache.notifies.map((n) => n.movieId).join(",") === "private,999010",
        JSON.stringify(hCache.notifies.map((n) => n.movieId)));

      // NB3-1: private 中・API 正常・ブラウザ失敗時は lastLiveStatus を消さず、復旧後も private 重複通知しない
      const hNb3Priv = await withScraper(projectDir, {}, async (h) => {
        h.api = apiNoLive;
        h.browser = async () => ({ status: "private" });
        await h.tc.checkLiveStatus("s"); // private 通知 (1件目)

        h.browser = async () => { throw new Error("browser-crash"); };
        h.now += 60_000;
        await h.tc.checkLiveStatus("s"); // ブラウザ失敗 → private を保持すること
        h.duringFail = h.tc._test.getLastLiveStatus("s");

        h.browser = async () => ({ status: "private" });
        h.now += 120_000; // バックオフ明け
        await h.tc.checkLiveStatus("s"); // 復帰しても重複通知しないこと
      });
      ok("NB3: private 中・API 正常・ブラウザ失敗でも private 状態を保持し、復旧後に重複通知しない",
        hNb3Priv.duringFail === "private" && hNb3Priv.notifies.length === 1,
        JSON.stringify({ duringFail: hNb3Priv.duringFail, notifies: hNb3Priv.notifies.length }));

      // NB3-2: API 正常時にキャッシュされた public は、直後の API 失敗時にキャッシュ再利用で通知しない（新規実行で通知）
      const hNb3PubCache = await withScraper(projectDir, {}, async (h) => {
        h.api = apiNoLive;
        h.browser = async () => ({ status: "public", movieId: "888001", title: "API正常時キャッシュ" });
        await h.tc.checkLiveStatus("s"); // API 正常なので通知しない（キャッシュには public が入る）
        h.afterNormal = h.notifies.length;

        h.api = httpStatus(401);
        h.now += 10_000; // 60秒未満 → キャッシュ再利用 (browserRan === false)
        await h.tc.checkLiveStatus("s");
        h.afterCachedFail = h.notifies.length;
        h.callsAtCache = h.browserCalls;

        h.now += 50_000; // 合計 60 秒経過 → 新規ブラウザ実行 (browserRan === true)
        await h.tc.checkLiveStatus("s");
        h.afterFreshFail = h.notifies.length;
      });
      ok("NB3: API 正常時にキャッシュされた public では API 失敗直後のキャッシュ再利用で通知せず、次回新規実行で通知する",
        hNb3PubCache.afterNormal === 0 && hNb3PubCache.callsAtCache === 1
        && hNb3PubCache.afterCachedFail === 0 && hNb3PubCache.afterFreshFail === 1,
        JSON.stringify({
          afterNormal: hNb3PubCache.afterNormal,
          callsAtCache: hNb3PubCache.callsAtCache,
          afterCachedFail: hNb3PubCache.afterCachedFail,
          afterFreshFail: hNb3PubCache.afterFreshFail,
        }));
    }

    // --- 8. 終了判定: 新規 offline でクリア、キャッシュ再利用・失敗・ID 不明ではクリアしない＋NB4抑制 ---
    {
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

      const h2 = await withScraper(projectDir, {}, async (h) => {
        h.api = apiNoLive;
        h.browser = async () => ({ status: "offline" });
        await h.tc.checkLiveStatus("s");
        h.api = apiLive("5010", "配信中");
        h.now += 10_000;
        await h.tc.checkLiveStatus("s");
        h.api = httpStatus(503);
        h.now += 10_000;
        await h.tc.checkLiveStatus("s");
        h.duringCache = h.tc._test.getLastLiveStatus("s");
        h.api = apiLive("5010", "配信中");
        h.now += 60_000;
        await h.tc.checkLiveStatus("s");
      });
      ok("間引きキャッシュの offline 再利用では lastLiveStatus をクリアせず、API 復旧後も重複通知しない",
        h2.duringCache === "5010" && h2.browserCalls === 1 && h2.notifies.length === 1,
        JSON.stringify({ duringCache: h2.duringCache, browserCalls: h2.browserCalls, notifies: h2.notifies.length }));

      const h2b = await withScraper(projectDir, {}, async (h) => {
        h.api = httpStatus(401);
        h.browser = async () => ({ status: "offline" });
        await h.tc.checkLiveStatus("s");
        h.now += 5000;
        await h.tc.checkLiveStatus("s");
        h.now += 5000;
        await h.tc.checkLiveStatus("s");
      });
      ok("API 失敗中のキャッシュ再利用 offline では終了判定（Offline クリア）を毎ループ実行しない",
        h2b.browserCalls === 1 && h2b.count(/Polling Result: .*Offline/) === 1,
        JSON.stringify({ browserCalls: h2b.browserCalls, offlineLogs: h2b.count(/Polling Result: .*Offline/) }));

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

      // NB4: unknown 警告は同一原因で 1 時間抑制され、原因変化・1 時間経過で出力される
      const h4 = await withScraper(projectDir, {}, async (h) => {
        h.api = httpStatus(401);
        h.browser = async () => ({ status: "public", movieId: "abc", title: "壊れたID" });
        await h.tc.checkLiveStatus("s"); // 1回目ログ
        h.browser = async () => ({ status: "unknown", reason: "missing_or_invalid_movie_id", pageUrl: "https://twitcasting.tv/s/movie/latest" });
        h.now += 60_000;
        await h.tc.checkLiveStatus("s"); // 同原因 → 抑制
        h.now += 60_000;
        await h.tc.checkLiveStatus("s"); // 同原因 → 抑制
        h.logsWithinHour = h.count(/browser check returned unknown/);
        h.now += BROWSER_ERROR_LOG_INTERVAL_MS;
        await h.tc.checkLiveStatus("s"); // 1時間経過 → suppressed 2 logs 付きで出力
      });
      ok("NB4: unknown（ID 不正・欠落等）では公開通知せず、同原因の警告は 1 時間抑制しサマリを出す",
        h4.notifies.length === 0 && h4.logsWithinHour === 1
        && h4.count(/browser check returned unknown/) === 2
        && /suppressed 2 logs/.test(h4.last(/browser check returned unknown/)),
        JSON.stringify({ notifies: h4.notifies.length, withinHour: h4.logsWithinHour, last: h4.last(/browser check returned unknown/) }));

      const uState = new Map();
      const u1 = noteBrowserUnknownLog("s", "r1", T0, uState);
      const u2 = noteBrowserUnknownLog("s", "r1", T0 + 60_000, uState);
      const u3 = noteBrowserUnknownLog("s", "r2", T0 + 120_000, uState);
      noteBrowserUnknownLog("s", null, T0 + 180_000, uState);
      ok("NB4: unknown 警告は原因変化で出力し、通常復帰でリセットされる",
        u1.shouldLog === true && u2.shouldLog === false && u3.shouldLog === true && u3.suppressedForLog === 1 && uState.size === 0);
    }

    // --- 9. ブラウザチェック失敗時のバックオフ・ログ抑制・NB2・高速リトライ禁止 ---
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

      const errs = [];
      let recs = 0;
      const h = await withScraper(projectDir, {}, async (h) => {
        h.api = apiNoLive;
        h.browser = async () => { throw new Error("browser-timeout"); };
        h.tc.startWatcher("s", WATCH_INTERVAL_MS, (m) => errs.push(m), () => { recs++; });
        await h.flush();
        h.c1 = h.browserCalls;
        await h.tick(60_000); h.c60 = h.browserCalls;
        await h.tick(59_999); h.c119 = h.browserCalls;
        await h.tick(1); h.c120 = h.browserCalls;
        await h.tick(239_999); h.c359 = h.browserCalls;
        await h.tick(1); h.c360 = h.browserCalls;
        await h.tick(299_999); h.c659 = h.browserCalls;
        h.browser = async () => ({ status: "offline" });
        await h.tick(1); h.c660 = h.browserCalls;
        await h.tick(59_999); h.cResetBefore = h.browserCalls;
        await h.tick(1); h.cResetAt60 = h.browserCalls;
      });
      ok("結合: ブラウザ失敗時は 120→240→300 秒へ伸び、成功で 60 秒へリセットされる",
        h.c1 === 1 && h.c60 === 1 && h.c119 === 1 && h.c120 === 2 && h.c359 === 2
        && h.c360 === 3 && h.c659 === 3 && h.c660 === 4 && h.cResetBefore === 4 && h.cResetAt60 === 5);
      ok("結合: 失敗継続中は onError/ログが初回のみに抑制され、監視ループも止まらず復帰する",
        errs.length === 1 && /browser-timeout/.test(errs[0]) && h.count(/browser check failed/) === 1
        && h.count(/browser check recovered.*suppressed 2 logs/) === 1 && recs >= 1
        && h.timers.length === 1 && h.rejections.length === 0,
        JSON.stringify({ errs, recs, timers: h.timers.length, rejections: h.rejections.length }));

      // NB2: ブラウザ失敗後に API 正常で公開ライブが確定したら監視表示（onRecovery）が復旧する
      let nb2Errs = 0, nb2Recs = 0;
      await withScraper(projectDir, {}, async (h) => {
        h.api = apiNoLive;
        h.browser = async () => { throw new Error("browser-down"); };
        h.tc.startWatcher("s", WATCH_INTERVAL_MS, () => { nb2Errs++; }, () => { nb2Recs++; });
        await h.flush(); // ブラウザ失敗 (nb2Errs=1, nb2Recs=0)
        h.api = apiLive("700100", "長時間公開ライブ");
        await h.tick(5000); // API 正常で公開ライブ確認 → onRecovery が呼ばれる
      });
      ok("NB2: ブラウザ失敗後でも API 正常で公開ライブを確認できたら監視表示（onRecovery）が復旧する",
        nb2Errs === 1 && nb2Recs === 1, JSON.stringify({ nb2Errs, nb2Recs }));

      // 静的確認: checkPrivateLive 内に retryAsync による高速リトライが残っておらず、誤検知セレクタ .tw-movie-thumbnail-badge を使っていない
      const src = fs.readFileSync(tcPath, "utf8");
      const checkPrivateBody = src.slice(src.indexOf("async function checkPrivateLive"), src.indexOf("function startWatcher"));
      ok("checkPrivateLive は retryAsync（高速リトライ）を使わず、.tw-movie-thumbnail-badge へ広げていない",
        checkPrivateBody.includes("page.goto")
        && !/retryAsync\s*\(/.test(checkPrivateBody)
        && !/querySelector(?:All)?\([^)]*tw-movie-thumbnail-badge/.test(checkPrivateBody));
    }

    // --- 10. API バックオフ中（API 未呼出の回）でもブラウザ公開つなぎ検知が動く ---
    {
      const h = await withScraper(projectDir, {}, async (h) => {
        h.api = httpStatus(401);
        h.browser = async () => ({ status: "offline" });
        await h.tc.checkLiveStatus("s");
        h.now += 10_000; await h.tc.checkLiveStatus("s");
        h.now += 20_000; await h.tc.checkLiveStatus("s");
        h.now += 40_000; await h.tc.checkLiveStatus("s");
        h.apiCallsBefore = h.apiCalls;

        h.browser = async () => ({ status: "public", movieId: "606060", title: "バックオフ中検知" });
        h.now += 60_000;
        h.detected = await h.tc.checkLiveStatus("s");
        h.apiCallsAfter = h.apiCalls;
      });
      ok("API バックオフ中（API 未呼出）でもブラウザ新規実行で公開ライブを検知して通知する",
        h.apiCallsBefore === h.apiCallsAfter && h.detected === "606060" && h.notifies.length === 1 && h.notifies[0].movieId === "606060",
        JSON.stringify({ before: h.apiCallsBefore, after: h.apiCallsAfter, detected: h.detected, notifies: h.notifies }));
    }
  },
};
