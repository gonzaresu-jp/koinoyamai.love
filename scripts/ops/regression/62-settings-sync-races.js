"use strict";

/**
 * 回帰テスト [62]: 通知設定のアカウント同期と同時操作（#341）
 *
 * - トップ以外のページでも auth-settings-bridge が動く
 * - 初回同期が終わる前の操作・PUT 失敗後の再読み込みで、変更が失われない
 * - 複数タブ・購読登録（ボタン以外の書き込み）が、古い内容で上書きしない
 * - 通知タップの遷移を受け取れないタブを使わない
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { createPlatformSettingsEnv, createSwSandbox, clickNotification, stripEsmSyntax } = require("./51-frontend-sw-regressions.js");

const KEYS = ["youtube", "twitcasting", "fanbox"];
const OFF = { youtube: false, twitcasting: false, fanbox: false };

/** 条件を満たすまで待つ（最初の変化で打ち切らない） */
async function until(cond, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 5));
  }
  return false;
}
const settle = () => new Promise((r) => setTimeout(r, 40));

/** 端末行とアカウント行を持つ最小のサーバー */
function createServer(initial = OFF) {
  const s = {
    device: { ...initial }, account: { ...initial }, posts: [], puts: [],
    failPut: false, gate: {}, // gate.get / gate.post に Promise を入れると、その応答を止められる
  };
  const res = (status, body = {}) => ({ ok: status < 400, status, json: async () => body, text: async () => "" });
  s.fetch = async (url, opts = {}) => {
    const u = String(url);
    const m = (opts.method || "GET").toUpperCase();
    if (u.includes("/api/user/notification-settings")) {
      if (m === "GET") {
        const snapshot = { ...s.account };
        if (s.gate.get) await s.gate.get;
        return res(200, snapshot);
      }
      const body = JSON.parse(opts.body);
      s.puts.push(body);
      if (s.failPut) return res(500);
      Object.assign(s.account, body);
      for (const k of KEYS) if (k in body) s.device[k] = body[k];
      return res(200, { success: true });
    }
    if (m === "POST" && u.includes("/api/save-platform-settings")) {
      const body = JSON.parse(opts.body);
      s.posts.push(body);
      if (s.gate.post) await s.gate.post;
      s.device = { ...body.settings };
      return res(200);
    }
    return res(404);
  };
  return s;
}

/** Web Locks の代わり（名前ごとに 1 つずつ実行） */
function createLocks() {
  let tail = Promise.resolve();
  return {
    request(_name, _opts, cb) {
      const run = tail.then(() => cb({}));
      tail = run.then(() => {}, () => {});
      return run;
    },
  };
}

