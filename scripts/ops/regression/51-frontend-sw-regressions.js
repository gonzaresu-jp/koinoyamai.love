"use strict";

/**
 * 回帰テスト [51]: フロントエンド / Service Worker の回帰確認
 *
 * - render-pages: 外部本文に含まれる {{...}} をテンプレートと誤認しない（EDGE-06）
 * - render-pages: 不正な {{dl:…}}・閉じられていない <!--dl-if:…-->・プレースホルダ重複を拒否する（N1）
 * - Service Worker: 同時 Push の両方表示、60 秒窓の内容ベース重複排除（N2）
 * - Service Worker: 画像キャッシュの cache.put 失敗・206 部分応答で 503 にしない（EDGE-07）
 * - Service Worker: オフライン案内・通知タップで開く URL（#344）
 * - archive.js: 「さらに読み込む」での重複・条件クリアの戻し忘れ（#343）
 * - archive.js: 外部由来 URL（javascript: 等）のフォールバックとクエリ付与（BUG-10）
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { pathToFileURL } = require("url");

function fakeResponse(status) {
  return {
    status,
    ok: status >= 200 && status < 300,
    clone() { return fakeResponse(status); },
  };
}

function createSwSandbox(projectDir, { cache, fetchImpl } = {}) {
  const listeners = {};
  const shown = [];
  const opened = [];
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    URLSearchParams,
    Response: class FakeResponse {
      constructor(body, init = {}) {
        this.body = body;
        this.status = init.status ?? 200;
        this.statusText = init.statusText ?? "";
        this.ok = this.status >= 200 && this.status < 300;
      }
    },
    fetch: fetchImpl || (async () => fakeResponse(503)),
    caches: {
      open: async () => cache || { match: async () => undefined, put: async () => {} },
      keys: async () => [],
      delete: async () => true,
    },
    setTimeout,
    clearTimeout,
    __now: 1000000,
  };
  sandbox.self = {
    location: { origin: "https://koinoyamai.love" },
    navigator: { userAgent: "Mozilla/5.0" },
    clients: {
      matchAll: async () => [],
      openWindow: async (url) => { opened.push(url); },
      claim: async () => {},
    },
    registration: {
      showNotification: async (title, options) => { shown.push({ title, options }); },
      navigationPreload: { enable: async () => {} },
    },
    skipWaiting: async () => {},
    addEventListener: (type, fn) => { (listeners[type] || (listeners[type] = [])).push(fn); },
  };
  vm.createContext(sandbox);
  vm.runInContext("Date.now = () => globalThis.__now;", sandbox);
  vm.runInContext(
    fs.readFileSync(path.join(projectDir, "webui", "service-worker.js"), "utf8"),
    sandbox
  );
  return { sandbox, listeners, shown, opened };
}

function firePush(env, payload) {
  const waits = [];
  const event = {
    data: { json: () => payload, text: async () => JSON.stringify(payload) },
    waitUntil: (p) => { waits.push(p); },
  };
  env.listeners.push[0](event);
  return Promise.all(waits);
}

async function fireFetch(env, request) {
  let responded = null;
  const waits = [];
  const event = {
    request,
    respondWith: (p) => { responded = p; },
    waitUntil: (p) => { waits.push(p); },
    preloadResponse: undefined,
  };
  env.listeners.fetch[0](event);
  const response = responded ? await responded : null;
  await Promise.all(waits);
  return response;
}

async function clickNotification(env, url) {
  const waits = [];
  env.listeners.notificationclick[0]({
    notification: { data: { url }, close() {} },
    waitUntil: (p) => { waits.push(p); },
  });
  await Promise.all(waits);
  return env.opened;
}

function loadArchiveInSandbox(projectDir, { search, fetchHandler }) {
  const elements = new Map();
  const makeEl = (id) => ({
    id,
    value: "",
    textContent: "",
    innerHTML: "",
    hidden: false,
    disabled: false,
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    style: { setProperty() {} },
    listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; },
    removeEventListener() {},
    appendChild() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { top: 0 }; },
    setAttribute() {},
  });
  for (const id of [
    "ar-form", "ar-q", "ar-author", "ar-author-wrap", "ar-kind", "ar-kind-wrap",
    "ar-mode", "ar-category", "ar-sort", "ar-sort-hits", "ar-clear", "ar-clear-wrap",
    "ar-results", "ar-status", "ar-pager", "ar-load-more", "ar-load-more-wrap",
  ]) {
    elements.set(id, makeEl(id));
  }
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    document: {
      readyState: "complete",
      getElementById: (id) => elements.get(id) || null,
      createElement: (tag) => makeEl(tag),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      documentElement: { classList: { add() {}, remove() {}, toggle() {} } },
      body: { classList: { add() {}, remove() {}, toggle() {} }, appendChild() {} },
    },
    location: { search, pathname: "/archive/", href: "https://koinoyamai.love/archive/" + search },
    history: { pushState() {} },
    URL,
    URLSearchParams,
    CSS: { escape: (s) => String(s) },
    AbortController,
    fetch: fetchHandler,
    IntersectionObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    requestAnimationFrame: (fn) => fn && fn(),
    setTimeout,
    clearTimeout,
    addEventListener() {},
    removeEventListener() {},
    scrollY: 0,
    pageYOffset: 0,
    scrollTo() {},
    matchMedia: () => ({ matches: false }),
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(projectDir, "webui", "js", "archive.js"), "utf8"), sandbox);
  return { elements, el: (id) => elements.get(id) };
}

module.exports = {
  id: 51,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[51] フロントエンド / Service Worker 回帰確認");

    // ---- 1. render-pages ----
    const pagesMod = await import(pathToFileURL(path.join(projectDir, "scripts", "build", "render-pages.mjs")).href);
    const pagesDir = path.join(projectDir, "webui", "pages");
    const tmpName = `__regression48-${process.pid}-${Date.now()}.html`;
    const tmpPath = path.join(pagesDir, tmpName);
    const writeTmp = (meta, body) => fs.writeFileSync(tmpPath, `<!--page\n${JSON.stringify(meta)}\n-->\n${body}`, "utf8");
    const baseMeta = { title: "tmp", description: "tmp", canonicalPath: "/__regression48/" };
    try {
      writeTmp({ ...baseMeta, runtime: "history" }, "{{history}}");
      let edge06Html = "";
      let edge06Ok = false;
      try {
        edge06Html = pagesMod.renderPage(tmpName, {
          runtime: { history: { logs: [
            { title: "{{evil}}", body: "{{logs}} {{v:/x}}", url: "https://example.com", platform: "youtube", timestamp: 1795910400 },
          ] } },
        });
        edge06Ok = true;
      } catch (_) {
        edge06Ok = false;
      }
      ok(
        "render-pages: 外部本文中の {{...}} をテンプレートと誤認しない (EDGE-06)",
        edge06Ok && edge06Html.includes("{{evil}}") && edge06Html.includes("{{logs}}"),
        edge06Html.slice(0, 200)
      );

      const dlMeta = { ...baseMeta, download: true };
      const rejects = (body) => {
        writeTmp(dlMeta, body);
        try { pagesMod.renderPage(tmpName); return false; } catch (_) { return true; }
      };
      ok(
        "render-pages: 不正な形式の {{dl:…}} を拒否する (N1)",
        rejects("<p>{{dl:apk Ver}}</p>") && rejects("<p>{{dl:}}</p>")
      );
      ok(
        "render-pages: 閉じられていない <!--dl-if:…--> を拒否する (N1)",
        rejects("<!--dl-if:apkNotes--><p>x</p>")
      );
      ok(
        "render-pages: 同じプレースホルダの重複を拒否する (N1)",
        rejects("<p>{{dl:apkVer}}</p><p>{{dl:apkVer}}</p>") &&
          (() => {
            writeTmp(baseMeta, "{{logs}}{{logs}}");
            try { pagesMod.renderPage(tmpName); return false; } catch (_) { return true; }
          })()
      );
      writeTmp(dlMeta, "<!--dl-if:apkNotes--><p>{{dl:apkVer}}</p><!--dl-end-->");
      let validDl = false;
      try { validDl = pagesMod.renderPage(tmpName).includes("<p>"); } catch (_) { validDl = false; }
      let downloadClean = false;
      try { downloadClean = !/\{\{dl:|<!--dl-/.test(pagesMod.renderPage("download.html")); } catch (_) { downloadClean = false; }
      ok(
        "render-pages: 正しい dl 記法は展開され、download.html に dl トークンが残らない (N1)",
        validDl && downloadClean
      );
    } finally {
      try { fs.unlinkSync(tmpPath); } catch (_) {}
    }

    // ---- 2. Service Worker: push ----
    {
      const env = createSwSandbox(projectDir);
      env.sandbox.__now = 1000000;
      const p1 = firePush(env, { title: "A", body: "one", url: "https://example.com/a" });
      const p2 = firePush(env, { title: "B", body: "two", url: "https://example.com/b" });
      await Promise.all([p1, p2]);
      ok("SW push: 同時に届いた別々の通知を両方表示する (RACE-07)", env.shown.length === 2, `shown=${env.shown.length}`);
    }
    {
      const env = createSwSandbox(projectDir);
      env.sandbox.__now = 1000000;
      const payload = { title: "Same", body: "body", url: "https://example.com/same" };
      await firePush(env, payload);
      env.sandbox.__now = 1000200; // 秒の境界をまたいだ再送
      await firePush(env, payload);
      ok("SW push: 秒をまたいだ同一通知の再送を 60 秒間抑止する (N2)", env.shown.length === 1, `shown=${env.shown.length}`);
      env.sandbox.__now = 1000300;
      await firePush(env, { ...payload, body: "different body" });
      ok("SW push: title/url が同じでも本文が違えば表示する (N2)", env.shown.length === 2, `shown=${env.shown.length}`);
      env.sandbox.__now = 1060400;
      await firePush(env, payload);
      ok("SW push: 60 秒経過後は同じ通知を再表示できる (N2)", env.shown.length === 3, `shown=${env.shown.length}`);
    }

    // ---- 3. Service Worker: 画像キャッシュ ----
    const imageReq = {
      url: "https://koinoyamai.love/img/test.jpg",
      method: "GET",
      destination: "image",
      mode: "no-cors",
    };
    {
      const cache = {
        puts: 0,
        async match() { return undefined; },
        async put() { this.puts++; throw new Error("QuotaExceededError"); },
      };
      const env = createSwSandbox(projectDir, { cache, fetchImpl: async () => fakeResponse(200) });
      const res = await fireFetch(env, imageReq);
      ok("SW fetch: cache.put 失敗でも画像の 200 応答を返す (EDGE-07)", res && res.status === 200 && cache.puts === 1, res && res.status);
    }
    {
      const cache = {
        puts: 0,
        async match() { return undefined; },
        async put() { this.puts++; },
      };
      const env = createSwSandbox(projectDir, { cache, fetchImpl: async () => fakeResponse(206) });
      const res = await fireFetch(env, imageReq);
      ok("SW fetch: 206 部分応答はキャッシュせずそのまま返す (EDGE-07)", res && res.status === 206 && cache.puts === 0, res && res.status);
    }
    {
      const cache = {
        puts: 0,
        async match() { return fakeResponse(200); },
        async put() { this.puts++; throw new Error("QuotaExceededError"); },
      };
      const env = createSwSandbox(projectDir, { cache, fetchImpl: async () => fakeResponse(200) });
      let err = null;
      let res = null;
      try { res = await fireFetch(env, imageReq); } catch (e) { err = e; }
      ok("SW fetch: キャッシュ済み画像の再検証で put が失敗しても cached を返す", !err && res && res.status === 200 && cache.puts === 1, err && err.message);
    }

    // ---- 3b. Service Worker: オフライン案内・通知タップで開く URL（#344） ----
    {
      const offlinePage = { ...fakeResponse(200), offline: true };
      const cache = {
        async match(req) { return req === "/offline.html" ? offlinePage : undefined; },
        async put() {},
      };
      const env = createSwSandbox(projectDir, { cache, fetchImpl: async () => { throw new TypeError("offline"); } });
      const base = { method: "GET", destination: "document", url: "https://koinoyamai.love/guide/" };
      const page = await fireFetch(env, { ...base, mode: "navigate" });
      const sub = await fireFetch(env, { ...base, mode: "cors", destination: "", url: "https://koinoyamai.love/api/history" });
      ok(
        "SW fetch: オフラインで未保存のページを開くと案内ページを返す（API は 503 のまま）",
        page === offlinePage && sub && sub.status === 503,
        JSON.stringify({ page: page && page.status, sub: sub && sub.status })
      );
      const listed = fs.readFileSync(path.join(projectDir, "webui", "service-worker.js"), "utf8");
      const html = fs.readFileSync(path.join(projectDir, "webui", "offline.html"), "utf8");
      const assets = [...html.matchAll(/(?:href|src)="(\/[^"]+\.(?:css|js|webp|ico))"/g)].map((m) => m[1]);
      ok(
        "offline.html が使うファイルはすべて Service Worker の保存対象にあり、実在する",
        assets.length > 0 && assets.every((a) => listed.includes(`'${a}'`) && fs.existsSync(path.join(projectDir, "webui", a))),
        assets.join(", ")
      );
    }
    {
      const ios = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)";
      const android = "Mozilla/5.0 (Linux; Android 15) Chrome/140";
      const cases = [
        [ios, "https://www.youtube.com/watch?v=abc_123-XYZ", "youtube://abc_123-XYZ"],
        [ios, "https://youtu.be/abc123", "youtube://abc123"],
        [ios, "https://www.youtube.com/live/abc123?feature=share", "youtube://abc123"],
        [ios, "https://youtube.com/shorts/abc123", "youtube://abc123"],
        [ios, "https://www.youtube.com/@koinoyamaich", "https://www.youtube.com/@koinoyamaich"],
        [android, "https://www.youtube.com/live/abc123", "https://www.youtube.com/live/abc123"],
        [android, "https://twitcasting.tv/example/movie/1", "https://twitcasting.tv/example/movie/1"],
        [android, "https://youtube.com.evil.example/watch?v=1", "https://youtube.com.evil.example/watch?v=1"],
        [android, "javascript:alert(1)", "https://koinoyamai.love/"],
      ];
      const wrong = [];
      for (const [ua, url, expected] of cases) {
        const env = createSwSandbox(projectDir);
        env.sandbox.self.navigator.userAgent = ua;
        const opened = await clickNotification(env, url);
        if (opened.length !== 1 || opened[0] !== expected) wrong.push(`${url} -> ${opened.join("|")}`);
      }
      // 配信の通知は、サイトのタブが開いていても、そのタブを書き換えずに配信を開く
      const env = createSwSandbox(projectDir);
      env.sandbox.self.navigator.userAgent = android;
      const messages = [];
      env.sandbox.self.clients.matchAll = async () => [{ focus: async () => {}, postMessage: (m) => messages.push(m.type) }];
      const opened = await clickNotification(env, "https://youtu.be/abc123");
      if (opened[0] !== "https://youtu.be/abc123" || messages.includes("NAVIGATE")) wrong.push("既存タブあり");
      ok("SW notificationclick: iOS は live / shorts も YouTube アプリへ、Android は対象の URL を直接開く", wrong.length === 0, wrong.join(", "));
    }

    // ---- 4. archive.js: URL サニタイズ ----
    {
      const snapshot = {
        videos: [
          { video_id: "safe123", title: "Safe", url: "javascript:alert(1)", stream_date_jst: "2026-12-01 20:00" },
          { video_id: "bad\"><script>", title: "Bad id", url: "https://example.com/watch?v=ok", stream_date_jst: "2026-12-02 20:00" },
          { video_id: "yt1", title: "No url", stream_date_jst: "2026-12-03 20:00" },
        ],
      };
      const env = loadArchiveInSandbox(projectDir, {
        search: "",
        fetchHandler: async (url) => {
          if (String(url).startsWith("/archive-snapshot.json")) {
            return { ok: true, json: async () => snapshot };
          }
          if (String(url).startsWith("/api/archive/stats")) {
            return { ok: true, json: async () => ({ categories: {} }) };
          }
          return { ok: true, status: 200, json: async () => ({ flags: {} }) };
        },
      });
      await new Promise((r) => setTimeout(r, 50));
      const html = env.el("ar-results").innerHTML;
      ok(
        "archive: 一覧カードの javascript: URL を既定 URL に置き換える (BUG-10)",
        !html.includes("javascript:")
          && html.includes('href="https://www.youtube.com/watch?v=safe123"')
          && html.includes('href="https://example.com/watch?v=ok"')
          && html.includes('href="https://www.youtube.com/watch?v=yt1"'),
        html.slice(0, 300)
      );
      ok(
        "archive: video_id を URL・サムネイルでエスケープする (BUG-10)",
        !html.includes("<script>")
          && html.includes("https://i.ytimg.com/vi/bad%22%3E%3Cscript%3E/mqdefault.jpg")
          && html.includes('data-fallback="/api/archive/thumbnail/bad%22%3E%3Cscript%3E"'),
        html.slice(0, 300)
      );
    }
    {
      const searchResponse = {
        videos: { v1: { video_id: "v1", title: "V1", url: "javascript:alert(1)" } },
        title: [],
        transcript: [
          { video_id: "v1", url: "javascript:alert(1)", start_ms: 12000, snippet: "hello" },
          { video_id: "v2", url: "https://example.com/v?x=1", start_ms: 5000, snippet: "world" },
        ],
        comment: [
          { video_id: "v3", url: "https://example.com", comment_id: "abc&lc=evil" },
        ],
        chat: [],
        semantic: [],
        has_more: false,
        total_hits: 3,
      };
      const env = loadArchiveInSandbox(projectDir, {
        search: "?q=test",
        fetchHandler: async (url) => {
          if (String(url).startsWith("/archive-snapshot.json")) return { ok: true, json: async () => null };
          if (String(url).startsWith("/api/archive/search")) return { ok: true, json: async () => searchResponse };
          if (String(url).startsWith("/api/archive/stats")) return { ok: true, json: async () => ({ categories: {} }) };
          return { ok: true, status: 200, json: async () => ({}) };
        },
      });
      await new Promise((r) => setTimeout(r, 50));
      const html = env.el("ar-results").innerHTML;
      ok(
        "archive: 検索ヒットの不正 URL をフォールバックし、t/lc を searchParams で付与する (BUG-10)",
        !html.includes("javascript:")
          && html.includes('href="https://www.youtube.com/watch?v=v1&amp;t=12s"')
          && html.includes('href="https://example.com/v?x=1&amp;t=5s"')
          && html.includes("lc=abc%26lc%3Devil"),
        html.slice(0, 400)
      );
    }
    {
      // 1 ページ目は上限ちょうど（続きあり）。2 ページ目は既存の動画 v1 と新しい動画 v9 に 1 件ずつ追記する
      const page1 = Array.from({ length: 100 }, (_, i) => ({ video_id: "v1", start_ms: 1000 * (i + 1), snippet: `first-${i}` }));
      const page2 = [
        { video_id: "v1", start_ms: 900000, snippet: "appended-known" },
        { video_id: "v9", start_ms: 900000, snippet: "appended-new" },
      ];
      const requested = [];
      const env = loadArchiveInSandbox(projectDir, {
        search: "?q=test",
        fetchHandler: async (url) => {
          const u = String(url);
          if (u.startsWith("/archive-snapshot.json")) return { ok: true, json: async () => null };
          if (u.startsWith("/api/archive/search")) {
            requested.push(u);
            const more = !/[?&]offset=0(&|$)/.test(u);
            return { ok: true, json: async () => ({ videos: {}, transcript: more ? page2 : page1, semantic: more ? [{ video_id: "v9", start_ms: 1000, text: "appended-minutes" }] : [] }) };
          }
          return { ok: true, status: 200, json: async () => ({ categories: {} }) };
        },
      });
      await new Promise((r) => setTimeout(r, 50));
      env.el("ar-load-more").listeners.click();
      await new Promise((r) => setTimeout(r, 50));
      const html = env.el("ar-results").innerHTML;
      const count = (s) => html.split(s).length - 1;
      ok(
        "archive: 「さらに読み込む」で追記したヒットを 1 回だけ表示する (#343)",
        count("appended-known") === 1 && count("appended-new") === 1 && count("appended-minutes") === 1 && count("first-0<") === 1,
        `known=${count("appended-known")} new=${count("appended-new")} minutes=${count("appended-minutes")}`
      );

      env.el("ar-author").value = "@someone";
      env.el("ar-form").listeners.submit({ preventDefault() {} });
      await new Promise((r) => setTimeout(r, 50));
      const forced = env.el("ar-kind").value === "chat" && env.el("ar-mode").value === "keyword" && env.el("ar-mode").disabled;
      env.el("ar-clear").listeners.click();
      env.el("ar-q").value = "again";
      env.el("ar-form").listeners.submit({ preventDefault() {} });
      await new Promise((r) => setTimeout(r, 50));
      const last = requested[requested.length - 1];
      ok(
        "archive: 条件をクリアすると検索対象の固定（ライブチャット）も外れ、検索方式は元の選択に戻る (#343)",
        forced && /[?&]kind=all(&|$)/.test(last) && /[?&]mode=hybrid(&|$)/.test(last) && !env.el("ar-mode").disabled,
        last
      );
    }
  },
};
