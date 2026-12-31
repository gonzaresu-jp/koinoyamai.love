"use strict";
// 回帰テスト [48] 認証・認可・アクセス制御（#282: SEC-01 / 03 / 04 / 05 / 11 / 12 / MCP 発行キー）
// 再現手順の詳細ではなく「守るべき不変条件」を固定する。
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");

/** nginx 設定テキストから、`kw ... { ... }` ブロックを波括弧の対応で切り出す（コメント行は除去済み前提） */
function extractBlocks(text, headRe) {
  const out = [];
  let m;
  const re = new RegExp(headRe.source, "g");
  while ((m = re.exec(text))) {
    const open = text.indexOf("{", m.index + m[0].length - 1);
    if (open < 0) break;
    let depth = 0;
    let end = -1;
    for (let i = open; i < text.length; i++) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}") { depth--; if (depth === 0) { end = i; break; } }
    }
    if (end < 0) break;
    out.push({ head: m, body: text.slice(open + 1, end) });
  }
  return out;
}

function stripNginxComments(src) {
  return src.split("\n").map((l) => l.replace(/(^|\s)#.*$/, "$1")).join("\n");
}

module.exports = {
  id: 48,
  async run(ctx) {
    const { ok, request, projectDir } = ctx;
    console.log("\n[48] 認証・認可・アクセス制御（#282）");

    const express = require(path.join(projectDir, "node_modules", "express"));
    const cookieParser = require(path.join(projectDir, "node_modules", "cookie-parser"));
    const sqlite3 = require(path.join(projectDir, "services", "sqlite-compat.js")).verbose();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mai-authz-"));
    // lib/admin.js は読み込み時に DB を開く。--only 48 単独実行で作業ツリーの data.db を作らないようにする
    if (!process.env.ADMIN_DB_PATH) process.env.ADMIN_DB_PATH = path.join(tmpDir, "admin.db");

    try {
      // ---------------------------------------------------------------
      // SEC-01: 管理経路の送信元 IP 判定
      // ---------------------------------------------------------------
      const adminLib = require(path.join(projectDir, "lib", "admin.js"));
      const r = (peer, headers = {}) => ({ socket: { remoteAddress: peer }, headers });
      ok("SEC-01: 直結クライアントの X-Real-IP / X-Forwarded-For は送信元として信用しない",
        adminLib.getClientIP(r("203.0.113.9", { "x-real-ip": "127.0.0.1", "x-forwarded-for": "127.0.0.1" })) === "203.0.113.9");
      ok("SEC-01: loopback 前段経由は CF-Connecting-IP を使う（visitor-stats の clientIp と同じ方針）",
        adminLib.getClientIP(r("127.0.0.1", { "cf-connecting-ip": "198.51.100.4", "x-real-ip": "10.0.0.1" })) === "198.51.100.4");
      ok("SEC-01: IPv4 射影 IPv6 は IPv4 に正規化する",
        adminLib.getClientIP(r("::ffff:192.0.2.7")) === "192.0.2.7");
      ok("SEC-01: ALLOWED_IPS は完全一致（部分文字列では一致しない）",
        adminLib.ipMatchesAllowList("1.2.3.4", ["1.2.3.4"]) === true
          && adminLib.ipMatchesAllowList("11.2.3.45", ["1.2.3.4"]) === false
          && adminLib.ipMatchesAllowList("1.2.3.40", ["1.2.3.4"]) === false);
      ok("SEC-01: ALLOWED_IPS は CIDR を解釈する（IPv4 / IPv6 / 射影アドレス）",
        adminLib.ipMatchesAllowList("192.168.10.20", ["192.168.0.0/16"]) === true
          && adminLib.ipMatchesAllowList("192.169.0.1", ["192.168.0.0/16"]) === false
          && adminLib.ipMatchesAllowList("::ffff:100.64.1.2", ["100.64.0.0/10"]) === true
          && adminLib.ipMatchesAllowList("fd7a:115c:a1e0::5", ["fd7a:115c:a1e0::/48"]) === true
          && adminLib.ipMatchesAllowList("192.168.10.20", ["192.168.0.0/16/8"]) === false
          && adminLib.ipMatchesAllowList("unknown", ["0.0.0.0/0"]) === false);

      // Express 側の大文字小文字ゆれ拒否（nginx の ^~ /api/admin は大文字小文字を区別する）
      const caseVariant = await request("GET", "/api/Admin/passkey/exists");
      const caseVariant2 = await request("POST", "/api/ADMIN/login", { body: { username: "a", password: "b" } });
      const canonical = await request("GET", "/api/admin/passkey/exists");
      ok("SEC-01: /api/Admin/… /api/ADMIN/… は管理ルートに届かず 404",
        caseVariant.status === 404 && caseVariant2.status === 404,
        `variant=${caseVariant.status}/${caseVariant2.status}`);
      ok("SEC-01: 正規の綴り /api/admin/… は従来どおり届く", canonical.status === 200, `status=${canonical.status}`);

      // ---------------------------------------------------------------
      // SEC-12: CSRF（Origin: null / ヘッダ欠落のすり抜け）
      // ---------------------------------------------------------------
      const { checkCsrf } = require(path.join(projectDir, "lib", "csrf.js"));
      const RO = "https://koinoyamai.love";
      const c = (o) => checkCsrf({ method: "POST", requestOrigin: RO, ...o }).ok;
      ok("SEC-12: 別オリジンの Origin は拒否（従来どおり）", c({ origin: "https://evil.example" }) === false);
      ok("SEC-12: Origin: null + Sec-Fetch-Site: cross-site は拒否", c({ origin: "null", secFetchSite: "cross-site" }) === false);
      ok("SEC-12: Origin なし + Sec-Fetch-Site: same-site は拒否", c({ secFetchSite: "same-site" }) === false);
      ok("SEC-12: Origin: null + Sec-Fetch-Site: same-origin は許可（Referrer-Policy: no-referrer 下の同一オリジン POST）",
        c({ origin: "null", secFetchSite: "same-origin" }) === true);
      ok("SEC-12: Origin: null + Sec-Fetch-Site なし + 管理者の暗黙資格情報は拒否",
        c({ origin: "null", hasAdminAmbientCredential: true }) === false);
      ok("SEC-12: Origin: null でもクロスオリジン Referer は拒否",
        c({ origin: "null", referer: "https://evil.example/page" }) === false);
      ok("SEC-12: ブラウザ以外（Origin / Referer / Sec-Fetch-Site なし）は許可", c({}) === true);
      ok("SEC-12: GET は対象外", checkCsrf({ method: "GET", requestOrigin: RO, origin: "null", secFetchSite: "cross-site" }).ok === true);

      const csrfBody = { clientId: "regression-csrf-nonexistent", settings: { youtube: true } };
      const cs1 = await request("PATCH", "/api/update-settings", { body: csrfBody, headers: { Origin: "null", "Sec-Fetch-Site": "cross-site" } });
      const cs2 = await request("PATCH", "/api/update-settings", { body: csrfBody, headers: { Origin: "null", "Sec-Fetch-Site": "same-origin" } });
      const cs3 = await request("PATCH", "/api/update-settings", { body: csrfBody });
      const cs4 = await request("PATCH", "/api/update-settings", { body: csrfBody, headers: { Origin: "null", Cookie: "adminToken=dummy" } });
      ok("SEC-12: 実サーバーで cross-site の Origin: null を 403、same-origin とヘッダなしは通す、管理 Cookie 付き Origin: null は 403",
        cs1.status === 403 && cs2.status === 200 && cs3.status === 200 && cs4.status === 403,
        `cross=${cs1.status} same=${cs2.status} none=${cs3.status} adminNull=${cs4.status}`);

      // ---------------------------------------------------------------
      // SEC-12: Open Redirect（safeRedirect / workers/status）
      // ---------------------------------------------------------------
      const helpers = require(path.join(projectDir, "routes", "user-helpers.js"));
      const BS = String.fromCharCode(92);
      const bad = ["//evil.example", "/" + BS + "evil.example", "/\t/evil.example", "/\n/evil.example", "/..//evil.example",
        "https://evil.example", "javascript:alert(1)", "", null, undefined, {}];
      const badResults = bad.map((u) => helpers.sanitizeRedirectPath(u));
      ok("SEC-12: safeRedirect は外部・プロトコル相対・バックスラッシュ・制御文字を '/' に落とす",
        badResults.every((x) => x === "/"), JSON.stringify(badResults));
      ok("SEC-12: safeRedirect は自サイト内のパス・クエリ・フラグメントを保つ",
        helpers.sanitizeRedirectPath("/archive/?q=a&b=1#top") === "/archive/?q=a&b=1#top");
      const lo1 = await request("GET", "/auth/logout?returnTo=" + encodeURIComponent("/" + BS + "evil.example"));
      const lo2 = await request("GET", "/auth/logout?returnTo=" + encodeURIComponent("/archive/"));
      ok("SEC-12: GET /auth/logout の returnTo で外部へ飛ばない",
        lo1.status === 302 && lo1.headers.location === "/" && lo2.status === 302 && lo2.headers.location === "/archive/",
        `bad=${lo1.status} ${lo1.headers.location} good=${lo2.status} ${lo2.headers.location}`);

      const statusMod = await import(pathToFileURL(path.join(projectDir, "workers", "status", "src", "index.js")).href);
      const sr = await statusMod.handleRequest(new Request("https://koinoyamai.love/status//evil.example/x?y=1"), {}, {});
      const srLoc = sr.headers.get("Location") || "";
      ok("SEC-12: workers/status の旧パス転送は常に status.koinoyamai.love に留まる",
        sr.status === 301 && new URL(srLoc).origin === statusMod.CANONICAL_ORIGIN, `status=${sr.status} location=${srLoc}`);

      // ---------------------------------------------------------------
      // SEC-11: レート制限（/auth/* と パスキーログイン）
      // ---------------------------------------------------------------
      let passkey429 = false;
      for (let i = 0; i < 30 && !passkey429; i++) {
        const pr = await request("POST", "/api/admin/passkey/login/begin", { body: {} });
        if (pr.status === 429) passkey429 = true;
      }
      ok("SEC-11: パスキーログイン開始にレート制限が掛かる", passkey429);
      const webauthn = require(path.join(projectDir, "lib", "webauthn.js"));
      ok("SEC-11: パスキーの進行中チャレンジ数に上限がある", Number.isInteger(webauthn.MAX_FLOWS) && webauthn.MAX_FLOWS > 0);

      let auth429 = false;
      for (let i = 0; i < 80 && !auth429; i++) {
        const ar = await request("POST", "/auth/token-exchange", { body: { code: "x" } });
        if (ar.status === 429) auth429 = true;
      }
      ok("SEC-11: /auth/* の authLimiter が実際に効く（同一送信元 60 回/分）", auth429);

      // ---------------------------------------------------------------
      // SEC-03 / SEC-04: 分離 DB でユーザー名寄せと端末紐付けを検証
      // ---------------------------------------------------------------
      const db = new sqlite3.Database(path.join(tmpDir, "users.db"));
      const q = (fn, sql, params = []) => new Promise((res, rej) => db[fn](sql, params, function (e, row) { e ? rej(e) : res(fn === "run" ? this : row); }));
      helpers.initUserTables(db);
      await q("run", `CREATE TABLE IF NOT EXISTS subscriptions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, client_id TEXT NOT NULL UNIQUE, endpoint TEXT NOT NULL UNIQUE, subscription_json TEXT, settings_json TEXT DEFAULT '{}', created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
      await q("run", `CREATE TABLE IF NOT EXISTS android_devices (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, client_id TEXT NOT NULL, fcm_token TEXT NOT NULL UNIQUE, device_name TEXT, settings_json TEXT DEFAULT '{}', created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, last_seen_at DATETIME, is_debug INTEGER DEFAULT 0)`);
      await q("get", "SELECT 1");

      try {
        // SEC-03
        const gVictim = await helpers.upsertUser(db, { googleId: "g-victim", email: "victim@example.com", emailVerified: true, displayName: "V" });
        const dAttacker = await helpers.upsertDiscordUser(db, { discordId: "d-attacker", email: "victim@example.com", emailVerified: false, displayName: "A" });
        ok("SEC-03: 未確認メールの Discord ログインは同じメールの既存アカウントへ紐付かない", dAttacker.id !== gVictim.id,
          `victim=${gVictim.id} attacker=${dAttacker.id}`);
        const victimRow = await q("get", "SELECT discord_id FROM users WHERE id = ?", [gVictim.id]);
        ok("SEC-03: 既存アカウントの discord_id は書き換わらない", victimRow.discord_id === null, JSON.stringify(victimRow));

        const dPre = await helpers.upsertDiscordUser(db, { discordId: "d-pre", email: "late@example.com", emailVerified: false, displayName: "P" });
        const gLate = await helpers.upsertUser(db, { googleId: "g-late", email: "late@example.com", emailVerified: true, displayName: "L" });
        ok("SEC-03: 未確認メールで先に作られた行へ、後から来た確認済みログインを吸い寄せない", gLate.id !== dPre.id);

        const dOwner = await helpers.upsertDiscordUser(db, { discordId: "d-owner", email: "owner@example.com", emailVerified: true, displayName: "O" });
        const gOwner = await helpers.upsertUser(db, { googleId: "g-owner", email: "owner@example.com", emailVerified: true, displayName: "O" });
        ok("SEC-03: 双方確認済みメールなら従来どおり同じアカウントへ名寄せする", gOwner.id === dOwner.id, `${dOwner.id} vs ${gOwner.id}`);

        await q("run", "INSERT INTO users (google_id, email, display_name) VALUES ('g-legacy', 'legacy@example.com', 'Legacy')");
        const dLegacy = await helpers.upsertDiscordUser(db, { discordId: "d-legacy", email: "legacy@example.com", emailVerified: true, displayName: "X" });
        const legacyRow = await q("get", "SELECT id FROM users WHERE google_id = 'g-legacy'");
        ok("SEC-03: 確認状態が不明（既存 NULL）の行へはメールで名寄せしない", dLegacy.id !== legacyRow.id);

        // SEC-04（routes/user-profile.js を分離アプリで）
        const auth = require(path.join(projectDir, "src", "core", "auth.js"));
        const userProfile = require(path.join(projectDir, "routes", "user-profile.js"));
        const androidRoutes = require(path.join(projectDir, "routes", "android.js"));
        const app = express();
        app.use(express.json());
        app.use(cookieParser());
        userProfile.register(app, db);
        androidRoutes.register(app, db);
        const srv = http.createServer(app);
        const port = await new Promise((res) => srv.listen(0, "127.0.0.1", () => res(srv.address().port)));
        const call = (method, p, userId, body) => fetch(`http://127.0.0.1:${port}${p}`, {
          method,
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + auth.signToken({ userId, email: "x" }) },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }).then(async (res) => ({ status: res.status, json: await res.json().catch(() => null) }));

        try {
          const victim = gVictim.id;
          const attacker = dAttacker.id;
          const third = gLate.id;
          await q("run", "INSERT INTO subscriptions (client_id, endpoint, subscription_json, settings_json) VALUES ('cid-victim', 'https://push.example/v', '{}', ?)", [JSON.stringify({ twitcasting: false })]);
          await q("run", "INSERT INTO user_subscriptions (user_id, client_id, endpoint, subscription_json, settings_json) VALUES (?, 'cid-victim', 'https://push.example/v', '{}', '{}')", [victim]);
          await q("run", "INSERT INTO subscriptions (client_id, endpoint, subscription_json) VALUES ('cid-anon', 'https://push.example/a', '{}')");

          const l1 = await call("POST", "/api/user/link-subscription", attacker, { client_id: "cid-victim" });
          const owner1 = await q("get", "SELECT user_id FROM user_subscriptions WHERE client_id = 'cid-victim'");
          ok("SEC-04: 別ユーザーに紐付いた購読は link-subscription で奪えない（409・持ち主不変）",
            l1.status === 409 && Number(owner1.user_id) === Number(victim), `status=${l1.status} owner=${owner1.user_id}`);
          const l2 = await call("POST", "/api/user/link-subscription", victim, { client_id: "cid-victim" });
          const l3 = await call("POST", "/api/user/link-subscription", attacker, { client_id: "cid-anon" });
          ok("SEC-04: 自分の端末の再紐付けと未紐付けの匿名購読の紐付けは従来どおり成功",
            l2.status === 200 && l3.status === 200, `own=${l2.status} anon=${l3.status}`);

          const g1 = await call("GET", "/api/user/notification-settings?clientId=cid-victim", third);
          ok("SEC-04: 別ユーザーに紐付いた端末の設定を clientId 指定で読めない",
            g1.status === 200 && g1.json && g1.json.twitcasting === true, JSON.stringify(g1.json));
          const p1 = await call("PUT", "/api/user/notification-settings?clientId=cid-victim", third, { twitcasting: true });
          const s1 = await q("get", "SELECT settings_json FROM subscriptions WHERE client_id = 'cid-victim'");
          ok("SEC-04: 別ユーザーに紐付いた端末の設定を clientId 指定で書き換えられない",
            p1.status === 409 && JSON.parse(s1.settings_json).twitcasting === false, `status=${p1.status} settings=${s1.settings_json}`);

          // #341: 端末ごとに設定が違うとき、その端末に実際に届く設定を返す
          {
            const [me, other] = [victim, third];
            const add = async (cid, settings, uid) => {
              const json = JSON.stringify(settings);
              await q("run", "INSERT INTO subscriptions (client_id, endpoint, subscription_json, settings_json) VALUES (?, ?, '{}', ?)", [cid, `https://push.example/${cid}`, json]);
              if (uid) await q("run", "INSERT INTO user_subscriptions (user_id, client_id, endpoint, subscription_json, settings_json) VALUES (?, ?, ?, '{}', '{}')", [uid, cid, `https://push.example/${cid}`]);
            };
            await add("cid-second", { youtube: false, fanbox: true, customLinks: { youtube: "https://example.com/{id}" } }, me);
            await q("run", "INSERT INTO android_devices (user_id, client_id, fcm_token, settings_json) VALUES (?, 'a-own', ?, ?)", [me, "fcm-own-" + "x".repeat(24), JSON.stringify({ gipt: false })]);
            const web = await call("GET", "/api/user/notification-settings?clientId=cid-second", me);
            const app = await call("GET", "/api/user/notification-settings?clientId=a-own", me);
            const array = await call("GET", "/api/user/notification-settings?clientId=cid-second&clientId=x", me);
            ok("#341: 配列で渡された clientId は、端末の指定が無いものとして扱う", array.status === 200 && array.json.youtube === true, JSON.stringify(array));
            const foreign = await call("GET", "/api/user/notification-settings?clientId=a-own", other);
            ok("#341: GET notification-settings は指定した自分の端末（Web / Android）の設定を返し、他人の端末は返さない",
              web.json.youtube === false && web.json.twitcasting === true && app.json.gipt === false && foreign.json.gipt === true,
              JSON.stringify({ web: web.json, app: app.json, foreign: foreign.json }));

            const partial = await call("PUT", "/api/user/notification-settings?clientId=cid-second", me, { fanbox: false });
            const [first, second] = await Promise.all(["cid-victim", "cid-second"].map((cid) => q("get", "SELECT settings_json FROM subscriptions WHERE client_id = ?", [cid]).then((r) => JSON.parse(r.settings_json))));
            ok("#341: PUT notification-settings は送られた項目だけを全端末で変える（リンク設定も残す）",
              partial.status === 200 && partial.json.settings.fanbox === false && partial.json.settings.twitcasting === false && first.fanbox === false && second.fanbox === false && second.youtube === false
                && second.customLinks?.youtube === "https://example.com/{id}",
              JSON.stringify({ first, second }));

            await add("cid-unlinked", { youtube: false, twitch: false }, null);
            await call("PUT", "/api/user/notification-settings?clientId=cid-unlinked", other, { fanbox: false });
            const unlinked = JSON.parse((await q("get", "SELECT settings_json FROM subscriptions WHERE client_id = 'cid-unlinked'")).settings_json);
            ok("#341: 紐付け前の端末への PUT でも、送っていない項目を既定値に戻さない",
              unlinked.fanbox === false && unlinked.youtube === false && unlinked.twitch === false, JSON.stringify(unlinked));
          }

          const tokV = "fcm-victim-" + "x".repeat(24);
          const tokFree = "fcm-free-" + "x".repeat(24);
          await q("run", "INSERT INTO android_devices (user_id, client_id, fcm_token) VALUES (?, 'a-victim', ?)", [victim, tokV]);
          await q("run", "INSERT INTO android_devices (user_id, client_id, fcm_token) VALUES (NULL, 'a-free', ?)", [tokFree]);
          const a1 = await call("POST", "/api/android/link-user", attacker, { fcmToken: tokV });
          const a1c = await call("POST", "/api/android/link-user", attacker, { clientId: "a-victim" });
          const aBlank = await call("POST", "/api/android/link-user", attacker, { fcmToken: "   ", clientId: "  " });
          const aOwner = await q("get", "SELECT user_id FROM android_devices WHERE fcm_token = ?", [tokV]);
          ok("SEC-04: 別ユーザーの Android 端末を fcmToken / clientId で付け替えられない",
            a1.status === 409 && a1c.status === 409 && Number(aOwner.user_id) === Number(victim),
            `fcm=${a1.status} cid=${a1c.status} owner=${aOwner.user_id}`);
          ok("SEC-04: 空白だけの Android link-user 識別子は拒否する", aBlank.status === 400, `status=${aBlank.status}`);
          const registerBefore = await q("get", "SELECT client_id, device_name, settings_json, user_id FROM android_devices WHERE fcm_token = ?", [tokV]);
          const aRegister = await call("POST", "/api/android/register", attacker, {
            fcmToken: tokV,
            clientId: "a-attacker",
            deviceName: "attacker-device",
            settings: { twitcasting: true },
          });
          const registerAfter = await q("get", "SELECT client_id, device_name, settings_json, user_id FROM android_devices WHERE fcm_token = ?", [tokV]);
          ok("SEC-04: 別ユーザーの fcmToken で Android register を上書きできない（409・全属性不変）",
            aRegister.status === 409
              && JSON.stringify(registerAfter) === JSON.stringify(registerBefore),
            `status=${aRegister.status} before=${JSON.stringify(registerBefore)} after=${JSON.stringify(registerAfter)}`);
          const a2 = await call("POST", "/api/android/link-user", attacker, { fcmToken: tokFree });
          const a3 = await call("POST", "/api/android/link-user", victim, { fcmToken: tokV });
          ok("SEC-04: 未紐付け端末の紐付け・自分の端末の再紐付けは成功",
            a2.status === 200 && a2.json.updated === true && a3.status === 200 && a3.json.updated === true,
            `free=${a2.status}/${a2.json && a2.json.updated} own=${a3.status}/${a3.json && a3.json.updated}`);
        } finally {
          await new Promise((res) => srv.close(res));
        }
      } finally {
        try { db.close(); } catch (_) {}
      }

      // ---------------------------------------------------------------
      // MCP: MCP_API_KEY 未設定でも発行キーの利用を記録する（全許可は維持）
      // ---------------------------------------------------------------
      {
        const apiKeys = require(path.join(projectDir, "services", "api-keys.js"));
        const mcp = require(path.join(projectDir, "routes", "mcp.js"));
        const kdb = new sqlite3.Database(path.join(tmpDir, "keys.db"));
        apiKeys.createTables(kdb);
        const kget = (sql, p = []) => new Promise((res, rej) => kdb.get(sql, p, (e, row) => (e ? rej(e) : res(row || null))));
        const app = express();
        app.use(express.json());
        mcp.register(app, kdb, {
          client: { searchTimeoutMs: 1000, fetchJson: async () => ({ ok: true, status: 200, body: { total_hits: 0, videos: {} } }) },
          searchRateBuckets: new Map(),
          skipSnapshots: true,
        });
        const srv = http.createServer(app);
        const port = await new Promise((res) => srv.listen(0, "127.0.0.1", () => res(srv.address().port)));
        const savedKey = process.env.MCP_API_KEY;
        try {
          delete process.env.MCP_API_KEY;
          const issued = await apiKeys.issueApiKey(kdb, { label: "regression-48" });
          const list = (authz) => fetch(`http://127.0.0.1:${port}/api/mcp`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(authz ? { Authorization: authz } : {}) },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
          }).then((res) => res.status);
          const st = await list("Bearer " + issued.apiKey);
          let lastUsed = null;
          for (let i = 0; i < 20 && !lastUsed; i++) {
            const row = await kget("SELECT last_used_at FROM api_keys WHERE key_hash = ?", [apiKeys.hashApiKey(issued.apiKey)]);
            lastUsed = row && row.last_used_at;
            if (!lastUsed) await ctx.sleep(100);
          }
          ok("MCP: MCP_API_KEY 未設定でも発行キーの提示で last_used_at を記録する", st === 200 && Boolean(lastUsed), `status=${st} last_used_at=${lastUsed}`);
          const st2 = await list("Bearer not-an-issued-key");
          const st3 = await list();
          ok("MCP: 未設定時の全許可（不正 Bearer・ヘッダなし）は維持", st2 === 200 && st3 === 200, `bad=${st2} none=${st3}`);
        } finally {
          if (savedKey === undefined) delete process.env.MCP_API_KEY; else process.env.MCP_API_KEY = savedKey;
          await new Promise((res) => srv.close(res));
          try { kdb.close(); } catch (_) {}
        }
      }

      // ---------------------------------------------------------------
      // SEC-01 / SEC-05: nginx テンプレートの不変条件（静的検査）
      // ---------------------------------------------------------------
      const tmplDir = path.join(projectDir, "scripts", "nginx", "templates");
      const mainConf = stripNginxComments(fs.readFileSync(path.join(tmplDir, "nginx.conf.tmpl"), "utf8"));
      const testConf = stripNginxComments(fs.readFileSync(path.join(tmplDir, "mai-test.conf.tmpl"), "utf8"));

      const aliasMismatch = [];
      for (const conf of [mainConf, testConf]) {
        for (const b of extractBlocks(conf, /location\s+(\^~\s+|=\s+)?([^\s{~]+)\s*\{/)) {
          const loc = b.head[2];
          const alias = /^\s*alias\s+([^;]+);/m.exec(b.body);
          if (!alias) continue;
          const target = alias[1].trim();
          const exact = (b.head[1] || "").trim() === "=";
          if (!exact && target.endsWith("/") && !loc.endsWith("/")) aliasMismatch.push(`${loc} -> ${target}`);
        }
      }
      ok("SEC-05: 前方一致 location と alias の末尾スラッシュが一致している（親ディレクトリ参照の防止）",
        aliasMismatch.length === 0, aliasMismatch.join(", "));

      const servers = extractBlocks(mainConf, /(^|\n)\s*server\s*\{/);
      const publicVhost = servers.find((s) => /server_name\s+koinoyamai\.love\s*;/.test(s.body));
      const tailnetVhost = servers.find((s) => /server_name\s+\$\{TAILNET_HOSTNAME\}\s*;/.test(s.body));
      ok("nginx テンプレートから公開 vhost と tailnet vhost を特定できる", Boolean(publicVhost && tailnetVhost));
      if (publicVhost && tailnetVhost) {
        for (const [name, vh] of [["公開", publicVhost], ["tailnet", tailnetVhost]]) {
          ok(`SEC-01: ${name} vhost に /api/admin の大文字小文字ゆれを拒否する location ~* がある`,
            /location\s+~\*\s+\^\/api\/admin\s*\{\s*deny\s+all;\s*\}/.test(vh.body));
        }
        const leaky = extractBlocks(publicVhost.body, /location\s+(\^~\s+)?(\/api\/|\/api\/admin|\/auth\/)\s*\{/)
          .filter((b) => /proxy_pass\s+http:\/\/127\.0\.0\.1:8080/.test(b.body))
          .filter((b) => !/proxy_set_header\s+X-Tailnet-Admin\s+""\s*;/.test(b.body))
          .map((b) => b.head[2]);
        ok("SEC-01: 公開 vhost の Express 向け location はクライアント由来の X-Tailnet-Admin を消している",
          leaky.length === 0, leaky.join(", "));
        const publicAdmin = extractBlocks(publicVhost.body, /location\s+\^~\s+\/api\/admin\s*\{/);
        const publicAdminHeaders = [
          /proxy_set_header\s+X-Forwarded-For\s+\$remote_addr\s*;/,
          /proxy_set_header\s+X-Real-IP\s+\$remote_addr\s*;/,
          /proxy_set_header\s+CF-Connecting-IP\s+""\s*;/,
        ];
        ok("SEC-01: 公開 vhost の /api/admin は IP 系ヘッダを nginx の送信元へ固定する",
          publicAdmin.length === 1 && publicAdminHeaders.every((re) => re.test(publicAdmin[0].body)));
        const testExpress = extractBlocks(testConf, /location\s+(\^~\s+|=\s+)?([^\s{~]+)\s*\{/)
          .filter((b) => /proxy_pass\s+http:\/\/127\.0\.0\.1:8081(?:\/|\s|;)/.test(b.body));
        const testLeaky = testExpress
          .filter((b) => !/proxy_set_header\s+X-Tailnet-Admin\s+""\s*;/.test(b.body)
            || !/proxy_set_header\s+X-Forwarded-For\s+\$proxy_add_x_forwarded_for\s*;/.test(b.body))
          .map((b) => b.head[2]);
        ok("SEC-01: staging の全 Express 向け proxy_pass は tailnet ヘッダを消し X-Forwarded-For を設定する",
          testExpress.length > 0 && testLeaky.length === 0, testLeaky.join(", "));
        const pushwebLogin = extractBlocks(tailnetVhost.body, /location\s+(\^~\s+|=\s+)?\/pushweb\/login\S*\s*\{/);
        ok("SEC-05: /pushweb/login は管理ログインを IP 制限なしで配信しない（/admin/login/ へ転送のみ）",
          pushwebLogin.length > 0 && pushwebLogin.every((b) => !/\balias\b|\broot\b/.test(b.body) && /return\s+301\s+\/admin\/login\/;/.test(b.body)));
      }
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  },
};