module.exports = {
  id: 62,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[62] 通知設定のアカウント同期と同時操作（#341）");
    const read = (...p) => fs.readFileSync(path.join(projectDir, ...p), "utf8");
    const isOn = (env, id) => env.el(id).classList.contains("is-on");
    const pendingOf = (env) => JSON.parse(env.storage.get("accountSettingsPending") || "null");
    const noPending = (env) => Object.keys(pendingOf(env)?.changes || {}).length === 0;
    const open = (server, opts = {}) => createPlatformSettingsEnv(projectDir, {
      initialLocalStorage: { clientId: "cid", platformSettings: JSON.stringify(OFF) },
      initialOn: OFF,
      authUser: { id: 7 },
      loadAuthBridge: true,
      fetchHandler: server.fetch,
      ...opts,
    });
    const ready = (env) => until(() => env.sandbox.__authSettingsSyncComplete === true);

    // ---- 読み込み ----
    {
      const jsDir = path.join(projectDir, "webui", "js");
      const versions = new Set();
      const importers = new Set();
      for (const f of fs.readdirSync(jsDir).filter((n) => n.endsWith(".js"))) {
        for (const m of read("webui", "js", f).matchAll(/from ['\"]\.\/settingsService\.js([^'\"]*)['\"]/g)) { versions.add(m[1]); importers.add(f); }
      }
      ok("auth-settings-bridge はすべてのページで読む main バンドルに入っており、トップだけの読み込みに戻っていない",
        /^import '\.\/auth-settings-bridge\.js';/m.test(read("webui", "js", "main.js"))
          && read("webui", "dist", "main.bundle.min.js").includes("accountSettingsPending")
          && !read("webui", "pages", "index.html").includes("auth-settings-bridge"));
      ok("settingsService.js の import は ?v= が揃っている（別モジュールになると排他が効かない）", versions.size === 1 && importers.has("uiController.js"), [...versions].join(", "));
    }

    // ---- 初回同期が終わる前の操作 ----
    {
      const server = createServer();
      let release;
      server.gate.get = new Promise((r) => { release = r; });
      const env = open(server, { authUser: null });
      env.clickButton("toggle-youtube"); // ログイン確認も終わっていない
      await until(() => server.posts.length === 1);
      env.sandbox.__authUser = { id: 7 };
      await settle();
      release();
      await until(() => server.puts.length === 1);
      await ready(env);
      ok("初回同期が終わる前に変えた設定を、古いアカウント設定で戻さず、アカウントにも送る",
        isOn(env, "toggle-youtube") && server.account.youtube === true && server.device.youtube === true
          && JSON.stringify(server.puts) === JSON.stringify([{ youtube: true }]) && noPending(env),
        JSON.stringify({ on: isOn(env, "toggle-youtube"), account: server.account, puts: server.puts, pending: pendingOf(env) }));
    }
    {
      const server = createServer();
      const env = open(server, {
        authUser: null,
        initialLocalStorage: {
          clientId: "cid", platformSettings: JSON.stringify(OFF),
          accountSettingsPending: JSON.stringify({ owner: "7", changes: {} }),
        },
      });
      env.clickButton("toggle-youtube");
      await until(() => server.posts.length === 1);
      await settle();
      const kept = pendingOf(env)?.changes?.youtube?.on === true;
      env.sandbox.__authUser = null;
      await ready(env);
      env.clickButton("toggle-fanbox");
      await until(() => server.posts.length === 2);
      await settle();
      ok("未ログインなら変更をアカウントに送らず、送り直し用の記録も残さない",
        kept && server.puts.length === 0 && pendingOf(env) === null,
        JSON.stringify({ kept, puts: server.puts, pending: pendingOf(env) }));
    }

    // ---- PUT 失敗 → 再読み込み ----
    {
      const server = createServer();
      const env = open(server);
      await ready(env);
      server.failPut = true;
      env.clickButton("toggle-youtube");
      await until(() => env.el("platform-settings-status").textContent.length > 0);
      server.failPut = false;
      const reloaded = open(server, { sharedStorage: env.storage });
      await ready(reloaded);
      ok("アカウント同期に失敗した変更は、再読み込みで画面を戻さずに送り直す",
        isOn(reloaded, "toggle-youtube") && server.account.youtube === true && server.puts.length === 2 && noPending(reloaded),
        JSON.stringify({ on: isOn(reloaded, "toggle-youtube"), account: server.account, puts: server.puts }));

      const other = createServer();
      const stale = (saved) => new Map([["clientId", "cid"], ["platformSettings", JSON.stringify(OFF)], ["accountSettingsPending", JSON.stringify(saved)]]);
      const envOther = open(other, { sharedStorage: stale({ owner: "8", changes: { youtube: { on: true, at: Date.now() } } }) });
      const envOld = open(other, { sharedStorage: stale({ owner: "7", changes: { youtube: { on: true, at: Date.now() - 25 * 3600 * 1000 } } }) });
      await Promise.all([ready(envOther), ready(envOld)]);
      ok("別のアカウントの変更と、1 日より前の変更は送り直さない",
        other.puts.length === 0 && !isOn(envOther, "toggle-youtube") && !isOn(envOld, "toggle-youtube"), JSON.stringify(other.puts));
    }

    // ---- ログイン確認の失敗・アカウントの切り替え ----
    {
      const server = createServer();
      const first = open(server);
      await ready(first);
      server.failPut = true;
      first.clickButton("toggle-youtube");
      await until(() => first.el("platform-settings-status").textContent.length > 0);
      server.failPut = false;
      // 次のページでは /api/user/me が 5xx。別の項目を変えても、前の未送信分は消えない
      const failed = open(server, { sharedStorage: first.storage, authUser: null });
      failed.sandbox.__authCheckFailed = true;
      failed.sandbox.__authUser = null;
      await ready(failed);
      const putsBefore = server.puts.length;
      failed.clickButton("toggle-fanbox");
      await until(() => pendingOf(failed)?.changes?.fanbox);
      await settle();
      const silent = server.puts.length === putsBefore;
      const saved = failed.storage.get("accountSettingsPending");
      const back = open(server, { sharedStorage: failed.storage });
      await ready(back);
      ok("ログインを確認できない間に変えても、前の未送信分を消さず、確認できた時にまとめて送る",
        silent && server.account.youtube === true && server.account.fanbox === true && noPending(back),
        JSON.stringify({ silent, saved, account: server.account }));

      // 同じ記録が残ったまま別のアカウントでログインしたら、送らずに捨てる
      const otherServer = createServer();
      const switched = open(otherServer, {
        authUser: { id: 8 },
        sharedStorage: new Map([["clientId", "cid"], ["platformSettings", JSON.stringify(OFF)], ["accountSettingsPending", saved]]),
      });
      await ready(switched);
      ok("別のアカウントでログインしたら、前のアカウントの未送信分は送らずに捨てる",
        otherServer.puts.length === 0 && pendingOf(switched).owner === "8" && noPending(switched), JSON.stringify(otherServer.puts));

      // 前回のアカウントが分からないときは、次のページへ持ち越さない
      const unknown = open(createServer(), { authUser: null });
      unknown.sandbox.__authCheckFailed = true;
      unknown.sandbox.__authUser = null;
      await ready(unknown);
      unknown.clickButton("toggle-youtube");
      await settle();
      ok("誰の変更か分からない未送信分は保存せず、ログアウトでも消す",
        pendingOf(unknown) === null && /removeItem\('accountSettingsPending'\)[\s\S]*\/auth\/logout/.test(read("webui", "js", "header-auth.js")));
    }

    // ---- 保存済みの設定が無いときの失敗 ----
    {
      const reverted = [];
      for (const notifyChecked of [true, false]) {
        const server = createServer();
        const env = open(server, { initialLocalStorage: { clientId: "cid" }, notifyChecked, loadAuthBridge: !notifyChecked });
        if (!notifyChecked) await ready(env);
        env.storage.delete("platformSettings");
        server.failPut = true;
        env.sandbox.fetch = async (url, opts) => (String(url).includes("/api/save-platform-settings")
          ? { ok: false, status: 500, text: async () => "" } : server.fetch(url, opts));
        env.clickButton("toggle-youtube");
        await until(() => env.el("platform-settings-status").textContent.length > 0 && !env.el("toggle-youtube").disabled);
        const stored = JSON.parse(env.storage.get("platformSettings") || "{}");
        reverted.push(!isOn(env, "toggle-youtube") && !stored.youtube);
      }
      ok("保存済みの設定が無い状態で失敗しても、ボタンが押す前に戻り、失敗した値を保存しない（通知 ON / OFF）",
        reverted.every(Boolean), JSON.stringify(reverted));
    }

    // ---- 送信中に別の変更が残されたとき ----
    {
      const server = createServer();
      const env = open(server);
      await ready(env);
      let sentAt = 0;
      let later = 0;
      env.sandbox.fetch = async (url, opts) => {
        const res = await server.fetch(url, opts);
        if (opts?.method === "PUT") {
          // 応答を待つ間に、別のタブが同じ項目（値も同じ）と別の項目の変更を残した。
          // 未来の時刻は無効として捨てられるので、時計が進むのを待ってから書く
          sentAt = pendingOf(env).changes.youtube.at;
          await until(() => Date.now() > sentAt);
          later = Date.now();
          env.storage.set("accountSettingsPending", JSON.stringify({ owner: "7", changes: { youtube: { on: true, at: later }, fanbox: { on: true, at: later } } }));
        }
        return res;
      };
      env.clickButton("toggle-youtube");
      await until(() => server.puts.length === 1 && !env.el("toggle-youtube").disabled);
      const left = pendingOf(env).changes;
      ok("送信に成功しても、その間に残された新しい変更は消さない", later > sentAt && left.youtube?.at === later && left.fanbox?.on === true, JSON.stringify({ sentAt, later, left }));
    }

    // ---- 排他の回復 ----
    {
      const env = createPlatformSettingsEnv(projectDir, { fetchHandler: createServer().fetch, timeouts: { 5000: 30 } });
      env.sandbox.navigator.serviceWorker.ready = new Promise(() => {});
      env.sandbox.PushManager = class {}; // 購読の確認（ready を待つ処理）まで進ませる
      const { withSettingsLock } = env.settings;
      const loaded = withSettingsLock(() => env.sandbox.__ui.loadPlatformSettingsUIFromServer());
      const next = await Promise.race([withSettingsLock(() => "ran"), new Promise((r) => setTimeout(() => r("timeout"), 1500))]);
      ok("Service Worker の準備が終わらない環境でも、設定の操作が止まらない", next === "ran" && (await loaded).applied === false, next);
    }
    {
      const env = createPlatformSettingsEnv(projectDir, { fetchHandler: createServer().fetch, timeouts: { 45000: 30 } });
      const lock = env.settings.withSettingsLock;
      const order = [];
      const thrown = lock(() => { throw new Error("x"); }).catch((e) => { order.push(e.message); });
      const stuck = lock(() => new Promise(() => {})); // 応答が返らない処理
      void stuck;
      const value = await Promise.race([lock(() => { order.push("next"); return 5; }), new Promise((r) => setTimeout(() => r("timeout"), 1500))]);
      await thrown;
      const blocked = createPlatformSettingsEnv(projectDir, {
        fetchHandler: createServer().fetch, timeouts: { 10000: 30 },
        locks: { request: (_n, { signal }) => new Promise((_r, reject) => { signal.addEventListener("abort", () => reject(new Error("AbortError"))); }) },
      });
      const alone = await Promise.race([blocked.settings.withSettingsLock(() => "ran"), new Promise((r) => setTimeout(() => r("timeout"), 1500))]);
      ok("withSettingsLock: 失敗した処理・返らない処理・取れないタブ間ロックがあっても、次の処理が動く",
        value === 5 && order.join() === "x,next" && alone === "ran", JSON.stringify({ value, order, alone }));
    }

    // ---- 複数タブ ----
    {
      const server = createServer();
      const locks = createLocks();
      const a = open(server, { locks });
      await ready(a);
      const b = open(server, { locks, sharedStorage: a.storage });
      await ready(b);
      // A の保存が終わらないうちに、古い表示のままの B で別の項目を変える
      let release;
      server.gate.post = new Promise((r) => { release = r; });
      a.clickButton("toggle-youtube");
      await until(() => server.posts.length === 1);
      b.clickButton("toggle-twitcasting");
      await settle();
      const waited = server.posts.length === 1;
      release();
      await until(() => server.puts.length === 2);
      await settle();
      ok("複数タブで別々の項目を変えても、後のタブが先の変更を戻さない",
        waited && server.device.youtube === true && server.device.twitcasting === true
          && server.account.youtube === true && server.account.twitcasting === true && isOn(b, "toggle-youtube"),
        JSON.stringify({ waited, device: server.device, account: server.account }));

      a.storage.set("platformSettings", JSON.stringify({ ...OFF, fanbox: true }));
      b.sandbox.dispatchEvent({ type: "storage", key: "platformSettings", newValue: a.storage.get("platformSettings") });
      ok("ほかのタブで変えた設定が、開いているタブの表示にも反映される", isOn(b, "toggle-fanbox") && !isOn(b, "toggle-youtube"));
    }

    // ---- ボタン以外からの書き込み ----
    {
      const server = createServer();
      const customLinks = { youtube: "https://example.com/{id}" };
      const env = open(server, {
        initialLocalStorage: { clientId: "cid", platformSettings: JSON.stringify({ ...OFF, customLinks }) },
      });
      await ready(env);
      env.sandbox.__push = vm.runInContext(
        `(function(){ const { API, getClientId, fetchWithTimeout } = globalThis.__config; const { getPlatformSettings, withSettingsLock, applyStoredSettingsToUI } = globalThis.__settings;\n${
          stripEsmSyntax(read("webui", "js", "pushService.js"), ["sendSubscriptionToServer"])}\n})()`,
        env.sandbox
      );
      let release;
      server.gate.post = new Promise((r) => { release = r; });
      env.clickButton("toggle-youtube");
      await until(() => server.posts.length === 1);
      const sent = env.sandbox.__push.sendSubscriptionToServer({ endpoint: "https://push.example/sub" });
      await settle();
      const waited = server.posts.length === 1;
      release();
      await sent;
      const last = server.posts[server.posts.length - 1].settings;
      ok("購読の登録は設定の保存が終わるのを待ち、保存後の設定を送る", waited && server.posts.length === 2 && last.youtube === true && server.device.youtube === true,
        JSON.stringify({ waited, posts: server.posts.length, last }));
      ok("リンク入力欄が無いページで設定を保存しても、カスタムリンクを空にしない",
        server.posts.every((p) => p.settings.customLinks?.youtube === customLinks.youtube)
          && JSON.parse(env.storage.get("platformSettings")).customLinks?.youtube === customLinks.youtube,
        JSON.stringify(last.customLinks));
    }

    // ---- 通知タップ ----
    {
      const tab = (url, answers) => {
        const t = { url, focused: 0, messages: [] };
        t.focus = async () => { t.focused++; };
        t.postMessage = (m, ports) => {
          t.messages.push(m.type);
          if (m.type === "NAVIGATE_PING" && answers) ports[0].postMessage({ type: "NAVIGATE_READY" });
          else if (ports) ports[0].close();
        };
        return t;
      };
      const tap = async (tabs) => {
        const env = createSwSandbox(projectDir);
        env.sandbox.self.clients.matchAll = async () => tabs;
        return clickNotification(env, "/archive/");
      };
      const site = "https://koinoyamai.love";
      const wiki = tab(`${site}/wiki/`, false);
      const top = tab(`${site}/`, true);
      const viaTop = await tap([wiki, top]);
      const onlyWiki = tab(`${site}/wiki/`, false);
      const viaNew = await tap([onlyWiki]);
      const same = tab(`${site}/archive/`, false);
      const viaSame = await tap([same]);
      ok("通知タップ: 遷移を受け取れるタブだけを使い、無ければ新しいタブで開く",
        viaTop.length === 0 && wiki.focused === 0 && top.focused === 1 && top.messages.includes("NAVIGATE")
          && viaNew.length === 1 && viaNew[0] === `${site}/archive/` && onlyWiki.focused === 0
          && viaSame.length === 0 && same.focused === 1,
        JSON.stringify({ viaTop, viaNew, viaSame, wiki: wiki.messages, top: top.messages }));
      // iOS は X・YouTube 以外の外部 URL もここを通る
      const openTab = tab(`${site}/`, true);
      const ios = createSwSandbox(projectDir);
      ios.sandbox.self.navigator.userAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)";
      ios.sandbox.self.clients.matchAll = async () => [openTab];
      const external = await clickNotification(ios, "https://twitcasting.tv/example");
      ok("通知タップ: 外部サイトの URL は、応えるタブがあっても新しく開く（iOS）",
        external.length === 1 && external[0] === "https://twitcasting.tv/example" && !openTab.messages.includes("NAVIGATE"),
        JSON.stringify({ external, messages: openTab.messages }));
      const closing = tab(`${site}/`, true);
      const reply = closing.postMessage;
      closing.postMessage = (m, ports) => { if (m.type === "NAVIGATE") throw new Error("closed"); reply(m, ports); };
      const afterClose = await tap([closing]);
      ok("通知タップ: 指示の直前にタブが閉じられたら、新しいタブで開く", afterClose.length === 1, JSON.stringify(afterClose));
      ok("main.js は Service Worker の問い合わせに応える", /NAVIGATE_PING'\) \{\s*event\.ports\?\.\[0\]\?\.postMessage/.test(read("webui", "js", "main.js")));
    }
  },
};
