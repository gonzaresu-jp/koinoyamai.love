"use strict";
// 回帰テスト [39] CodeQL 指摘3件の修正検証（intent-redirect / hub.challenge / pixi.js SRI）
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const vm = require("vm");

module.exports = {
  id: 39,
  async run(ctx) {
    const { ok, projectDir, DB_NAME } = ctx;
    console.log("\n[39] CodeQL 指摘修正（リダイレクト検証・Webhook text/plain・pixi SRI）");

    // 1. webui/js/intent-redirect.js のリダイレクト許可リスト検証
    const redirectCode = fs.readFileSync(path.join(projectDir, "webui", "js", "intent-redirect.js"), "utf8");
    const runRedirect = (search, ua = "Mozilla/5.0") => {
      const replacements = [];
      const timeouts = [];
      const sandbox = {
        URL,
        URLSearchParams,
        decodeURIComponent,
        location: {
          origin: "https://koinoyamai.love",
          search,
          replace(url) { replacements.push(String(url)); },
        },
        navigator: { userAgent: ua },
        setTimeout(fn, ms) { timeouts.push({ fn, ms }); return 1; },
      };
      vm.runInNewContext(redirectCode, sandbox);
      return { replacements, timeouts };
    };

    const ytRes = runRedirect("?target=" + encodeURIComponent("https://www.youtube.com/watch?v=dQw4w9WgXcQ"));
    const ytShortRes = runRedirect("?target=" + encodeURIComponent("https://youtu.be/dQw4w9WgXcQ"));
    const xRes = runRedirect("?target=" + encodeURIComponent("https://x.com/koinoya_mai/status/123456"));
    const sameRes = runRedirect("?target=" + encodeURIComponent("https://koinoyamai.love/archive.html?q=test"));
    const relRes = runRedirect("?target=" + encodeURIComponent("/archive.html"));
    ok(
      "intent-redirect が許可ホスト（YouTube / X / 同一オリジン / 相対パス）へ遷移する",
      ytRes.replacements[0] === "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
        && ytShortRes.replacements[0] === "https://youtu.be/dQw4w9WgXcQ"
        && xRes.replacements[0] === "twitter://status?id=123456"
        && sameRes.replacements[0] === "https://koinoyamai.love/archive.html?q=test"
        && relRes.replacements[0] === "https://koinoyamai.love/archive.html",
      JSON.stringify({ ytRes, ytShortRes, xRes, sameRes, relRes })
    );

    // fallback timer in X status also points to safeUrl
    xRes.timeouts[0].fn();
    ok(
      "intent-redirect の X fallback タイマーも https://x.com/... へ遷移する",
      xRes.replacements[1] === "https://x.com/koinoya_mai/status/123456",
      JSON.stringify(xRes.replacements)
    );

    const blockedTargets = [
      "https://evil.example/phish",
      "https://youtube.com.evil.example/watch?v=1",
      "//evil.example/phish",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "",
    ];
    const allBlocked = blockedTargets.every((t) => {
      const r = runRedirect(t ? ("?target=" + encodeURIComponent(t)) : "");
      return r.replacements.length === 1 && r.replacements[0] === "/" && r.timeouts.length === 0;
    });
    ok(
      "intent-redirect が未許可ホスト・危険スキーム・空 target をすべて '/' にフォールバックする",
      allBlocked
    );

    const androidBadVid = runRedirect(
      "?target=" + encodeURIComponent("https://www.youtube.com/watch?v=abc;bad"),
      "Mozilla/5.0 (Linux; Android 14)"
    );
    ok(
      "intent-redirect (Android) が不正な video ID の intent 生成を拒否し安全 URL へフォールバックする",
      androidBadVid.replacements.length === 1 && androidBadVid.replacements[0].startsWith("https://www.youtube.com/watch"),
      JSON.stringify(androidBadVid.replacements)
    );

    // 2. src/scrapers/youtube.js の hub.challenge が許可文字検証 + text/plain + nosniff を返すこと
    process.env.DB_FILE_NAME = DB_NAME;
    const webhookMod = require(path.join(projectDir, "src", "scrapers", "youtube.js"));
    const tmpRawLog = path.join(os.tmpdir(), `reg39-webhook-${Date.now()}.log`);
    const app = webhookMod.createWebhookApp({ token: "reg39-token", rawLogPath: tmpRawLog });
    const srv = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    try {
      const wPort = srv.address().port;
      const validTopic = `https://www.youtube.com/xml/feeds/videos.xml?channel_id=${webhookMod.CHANNEL_IDS[0]}`;
      const fetchWebhook = (ch) => new Promise((resolve, reject) => {
        http.get(
          `http://127.0.0.1:${wPort}/youtube-webhook?token=reg39-token&hub.mode=subscribe&hub.topic=${encodeURIComponent(validTopic)}&hub.challenge=${encodeURIComponent(ch)}`,
          (r) => {
            let body = "";
            r.setEncoding("utf8");
            r.on("data", (c) => { body += c; });
            r.on("end", () => resolve({
              status: r.statusCode,
              contentType: r.headers["content-type"] || "",
              nosniff: r.headers["x-content-type-options"] || "",
              body,
            }));
          }
        ).on("error", reject);
      });

      const validChallenge = "challenge_token-123.456";
      const okRes = await fetchWebhook(validChallenge);
      ok(
        "GET /youtube-webhook 正常 hub.challenge が 200 + text/plain + nosniff で応答する",
        okRes.status === 200
          && okRes.contentType.toLowerCase().includes("text/plain")
          && okRes.nosniff.toLowerCase() === "nosniff"
          && okRes.body === validChallenge,
        JSON.stringify(okRes)
      );

      const xssRes = await fetchWebhook("<script>alert(1)</script>");
      ok(
        "GET /youtube-webhook 不正な hub.challenge (<script> 等) を 400 で拒否する",
        xssRes.status === 400,
        JSON.stringify(xssRes)
      );
    } finally {
      await new Promise((r) => srv.close(r));
      try { fs.unlinkSync(tmpRawLog); } catch (_) {}
    }

    // 3. webui/pages/wave.html と生成後 webui/wave.html の pixi.js SRI 検証
    const sri = "sha384-pPWmvdGRNGnZTV+2wREKMY8UdtUhl4WnpgJIWXMxEH6FZjzltG67i2t5kJzrHDvZ";
    const pixiUrl = "https://cdnjs.cloudflare.com/ajax/libs/pixi.js/7.4.0/pixi.min.js";
    for (const rel of ["webui/pages/wave.html", "webui/wave.html"]) {
      const html = fs.readFileSync(path.join(projectDir, rel), "utf8");
      const tagMatch = html.match(/<script[^>]*pixi\.js\/7\.4\.0\/pixi\.min\.js[^>]*>/i);
      const hasSri = Boolean(tagMatch && tagMatch[0].includes(pixiUrl) && tagMatch[0].includes(`integrity="${sri}"`) && tagMatch[0].includes('crossorigin="anonymous"'));
      ok(`${rel} の pixi.js に SHA-384 integrity と crossorigin="anonymous" が付いている`, hasSri, tagMatch ? tagMatch[0] : "not found");
    }

    // 4. webui/js/palette.js の DOM 構築（CodeQL alert #68: js/xss-through-dom 防御的修正）
    const paletteSrc = fs.readFileSync(path.join(projectDir, "webui", "js", "palette.js"), "utf8");
    ok(
      "palette.js が innerHTML / outerHTML / insertAdjacentHTML および data-url の直接遷移を使わない",
      !/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(paletteSrc) &&
        !/getAttribute\s*\(\s*['"]data-url['"]\s*\)/.test(paletteSrc) &&
        !/\.dataset\.url\b/.test(paletteSrc)
    );

    // 模擬 DOM で XSS 観点（特殊文字が HTML 要素として解釈されないこと）と既存操作を検証
    const createMockNode = (tagName) => {
      const attrs = Object.create(null);
      const listeners = Object.create(null);
      const node = {
        tagName: String(tagName).toUpperCase(),
        id: "",
        type: "",
        value: "",
        placeholder: "",
        autocomplete: "",
        style: {},
        parentNode: null,
        children: [],
        _textContent: "",
        get firstChild() { return this.children[0] || null; },
        get textContent() {
          if (this.children.length === 0) return this._textContent;
          return this.children.map((c) => c.textContent).join("");
        },
        set textContent(v) {
          this.children = [];
          this._textContent = String(v == null ? "" : v);
        },
        get className() { return attrs.class || ""; },
        set className(v) { attrs.class = String(v || ""); },
        get innerHTML() { throw new Error("innerHTML must not be read in palette.js"); },
        set innerHTML(_) { throw new Error("innerHTML must not be assigned in palette.js"); },
        dataset: new Proxy({}, {
          get(_t, prop) { return attrs["data-" + String(prop)]; },
          set(_t, prop, val) { attrs["data-" + String(prop)] = String(val); return true; },
        }),
        classList: {
          add(cls) {
            const set = new Set((attrs.class || "").split(/\s+/).filter(Boolean));
            set.add(cls);
            attrs.class = [...set].join(" ");
          },
          remove(cls) {
            const set = new Set((attrs.class || "").split(/\s+/).filter(Boolean));
            set.delete(cls);
            attrs.class = [...set].join(" ");
          },
          contains(cls) {
            return (attrs.class || "").split(/\s+/).filter(Boolean).includes(cls);
          },
        },
        setAttribute(k, v) { attrs[k] = String(v); },
        getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
        appendChild(child) {
          if (child.tagName === "#DOCUMENT-FRAGMENT") {
            for (const c of child.children) {
              c.parentNode = this;
              this.children.push(c);
            }
            child.children = [];
            return child;
          }
          child.parentNode = this;
          this.children.push(child);
          return child;
        },
        removeChild(child) {
          const i = this.children.indexOf(child);
          if (i >= 0) {
            this.children.splice(i, 1);
            child.parentNode = null;
          }
          return child;
        },
        addEventListener(type, fn) {
          (listeners[type] || (listeners[type] = [])).push(fn);
        },
        dispatch(type, ev = {}) {
          const e = { target: this, preventDefault() {}, ...ev };
          for (const fn of listeners[type] || []) fn(e);
        },
        matches(sel) {
          if (sel === ".mai-palette-row[data-idx]") {
            return this.classList.contains("mai-palette-row") && this.getAttribute("data-idx") !== null;
          }
          if (sel === "[data-palette-open]") return this.getAttribute("data-palette-open") !== null;
          if (sel.startsWith("#")) return this.id === sel.slice(1);
          return false;
        },
        closest(sel) {
          let cur = this;
          while (cur) {
            if (cur.matches && cur.matches(sel)) return cur;
            cur = cur.parentNode;
          }
          return null;
        },
        querySelectorAll(sel) {
          const out = [];
          const walk = (n) => {
            for (const c of n.children) {
              if (c.matches && c.matches(sel)) out.push(c);
              walk(c);
            }
          };
          walk(this);
          return out;
        },
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
        scrollIntoView() {},
      };
      return node;
    };

    const docListeners = Object.create(null);
    const bodyNode = createMockNode("body");
    const mockDocument = {
      body: bodyNode,
      activeElement: null,
      createElement: (tag) => createMockNode(tag),
      createDocumentFragment: () => createMockNode("#document-fragment"),
      addEventListener(type, fn) { (docListeners[type] || (docListeners[type] = [])).push(fn); },
    };
    const navigations = [];
    const mockLocation = {
      get href() { return navigations[navigations.length - 1] || "https://koinoyamai.love/"; },
      set href(v) { navigations.push(String(v)); },
    };
    let focusReleaseCount = 0;
    const mockWindow = {
      __maiPaletteInit: false,
      maiModalFocus() { return () => { focusReleaseCount++; }; },
    };
    const paletteRunnable = paletteSrc.replace(/^\s*import\s+['"][^'"]+['"];\s*$/m, "");
    vm.runInNewContext(paletteRunnable, {
      window: mockWindow,
      document: mockDocument,
      location: mockLocation,
      encodeURIComponent,
      parseInt,
      String,
      Math,
    });

    // Ctrl+K で開く
    for (const fn of docListeners.keydown || []) {
      fn({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, key: "k", preventDefault() {} });
    }
    const overlayEl = bodyNode.querySelector("#mai-palette-overlay");
    const inputEl = overlayEl && overlayEl.querySelector("#mai-palette-input");
    const listEl = overlayEl && overlayEl.querySelector("#mai-palette-list");
    const initialRows = listEl ? listEl.querySelectorAll(".mai-palette-row[data-idx]") : [];
    ok(
      "palette.js が Ctrl+K で開き未入力時にヒント行とページ候補を DOM 構築する",
      Boolean(overlayEl && inputEl && listEl) &&
        overlayEl.style.display === "flex" &&
        listEl.children[0]?.classList.contains("hint") &&
        initialRows.length >= 10
    );

    // 未入力時の Enter は遷移しないこと、2 行目以降のクリックで該当行へ遷移すること
    const navBeforeEmptyEnter = navigations.length;
    inputEl.dispatch("keydown", { key: "Enter", isComposing: false });
    const emptyEnterBlockedOk = navigations.length === navBeforeEmptyEnter && overlayEl.style.display === "flex";
    listEl.dispatch("click", { target: initialRows[2].children[1] });
    const secondPlusClickOk = navigations[navigations.length - 1] === "/recap/" && overlayEl.style.display === "none";
    ok(
      "palette.js の未入力 Enter は遷移せず、2 行目以降のクリックで該当ページへ遷移する",
      emptyEnterBlockedOk && secondPlusClickOk,
      JSON.stringify({ emptyEnterBlockedOk, secondPlusClickOk, lastNav: navigations[navigations.length - 1] })
    );

    // 再オープンして XSS ペイロード入力: 特殊文字が HTML タグとして解釈されず textContent として安全に描画され、クリックで encodeURIComponent 遷移
    for (const fn of docListeners.keydown || []) {
      fn({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, key: "k", preventDefault() {} });
    }
    const xssQuery = '"><img src=x onerror=alert(1)><script>alert(2)</script>';
    inputEl.value = xssQuery;
    inputEl.dispatch("input");
    const searchBtns = listEl.querySelectorAll(".mai-palette-row[data-idx]");
    const searchBtn = searchBtns[0];
    const allChildTags = searchBtn ? searchBtn.children.map((c) => c.tagName) : [];
    const renderedLabel = searchBtn && searchBtn.children[1] ? searchBtn.children[1].textContent : "";
    ok(
      "palette.js の検索語に HTML 特殊文字が含まれても要素化されずテキストとして描画される",
      searchBtns.length === 1 &&
        allChildTags.length === 2 &&
        allChildTags.every((t) => t === "SPAN") &&
        renderedLabel === `「${xssQuery}」をアーカイブ検索`,
      JSON.stringify({ count: searchBtns.length, allChildTags, renderedLabel })
    );

    listEl.dispatch("click", { target: searchBtn.children[1] });
    ok(
      "palette.js の検索行クリックで /archive/?q=encodeURIComponent(...) へ遷移し閉じる",
      navigations[navigations.length - 1] === "/archive/?q=" + encodeURIComponent(xssQuery) &&
        overlayEl.style.display === "none" &&
        focusReleaseCount === 2,
      JSON.stringify({ nav: navigations[navigations.length - 1], display: overlayEl.style.display, focusReleaseCount })
    );

    // 再オープン → / 絞り込み・mousemove・ArrowDown・ArrowUp・IME 変換中 Enter・Enter・Escape・隠し /admin 遷移の既存挙動確認
    for (const fn of docListeners.keydown || []) {
      fn({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, key: "k", preventDefault() {} });
    }
    inputEl.value = "/";
    inputEl.dispatch("input");
    const pageBtns = listEl.querySelectorAll(".mai-palette-row[data-idx]");
    listEl.dispatch("mousemove", { target: pageBtns[2] });
    const mouseMovedOk = pageBtns[2].classList.contains("selected") && !pageBtns[0].classList.contains("selected");
    inputEl.dispatch("keydown", { key: "ArrowDown" });
    const arrowDownOk = pageBtns[3].classList.contains("selected") && !pageBtns[2].classList.contains("selected");
    inputEl.dispatch("keydown", { key: "ArrowUp" });
    const arrowUpOk = pageBtns[2].classList.contains("selected") && !pageBtns[3].classList.contains("selected");
    const navBeforeImeEnter = navigations.length;
    inputEl.dispatch("keydown", { key: "Enter", isComposing: true });
    const imeEnterIgnoredOk = navigations.length === navBeforeImeEnter && overlayEl.style.display === "flex";
    inputEl.dispatch("keydown", { key: "ArrowDown" });
    inputEl.dispatch("keydown", { key: "Enter", isComposing: false });
    const enterNavOk = navigations[navigations.length - 1] === "/logs/";

    // Escape で閉じること
    for (const fn of docListeners.keydown || []) {
      fn({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, key: "k", preventDefault() {} });
    }
    inputEl.dispatch("keydown", { key: "Escape" });
    const escapeCloseOk = overlayEl.style.display === "none";

    for (const fn of docListeners.keydown || []) {
      fn({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, key: "k", preventDefault() {} });
    }
    inputEl.value = "/admin";
    inputEl.dispatch("input");
    const adminEmptyOk = listEl.querySelectorAll(".mai-palette-row[data-idx]").length === 0 &&
      listEl.children[0]?.textContent === "一致するページがありません";
    inputEl.dispatch("keydown", { key: "Enter", isComposing: false });
    const adminNavOk = navigations[navigations.length - 1] === "/admin.html";

    ok(
      "palette.js の mousemove・上下キー選択・IME変換中Enter抑止・Escape閉じ・Enter遷移・隠し /admin 遷移が既存どおり動作する",
      mouseMovedOk && arrowDownOk && arrowUpOk && imeEnterIgnoredOk && enterNavOk && escapeCloseOk && adminEmptyOk && adminNavOk,
      JSON.stringify({ mouseMovedOk, arrowDownOk, arrowUpOk, imeEnterIgnoredOk, enterNavOk, escapeCloseOk, adminEmptyOk, adminNavOk, lastNav: navigations[navigations.length - 1] })
    );

    // isSafeInternalUrl / go() の防御検証: 危険 URL を候補に混ぜても遷移を拒否すること
    const badUrls = [
      "//evil.example/phish",
      "/\\evil.example/phish",
      "javascript:alert(1)",
      "https://evil.example/",
      "/archive/\nfoo",
      "/archive/\u0000foo",
      "",
    ];
    const blockedResults = badUrls.map((badUrl) => {
      const injected = paletteRunnable.replace("{ path: '/',", `{ path: ${JSON.stringify(badUrl)},`);
      const badDocListeners = Object.create(null);
      const badBody = createMockNode("body");
      const badNavs = [];
      vm.runInNewContext(injected, {
        window: { __maiPaletteInit: false, maiModalFocus() { return () => {}; } },
        document: {
          body: badBody,
          activeElement: null,
          createElement: (tag) => createMockNode(tag),
          createDocumentFragment: () => createMockNode("#document-fragment"),
          addEventListener(type, fn) { (badDocListeners[type] || (badDocListeners[type] = [])).push(fn); },
        },
        location: {
          get href() { return badNavs[badNavs.length - 1] || "https://koinoyamai.love/"; },
          set href(v) { badNavs.push(String(v)); },
        },
        encodeURIComponent,
        parseInt,
        String,
        Math,
      });
      for (const fn of badDocListeners.keydown || []) {
        fn({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, key: "k", preventDefault() {} });
      }
      const badOverlay = badBody.querySelector("#mai-palette-overlay");
      const badList = badOverlay.querySelector("#mai-palette-list");
      const firstRow = badList.querySelectorAll(".mai-palette-row[data-idx]")[0];
      badList.dispatch("click", { target: firstRow });
      return { badUrl, navigated: badNavs.length, display: badOverlay.style.display };
    });
    ok(
      "palette.js の go() が //・/\\・javascript:・外部URL・制御文字・空文字への遷移をすべて拒否する",
      blockedResults.every((r) => r.navigated === 0 && r.display === "flex"),
      JSON.stringify(blockedResults)
    );
  },
};
