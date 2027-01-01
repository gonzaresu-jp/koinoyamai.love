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
    MessageChannel,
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

function stripEsmSyntax(code, exportNames) {
  let out = code
    .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, "")
    .replace(/^\s*import\s+['"][^'"]+['"];?\s*$/gm, "")
    .replace(/\bexport\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/g, "");
  return `${out}\nreturn { ${exportNames.join(", ")} };`;
}

function createPlatformSettingsEnv(projectDir, {
  fetchHandler,
  notifyChecked = true,
  androidApp = null,
  hasSubscription = true,
  authUser = null,
  initialLocalStorage = {},
  initialOn = {},
  loadAuthBridge = false,
  sharedStorage = null, // 別タブ・再読み込みを再現するとき、前の env の storage を渡す
  locks = null,
  timeouts = {}, // 待ち時間の短縮（元の ms → 実際の ms）。8000 は main.js の読み込み待ち
} = {}) {
  const storage = sharedStorage || new Map(Object.entries(initialLocalStorage));
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)); },
    removeItem: (k) => { storage.delete(k); },
  };

  function makeClassList(initial = []) {
    const set = new Set(initial);
    return {
      add(...cls) { cls.forEach((c) => set.add(c)); },
      remove(...cls) { cls.forEach((c) => set.delete(c)); },
      toggle(c, force) {
        if (force === undefined) {
          if (set.has(c)) { set.delete(c); return false; }
          set.add(c); return true;
        }
        if (force) set.add(c); else set.delete(c);
        return !!force;
      },
      contains: (c) => set.has(c),
    };
  }

  function makeEventTarget() {
    const capture = {};
    const bubble = {};
    return {
      _capture: capture,
      _bubble: bubble,
      addEventListener(type, fn, opts) {
        const isCap = typeof opts === "boolean" ? opts : !!opts?.capture;
        const map = isCap ? capture : bubble;
        (map[type] || (map[type] = [])).push(fn);
      },
      removeEventListener(type, fn, opts) {
        const isCap = typeof opts === "boolean" ? opts : !!opts?.capture;
        const map = isCap ? capture : bubble;
        if (!map[type]) return;
        map[type] = map[type].filter((f) => f !== fn);
      },
      dispatchEvent(ev) {
        for (const fn of (capture[ev.type] || []).slice()) fn(ev);
        for (const fn of (bubble[ev.type] || []).slice()) fn(ev);
        return true;
      },
    };
  }

  const keyToBtn = {
    twitcasting: ["toggle-twitcasting", "TwitCasting"],
    youtube: ["toggle-youtube", "YouTube"],
    youtubeCommunity: ["toggle-youtube-community", "YouTube コミュニティ"],
    fanbox: ["toggle-fanbox", "FANBOX"],
    twitterMain: ["toggle-twitter-main", "X メイン"],
    twitterSub: ["toggle-twitter-sub", "X サブ"],
    milestone: ["toggle-milestone", "記念日"],
    schedule: ["toggle-schedule", "スケジュール"],
    gipt: ["toggle-gipt", "Gipt"],
    twitch: ["toggle-twitch", "Twitch"],
    bilibili: ["toggle-bilibili", "bilibili"],
  };

  const elements = new Map();
  const makeEl = (id, extras = {}) => {
    const attrs = {};
    const et = makeEventTarget();
    const el = {
      id,
      dataset: {},
      style: {},
      disabled: false,
      textContent: "",
      value: "",
      classList: makeClassList(extras.classes || []),
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
      removeAttribute(k) { delete attrs[k]; },
      scrollIntoView() {},
      closest() { return null; },
      querySelectorAll() { return []; },
      ...et,
      ...extras,
    };
    if (id) elements.set(id, el);
    return el;
  };

  const toggleNotify = makeEl("toggle-notify", { checked: notifyChecked });
  const saveStatus = makeEl("platform-settings-status");
  const buttons = [];
  const platformSettingsEl = makeEl("platform-settings", {
    querySelectorAll: (sel) => (sel.includes("platform-setting-button") ? buttons : []),
  });

  for (const [key, [btnId, label]] of Object.entries(keyToBtn)) {
    const isOn = !!initialOn[key];
    const btn = makeEl(btnId, {
      classes: isOn ? ["platform-setting-button", "is-on"] : ["platform-setting-button"],
      textContent: `${label}: ${isOn ? "ON" : "OFF"}`,
    });
    btn.closest = (sel) => (sel.includes("platform-setting-button") ? btn : null);
    buttons.push(btn);
  }

  const docTarget = makeEventTarget();
  const winTarget = makeEventTarget();
  const document = {
    readyState: "complete",
    body: makeEl("__body__"),
    getElementById: (id) => elements.get(id) || null,
    querySelector: (sel) => {
      const m = sel.match(/^#([\w-]+)$/);
      return m ? (elements.get(m[1]) || null) : null;
    },
    querySelectorAll: (sel) => (sel.includes("platform-setting-button") ? buttons : []),
    ...docTarget,
  };

  class FakeCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    CustomEvent: FakeCustomEvent,
    Event: FakeCustomEvent,
    localStorage,
    document,
    fetch: fetchHandler,
    setTimeout: (fn, ms, ...args) => setTimeout(fn, ms === 8000 ? 0 : (timeouts[ms] ?? ms), ...args),
    clearTimeout,
    setInterval,
    clearInterval,
    crypto: { randomUUID: () => "test-client-id" },
    navigator: hasSubscription === null
      ? {}
      : {
          serviceWorker: {
            ready: Promise.resolve({
              pushManager: {
                getSubscription: async () => (hasSubscription ? {
                  endpoint: "https://push.example/sub",
                  toJSON() { return { endpoint: "https://push.example/sub", keys: { p256dh: "k", auth: "a" } }; },
                } : null),
              },
            }),
          },
        },
    ...winTarget,
  };
  if (androidApp) sandbox.MaiApp = androidApp;
  if (authUser !== null) sandbox.__authUser = authUser;
  if (locks) sandbox.navigator.locks = locks;
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  const configCode = fs.readFileSync(path.join(projectDir, "webui", "js", "config.js"), "utf8");
  const settingsCode = fs.readFileSync(path.join(projectDir, "webui", "js", "settingsService.js"), "utf8");
  const uiCode = fs.readFileSync(path.join(projectDir, "webui", "js", "uiController.js"), "utf8");

  sandbox.__config = vm.runInContext(
    `(function(){\n${stripEsmSyntax(configCode, ["API", "PAGING", "getClientId", "fetchWithTimeout", "mergeSettings"])}\n})()`,
    sandbox
  );
  sandbox.__settings = vm.runInContext(
    `(function(){ const { API, getClientId, fetchWithTimeout, mergeSettings } = globalThis.__config;\n${stripEsmSyntax(settingsCode, [
      "PLATFORM_SETTING_KEYS", "hasEnabledPlatformSetting", "getPlatformSettings",
      "savePlatformSettings", "applySettingsToUI", "loadPlatformSettingsUI", "fetchPlatformSettingsFromServer",
      "withSettingsLock", "applyStoredSettingsToUI", "waitForDeviceSettings", "markDeviceSettingsLoaded", "getReadyServiceWorker",
    ])}\n})()`,
    sandbox
  );
  sandbox.__ui = vm.runInContext(
    `(function(){ const { getPlatformSettings, savePlatformSettings, applySettingsToUI, loadPlatformSettingsUI, fetchPlatformSettingsFromServer, hasEnabledPlatformSetting, withSettingsLock, applyStoredSettingsToUI, getReadyServiceWorker } = globalThis.__settings;\n${stripEsmSyntax(uiCode, [
      "initPlatformSettingsUI", "updateToggleImage", "updatePlatformSettingsVisibility", "loadPlatformSettingsUIFromServer",
    ])}\n})()`,
    sandbox
  );

  sandbox.__ui.initPlatformSettingsUI(toggleNotify);

  if (loadAuthBridge) {
    const bridgeCode = fs.readFileSync(path.join(projectDir, "webui", "js", "auth-settings-bridge.js"), "utf8");
    vm.runInContext(
      `(function(){ const { withSettingsLock, waitForDeviceSettings } = globalThis.__settings;\n${stripEsmSyntax(bridgeCode, [])}\n})()`,
      sandbox
    );
  }

  function clickButton(btnId) {
    const btn = elements.get(btnId);
    if (!btn || btn.disabled) return;
    const ev = { type: "click", target: btn };
    // Simulate DOM event propagation: capture on document -> platformSettings -> target, then bubble back up
    for (const fn of (document._capture.click || []).slice()) fn(ev);
    for (const fn of (platformSettingsEl._capture.click || []).slice()) fn(ev);
    for (const fn of (platformSettingsEl._bubble.click || []).slice()) fn(ev);
    for (const fn of (document._bubble.click || []).slice()) fn(ev);
  }

  return {
    sandbox,
    storage,
    el: (id) => elements.get(id),
    clickButton,
    settings: sandbox.__settings,
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

module.exports = {
  createPlatformSettingsEnv,
  createSwSandbox,
  clickNotification,
  stripEsmSyntax,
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

    // ---- 5. 通知設定保存の巻き戻し・同時操作・ログイン同期（#346 B-1） ----
    {
      // B1-1: API 失敗時に localStorage / Android MaiApp を書き換えない（allowLocalOnly は未購読でもローカル保存可）
      const prevJson = JSON.stringify({ youtube: false, twitcasting: false });
      const webEnv = createPlatformSettingsEnv(projectDir, {
        initialLocalStorage: { clientId: "cid-1", platformSettings: prevJson },
        initialOn: { youtube: true },
        fetchHandler: async () => ({ ok: false, status: 500, text: async () => "fail" }),
      });
      const webSaved = await webEnv.settings.savePlatformSettings();
      const webStored = JSON.parse(webEnv.storage.get("platformSettings") || "{}");

      const androidCalls = [];
      const androidEnv = createPlatformSettingsEnv(projectDir, {
        initialLocalStorage: { clientId: "cid-and", platformSettings: prevJson },
        initialOn: { youtube: true },
        androidApp: {
          isAndroidApp: () => true,
          getAndroidClientId: () => "and-1",
          updateSettings: (json) => { androidCalls.push(json); },
        },
        fetchHandler: async (url) => {
          if (String(url).includes("/api/android/settings")) return { ok: false, status: 500 };
          return { ok: true, status: 200 };
        },
      });
      const androidSaved = await androidEnv.settings.savePlatformSettings();
      const androidStored = JSON.parse(androidEnv.storage.get("platformSettings") || "{}");

      const localOnlyEnv = createPlatformSettingsEnv(projectDir, {
        initialLocalStorage: { clientId: "cid-local", platformSettings: prevJson },
        initialOn: { youtube: true },
        hasSubscription: false,
        fetchHandler: async () => ({ ok: true, status: 200 }),
      });
      const localOnlySaved = await localOnlyEnv.settings.savePlatformSettings({ allowLocalOnly: true });
      const localOnlyStored = JSON.parse(localOnlyEnv.storage.get("platformSettings") || "{}");

      ok(
        "settingsService: サーバー保存失敗時に localStorage / MaiApp を上書きしない（allowLocalOnly 未購読時はローカル保存する） (B-1)",
        webSaved === false && webStored.youtube === false
          && androidSaved === false && androidCalls.length === 0 && androidStored.youtube === false
          && localOnlySaved === true && localOnlyStored.youtube === true,
        JSON.stringify({ webSaved, webStored, androidSaved, androidCalls: androidCalls.length, androidStored, localOnlySaved, localOnlyStored })
      );
    }

    {
      // B1-2: 保存失敗中の同時操作で、失敗した変更が別トグルのリクエスト経由でサーバーに確定しない
      const reqs = [];
      const env = createPlatformSettingsEnv(projectDir, {
        initialLocalStorage: { clientId: "cid-race", platformSettings: JSON.stringify({ youtube: false, twitcasting: false }) },
        initialOn: { youtube: false, twitcasting: false },
        notifyChecked: true,
        fetchHandler: async (url, opts) => {
          const d = deferred();
          reqs.push({ url: String(url), body: JSON.parse(opts.body), d });
          return d.promise;
        },
      });

      env.clickButton("toggle-youtube");
      await new Promise((r) => setTimeout(r, 5));
      // YouTube 保存が未完了のあいだに TwitCasting を押す
      env.clickButton("toggle-twitcasting");
      await new Promise((r) => setTimeout(r, 5));

      // 1 件目（YouTube）は 500 失敗、もし 2 件目が飛んでいれば 200 成功させる
      const succeededPayloads = [];
      if (reqs[1]) {
        succeededPayloads.push(reqs[1].body.settings);
        reqs[1].d.resolve({ ok: true, status: 200, text: async () => "ok" });
      }
      if (reqs[0]) {
        reqs[0].d.resolve({ ok: false, status: 500, text: async () => "err" });
      }
      await new Promise((r) => setTimeout(r, 20));
      // キュー方式の場合に備えて後から飛んだ 2 件目があれば 200 で返す
      for (let i = 1; i < reqs.length; i++) {
        if (!succeededPayloads.includes(reqs[i].body.settings)) {
          succeededPayloads.push(reqs[i].body.settings);
          reqs[i].d.resolve({ ok: true, status: 200, text: async () => "ok" });
        }
      }
      await new Promise((r) => setTimeout(r, 20));

      const leakedYoutube = succeededPayloads.some((s) => s.youtube === true);
      const ytReverted = !env.el("toggle-youtube").classList.contains("is-on");
      const stored = JSON.parse(env.storage.get("platformSettings") || "{}");
      const hasErrMsg = env.el("platform-settings-status").textContent.length > 0;
      ok(
        "uiController: 保存失敗中の別トグル同時操作で、失敗した変更がサーバーに確定しない (B-1)",
        reqs.length >= 1 && !leakedYoutube && ytReverted && stored.youtube === false && hasErrMsg,
        JSON.stringify({ reqCount: reqs.length, leakedYoutube, ytReverted, stored, status: env.el("platform-settings-status").textContent })
      );
    }

    {
      // B1-3: ログイン同期 PUT は端末側保存成功後にのみ送られ、失敗時は一度も送られない
      const posts = [];
      const puts = [];
      const env = createPlatformSettingsEnv(projectDir, {
        initialLocalStorage: { clientId: "cid-auth1", platformSettings: JSON.stringify({ youtube: false }) },
        initialOn: { youtube: false },
        notifyChecked: true,
        authUser: { email: "test@example.com" },
        loadAuthBridge: true,
        fetchHandler: async (url, opts = {}) => {
          const u = String(url);
          const m = (opts.method || "GET").toUpperCase();
          if (m === "GET" && u.includes("/api/user/notification-settings")) {
            return { ok: true, status: 200, json: async () => ({ youtube: false, twitcasting: false }) };
          }
          if (m === "GET" && u.includes("/api/user/oshi")) {
            return { ok: false, status: 404, json: async () => ({}) };
          }
          if (m === "POST" && u.includes("/api/save-platform-settings")) {
            const d = deferred();
            posts.push({ body: JSON.parse(opts.body), d });
            return d.promise;
          }
          if (m === "PUT" && u.includes("/api/user/notification-settings")) {
            puts.push({ body: JSON.parse(opts.body) });
            return { ok: true, status: 200, json: async () => ({ success: true }) };
          }
          return { ok: true, status: 200, json: async () => ({}) };
        },
      });
      await new Promise((r) => setTimeout(r, 30));

      // 1 回目: 端末保存を未完了で止める → まだ PUT されない
      env.clickButton("toggle-youtube");
      await new Promise((r) => setTimeout(r, 20));
      const putsWhilePending = puts.length;

      // 端末保存が失敗 → PUT は 0 件のまま、UI は戻る
      posts[0].d.resolve({ ok: false, status: 500, text: async () => "fail" });
      await new Promise((r) => setTimeout(r, 20));
      const putsAfterFail = puts.length;
      const revertedAfterFail = !env.el("toggle-youtube").classList.contains("is-on");

      // 2 回目: 端末保存が成功 → 成功後に初めて PUT が 1 回送られる
      env.clickButton("toggle-youtube");
      await new Promise((r) => setTimeout(r, 10));
      const putsBeforeSuccess = puts.length;
      posts[1].d.resolve({ ok: true, status: 200, text: async () => "ok" });
      await new Promise((r) => setTimeout(r, 20));

      ok(
        "auth-settings-bridge: 端末側保存の成功後にのみアカウント同期 PUT を送り、保存失敗時は送らない (B-1)",
        putsWhilePending === 0 && putsAfterFail === 0 && revertedAfterFail
          && putsBeforeSuccess === 0 && puts.length === 1 && puts[0].body.youtube === true,
        JSON.stringify({ putsWhilePending, putsAfterFail, revertedAfterFail, putsBeforeSuccess, puts })
      );
    }

    {
      // B1-4: 通知 ON 時はアカウント同期 PUT 完了までリストをロックし、
      //       遅延 PUT による端末側サーバー行の巻き戻りと逆表示を防ぐ（#346 B-1' / NB-c）
      const serverDeviceRow = { youtube: false, twitcasting: false, fanbox: false };
      const serverAccountRow = { youtube: false, twitcasting: false, fanbox: false };
      let postCount = 0;
      const puts = [];
      const env = createPlatformSettingsEnv(projectDir, {
        initialLocalStorage: { clientId: "cid-auth2", platformSettings: JSON.stringify({ youtube: false, twitcasting: false, fanbox: false }) },
        initialOn: { youtube: false, twitcasting: false, fanbox: false },
        notifyChecked: true,
        authUser: { email: "test@example.com" },
        loadAuthBridge: true,
        fetchHandler: async (url, opts = {}) => {
          const u = String(url);
          const m = (opts.method || "GET").toUpperCase();
          if (m === "GET" && u.includes("/api/user/notification-settings")) {
            return { ok: true, status: 200, json: async () => ({ ...serverAccountRow }) };
          }
          if (m === "GET" && u.includes("/api/user/oshi")) {
            return { ok: false, status: 404, json: async () => ({}) };
          }
          if (m === "POST" && u.includes("/api/save-platform-settings")) {
            postCount++;
            const body = JSON.parse(opts.body);
            for (const k of ["youtube", "twitcasting", "fanbox"]) {
              if (k in body.settings) serverDeviceRow[k] = !!body.settings[k];
            }
            return { ok: true, status: 200, text: async () => "ok" };
          }
          if (m === "PUT" && u.includes("/api/user/notification-settings")) {
            const body = JSON.parse(opts.body);
            const d = deferred();
            puts.push({ body, d });
            const res = await d.promise;
            if (res.ok) {
              // routes/user-profile.js と同様、PUT 成功時はアカウント行と紐づく端末行の両方を上書きする
              for (const k of ["youtube", "twitcasting", "fanbox"]) {
                if (k in body) {
                  serverAccountRow[k] = !!body[k];
                  serverDeviceRow[k] = !!body[k];
                }
              }
            }
            return res;
          }
          return { ok: true, status: 200, json: async () => ({}) };
        },
      });
      await new Promise((r) => setTimeout(r, 30));

      // 1. YouTube ON → POST #1 即成功、PUT #1 は遅延して in-flight
      env.clickButton("toggle-youtube");
      await new Promise((r) => setTimeout(r, 20));
      const lockedDuringPut1 = env.el("platform-settings").dataset.saving === "1"
        && env.el("platform-settings").getAttribute("aria-busy") === "true"
        && env.el("toggle-twitcasting").disabled === true;

      // 2. PUT #1 完了前に TwitCasting ON を試みる → ロック中なので受け付けられないはず
      env.clickButton("toggle-twitcasting");
      await new Promise((r) => setTimeout(r, 20));
      const postCountWhilePut1Pending = postCount;
      const twitcastingUiWhilePut1Pending = env.el("toggle-twitcasting").classList.contains("is-on");

      // 3. 遅延していた PUT #1 が 200 で完了 → ここで初めてロックが外れる
      if (puts[0]) puts[0].d.resolve({ ok: true, status: 200, json: async () => ({ success: true }) });
      await new Promise((r) => setTimeout(r, 20));
      const unlockedAfterPut1 = env.el("platform-settings").dataset.saving === undefined
        && env.el("platform-settings").getAttribute("aria-busy") === null
        && env.el("toggle-twitcasting").disabled === false;

      // 4. ロック解除後に TwitCasting ON → POST #2 成功、PUT #2 が 500 失敗
      // （未修正時は 2. で既に POST #2 が飛んでおり PUT #1 が端末行を巻き戻しているため、
      //   ここで puts[1] を 500 失敗させると端末行 OFF / UI ON の食い違いが再現する）
      if (postCount === 1) {
        env.clickButton("toggle-twitcasting");
        await new Promise((r) => setTimeout(r, 20));
      }
      if (puts[1]) puts[1].d.resolve({ ok: false, status: 500, json: async () => ({ error: "db error" }) });
      await new Promise((r) => setTimeout(r, 20));

      const deviceRowAfterPut2Fail = { ...serverDeviceRow };
      const accountRowAfterPut2Fail = { ...serverAccountRow };
      const statusAfterPut2Fail = env.el("platform-settings-status").textContent;
      const authSyncErrAfterPut2Fail = env.el("platform-settings-status").dataset.authSyncError;

      // 5. 続く操作（FANBOX ON）で PUT #3 が成功するとエラー表示が消える（NB-c）
      env.clickButton("toggle-fanbox");
      await new Promise((r) => setTimeout(r, 20));
      if (puts[2]) puts[2].d.resolve({ ok: true, status: 200, json: async () => ({ success: true }) });
      await new Promise((r) => setTimeout(r, 20));
      const statusAfterPut3Success = env.el("platform-settings-status").textContent;
      const authSyncErrAfterPut3Success = env.el("platform-settings-status").dataset.authSyncError;

      ok(
        "uiController / auth-settings-bridge: アカウント同期 PUT 完了までリストをロックし、遅延 PUT による端末行の巻き戻りと逆表示を防ぐ (B-1')",
        lockedDuringPut1
          && postCountWhilePut1Pending === 1
          && !twitcastingUiWhilePut1Pending
          && unlockedAfterPut1
          && deviceRowAfterPut2Fail.youtube === true
          && deviceRowAfterPut2Fail.twitcasting === true
          && accountRowAfterPut2Fail.youtube === true
          && accountRowAfterPut2Fail.twitcasting === false
          && statusAfterPut2Fail.length > 0
          && authSyncErrAfterPut2Fail === "1"
          && statusAfterPut3Success === ""
          && !authSyncErrAfterPut3Success,
        JSON.stringify({
          lockedDuringPut1,
          postCountWhilePut1Pending,
          twitcastingUiWhilePut1Pending,
          unlockedAfterPut1,
          deviceRowAfterPut2Fail,
          accountRowAfterPut2Fail,
          statusAfterPut2Fail,
          statusAfterPut3Success,
        })
      );
    }

    {
      // B1-5: 通知 OFF 時のログイン設定同期は端末保存と排他で、PUT 完了までロックし、失敗時に巻き戻し＋エラー通知する（NB-c 強化）
      let postCount = 0;
      const puts = [];
      const env = createPlatformSettingsEnv(projectDir, {
        initialLocalStorage: { clientId: "cid-auth3", platformSettings: JSON.stringify({ youtube: false, twitcasting: false }) },
        initialOn: { youtube: false, twitcasting: false },
        notifyChecked: false,
        authUser: { email: "test@example.com" },
        loadAuthBridge: true,
        fetchHandler: async (url, opts = {}) => {
          const u = String(url);
          const m = (opts.method || "GET").toUpperCase();
          if (m === "GET" && u.includes("/api/user/notification-settings")) {
            return { ok: true, status: 200, json: async () => ({ youtube: false, twitcasting: false }) };
          }
          if (m === "GET" && u.includes("/api/user/oshi")) {
            return { ok: false, status: 404, json: async () => ({}) };
          }
          if (m === "POST" && u.includes("/api/save-platform-settings")) {
            postCount++;
            return { ok: true, status: 200, text: async () => "ok" };
          }
          if (m === "PUT" && u.includes("/api/user/notification-settings")) {
            const d = deferred();
            puts.push({ body: JSON.parse(opts.body), d });
            return d.promise;
          }
          return { ok: true, status: 200, json: async () => ({}) };
        },
      });
      await new Promise((r) => setTimeout(r, 30));

      env.clickButton("toggle-youtube");
      await new Promise((r) => setTimeout(r, 20));
      const lockedDuringOffPut = env.el("platform-settings").dataset.saving === "1"
        && env.el("toggle-twitcasting").disabled === true;
      // PUT 完了前に別トグルを押しても受け付けられない
      env.clickButton("toggle-twitcasting");
      await new Promise((r) => setTimeout(r, 10));
      const putCountWhileInFlight = puts.length;

      if (puts[0]) puts[0].d.resolve({ ok: false, status: 500, json: async () => ({ error: "fail" }) });
      await new Promise((r) => setTimeout(r, 20));

      const reverted = !env.el("toggle-youtube").classList.contains("is-on");
      const status = env.el("platform-settings-status").textContent;
      const unlockedAfterFail = env.el("toggle-twitcasting").disabled === false;
      ok(
        "auth-settings-bridge: 通知 OFF 時は端末保存を呼ばず PUT 完了までロックし、失敗時は元に戻してエラー通知する (B-1 / NB-c)",
        postCount === 0 && lockedDuringOffPut && putCountWhileInFlight === 1 && puts.length === 1
          && reverted && status.length > 0 && unlockedAfterFail,
        JSON.stringify({ postCount, lockedDuringOffPut, putCountWhileInFlight, putCount: puts.length, reverted, status, unlockedAfterFail })
      );
    }

    {
      // B1-6: auth-settings-bridge 単体の直列化（syncQueue）と世代ガード（latestSyncSeq）（NB-c）
      let inFlightPuts = 0;
      let maxConcurrentPuts = 0;
      const puts = [];
      const env = createPlatformSettingsEnv(projectDir, {
        initialLocalStorage: { clientId: "cid-auth4", platformSettings: JSON.stringify({ youtube: false, twitcasting: false, fanbox: false }) },
        initialOn: { youtube: false, twitcasting: false, fanbox: false },
        notifyChecked: true,
        authUser: { email: "test@example.com" },
        loadAuthBridge: true,
        fetchHandler: async (url, opts = {}) => {
          const u = String(url);
          const m = (opts.method || "GET").toUpperCase();
          if (m === "GET" && u.includes("/api/user/notification-settings")) {
            return { ok: true, status: 200, json: async () => ({ youtube: false, twitcasting: false, fanbox: false }) };
          }
          if (m === "GET" && u.includes("/api/user/oshi")) {
            return { ok: false, status: 404, json: async () => ({}) };
          }
          if (m === "PUT" && u.includes("/api/user/notification-settings")) {
            inFlightPuts++;
            if (inFlightPuts > maxConcurrentPuts) maxConcurrentPuts = inFlightPuts;
            const d = deferred();
            puts.push({ body: JSON.parse(opts.body), d });
            try {
              return await d.promise;
            } finally {
              inFlightPuts--;
            }
          }
          return { ok: true, status: 200, json: async () => ({}) };
        },
      });
      await new Promise((r) => setTimeout(r, 30));

      // 連続で 2 件の保存イベントを発火 → PUT #1 が終わるまで PUT #2 は開始しない
      env.sandbox.window.dispatchEvent(new env.sandbox.CustomEvent("platform-settings:saved", {
        detail: { settings: { youtube: true, twitcasting: false, fanbox: false }, deviceSaved: true },
      }));
      env.sandbox.window.dispatchEvent(new env.sandbox.CustomEvent("platform-settings:saved", {
        detail: { settings: { youtube: true, twitcasting: true, fanbox: false }, deviceSaved: true },
      }));
      await new Promise((r) => setTimeout(r, 20));
      const putCountWhileFirstInFlight = puts.length;

      // 古い PUT #1 が 500 失敗 → latestSyncSeq(2) と不一致なのでエラー表示を上書きしない
      if (puts[0]) puts[0].d.resolve({ ok: false, status: 500, json: async () => ({ error: "stale fail" }) });
      await new Promise((r) => setTimeout(r, 20));
      const statusAfterStaleFail = env.el("platform-settings-status").textContent;
      const secondStartedAfterFirst = puts.length === 2 && puts[1].body.twitcasting === true;

      // 最新 PUT #2 が 200 成功 → エラーなしのまま最新値が反映される
      if (puts[1]) puts[1].d.resolve({ ok: true, status: 200, json: async () => ({ success: true }) });
      await new Promise((r) => setTimeout(r, 20));
      const statusAfterLatestSuccess = env.el("platform-settings-status").textContent;
      const syncedTwitcasting = env.sandbox.__userNotificationSettings?.twitcasting === true;

      // 最新 PUT #3 が失敗したらエラー表示し、続く PUT #4 成功で消える
      env.sandbox.window.dispatchEvent(new env.sandbox.CustomEvent("platform-settings:saved", {
        detail: { settings: { youtube: true, twitcasting: true, fanbox: true }, deviceSaved: true },
      }));
      await new Promise((r) => setTimeout(r, 15));
      if (puts[2]) puts[2].d.resolve({ ok: false, status: 500, json: async () => ({ error: "latest fail" }) });
      await new Promise((r) => setTimeout(r, 15));
      const statusAfterLatestFail = env.el("platform-settings-status").textContent;

      env.sandbox.window.dispatchEvent(new env.sandbox.CustomEvent("platform-settings:saved", {
        detail: { settings: { youtube: true, twitcasting: true, fanbox: false }, deviceSaved: true },
      }));
      await new Promise((r) => setTimeout(r, 15));
      if (puts[3]) puts[3].d.resolve({ ok: true, status: 200, json: async () => ({ success: true }) });
      await new Promise((r) => setTimeout(r, 15));
      const statusAfterRecovery = env.el("platform-settings-status").textContent;

      ok(
        "auth-settings-bridge: 同期イベントを直列化し、古い PUT の失敗で最新操作の表示を上書きしない (B-1 / NB-c)",
        putCountWhileFirstInFlight === 1 && maxConcurrentPuts === 1
          && statusAfterStaleFail === "" && secondStartedAfterFirst
          && statusAfterLatestSuccess === "" && syncedTwitcasting
          && statusAfterLatestFail.length > 0 && statusAfterRecovery === "",
        JSON.stringify({
          putCountWhileFirstInFlight,
          maxConcurrentPuts,
          statusAfterStaleFail,
          secondStartedAfterFirst,
          statusAfterLatestSuccess,
          syncedTwitcasting,
          statusAfterLatestFail,
          statusAfterRecovery,
        })
      );
    }

    // ---- 6. index-activities.js: fmtWhen の JST 整形（小数秒付き ISO / タイムゾーン変換） ----
    {
      const code = fs.readFileSync(path.join(projectDir, "webui", "js", "index-activities.js"), "utf8");
      async function renderWhen(ev) {
        const els = new Map();
        let resolveDone;
        const done = new Promise((r) => { resolveDone = r; });
        const makeEl = (id) => ({
          id,
          textContent: "",
          src: "",
          alt: "",
          href: "",
          classList: { add(c) { if (id === "next-event" && c === "show") resolveDone(); } },
          removeAttribute() {},
        });
        for (const id of ["ne-title", "ne-when", "ne-plat", "next-event", "ne-img"]) {
          els.set(id, makeEl(id));
        }
        const sandbox = {
          document: {
            readyState: "complete",
            getElementById: (id) => els.get(id) || null,
            addEventListener() {},
          },
          fetch: async () => ({ ok: true, json: async () => ({ items: [ev] }) }),
        };
        vm.createContext(sandbox);
        vm.runInContext(code, sandbox);
        await Promise.race([done, new Promise((r) => setTimeout(r, 200))]);
        return els.get("ne-when").textContent;
      }

      const cases = [
        [{ start_time: "2026-12-31T15:00:00.000Z" }, "1月1日(金) 00:00"],
        [{ start_time: "2026-12-31T15:00:00Z" }, "1月1日(金) 00:00"],
        [{ start_time: "2026-12-31T15:00:00.123456+00:00" }, "1月1日(金) 00:00"],
        [{ start_time: "2026-12-31 15:00:00.000Z" }, "1月1日(金) 00:00"],
        [{ start_time: "2026-12-31T20:30:00.500+09:00" }, "12月31日(木) 20:30"],
        [{ start_time: "2026-12-31T20:30:00.000" }, "12月31日(木) 20:30"],
        [{ start_time: "2028-02-28T15:30:00.000Z" }, "2月29日(火) 00:30"],
        [{ start_time: "2026-12-31", time_period: "NIGHT" }, "12月31日(木) 夜ごろ"],
        [{ start_time: "2026-12-31" }, "12月31日(木)"],
      ];
      const mismatches = [];
      for (const [ev, expected] of cases) {
        const actual = await renderWhen(ev);
        if (actual !== expected) mismatches.push(`${ev.start_time} -> ${actual} (expected ${expected})`);
      }
      ok(
        "index-activities: fmtWhen が小数秒付き ISO / UTC / オフセット / 閏日 / 年跨ぎを JST 整形する (NB1)",
        mismatches.length === 0,
        mismatches.join("; ")
      );
    }
  },
};
