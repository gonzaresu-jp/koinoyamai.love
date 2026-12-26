"use strict";
// 回帰テスト [52] まいちゃんのお部屋の3Dデータの鍵（/api/mai-room/*）
const fs = require("fs");
const os = require("os");
const path = require("path");
const { randomBytes } = require("crypto");

module.exports = {
  id: 52,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[52] まいちゃんのお部屋の3Dデータの鍵（/api/mai-room/*）");
    const { createVault, seal, open } = require(path.join(projectDir, "services", "mai-room-vault.js"));
    const { register, sameSite, note, gate } = require(path.join(projectDir, "routes", "mai-room.js"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mai-room-"));
    try {
      let t = 1000;
      const vault = createVault(dir, { now: () => t });
      ok("データが無い時は鍵を渡さない", vault.enter() === null);

      const key = randomBytes(32);
      const body = Buffer.from("model-data-for-test");
      fs.writeFileSync(path.join(dir, "x.bin"), seal(key, "a", body));
      fs.writeFileSync(path.join(dir, "vault.json"), JSON.stringify({ key: key.toString("hex"), private: { a: "x.bin" }, roomKey: "00", room: {} }));

      const one = vault.enter();
      const two = vault.enter();
      ok("保管用の鍵は渡さず、鍵と呼び名は入室ごとに違う", one.k !== key.toString("hex") && one.k !== two.k && one.p.a !== two.p.a && one.t !== two.t);
      const got = vault.take(one.t, one.p.a);
      ok("受け取った鍵で元に戻る", !got.includes(body) && open(Buffer.from(one.k, "hex"), one.p.a, got).equals(body));
      ok("ほかの人の鍵・呼び名では受け取れない", vault.take(one.t, two.p.a) === null && vault.take("x", one.p.a) === null && vault.take(undefined, one.p.a) === null);
      const broken = Buffer.from(got);
      broken[broken.length - 1] ^= 1;
      const fails = (fn) => { try { fn(); return false; } catch { return true; } };
      ok("壊れたデータ・違う鍵・違う名前では開けない",
        fails(() => open(Buffer.from(one.k, "hex"), one.p.a, broken))
          && fails(() => open(Buffer.from(two.k, "hex"), one.p.a, got))
          && fails(() => open(Buffer.from(one.k, "hex"), two.p.a, got)));
      vault.take(one.t, one.p.a);
      ok("3回目は受け取れない", vault.take(one.t, one.p.a) === null);
      t += 3 * 60 * 1000;
      ok("3分たつと受け取れない", vault.take(two.t, two.p.a) === null);

      const req = (h) => ({ get: (n) => h[n] });
      ok("他のサイトからの呼び出しを断る", sameSite(req({ "sec-fetch-site": "same-origin" })) && !sameSite(req({ "sec-fetch-site": "cross-site" })) && !sameSite(req({})) && !sameSite({ ...req({ "sec-fetch-site": "cross-site" }), method: "GET" }) && sameSite(req({ origin: "https://koinoyamai.love", host: "koinoyamai.love" })) && !sameSite(req({ origin: "https://evil.example", host: "koinoyamai.love" })));

      const full = createVault(dir, { maxTickets: 1 });
      const first = full.enter();
      ok("満員の時は新しい人を断り、入室中の人の鍵は消さない", full.enter() === null && full.take(first.t, first.p.a) !== null);

      const file = path.join(dir, "vault.json");
      const saved = fs.readFileSync(file, "utf8");
      const err = console.error;
      console.error = () => {};
      try {
        fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(saved), private: { a: "missing.bin" } }));
        ok("差し替えの途中は例外にせず、前のデータを渡し続ける（無ければ準備中）", vault.enter() !== null && createVault(dir).enter() === null);
      } finally {
        console.error = err;
        fs.writeFileSync(file, saved);
      }

      // 本番以外では、管理者ログインが無いと何も渡さない
      const { requireAuth } = require(path.join(projectDir, "lib", "admin.js"));
      ok("本番と明示された時だけ公開し、検証環境・設定もれでは管理者認証を掛ける",
        gate("development") === requireAuth && gate("") === requireAuth && gate("test") === requireAuth && gate("production") !== requireAuth);
      const routes = [];
      const app = { post: (...a) => routes.push(a), get: (...a) => routes.push(a) };
      const auth = () => {};
      register(app, { vault, auth });
      ok("2つの入口の両方で、データを渡す処理の前に認証がある", routes.length === 2 && routes.every((r) => r.indexOf(auth) > 0 && r.indexOf(auth) === r.length - 2));
      const conf = fs.readFileSync(path.join(projectDir, "scripts", "nginx", "templates", "mai-test.conf.tmpl"), "utf8").replace(/#.*$/gm, "");
      const block = /location \^~ \/api\/mai-room\/ \{([^}]*)\}/.exec(conf);
      ok("staging の nginx でもログインゲートが効く", !!block && /auth_request \/_gate;/.test(block[1]) && !/auth_request off/.test(block[1]));

      const lines = [];
      const log = console.log;
      console.log = (x) => lines.push(x);
      try {
        note("enter", { ip: "203.0.113.1", headers: {}, socket: {}, get: (n) => (n === "user-agent" ? "x\n[mai-room] fake" : undefined) });
      } finally {
        console.log = log;
      }
      ok("記録は1行で、改行を混ぜて行を偽れない", lines.length === 1 && !lines[0].includes("\n"));
      const js = fs.readdirSync(path.join(projectDir, "webui", "mai-room", "assets")).filter((f) => f.endsWith(".js")).map((f) => fs.readFileSync(path.join(projectDir, "webui", "mai-room", "assets", f), "utf8")).join("\n");
      ok("ページのプログラムに、鍵らしい文字列と計測用の送信が無い", !/["'`][0-9a-f]{64}["'`]/i.test(js) && !js.includes("MAI_REPORT"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
};
