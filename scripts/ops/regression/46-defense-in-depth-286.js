"use strict";
// 回帰テスト [46] #286 多層防御の取りこぼし
// - nginx: 非管理 /api/ と公開 vhost の /api/・/api/admin でクライアント由来の X-Tailnet-Admin を空値で上書きする
// - pi-vector-service: リクエストごとは appendPoints の追記のみ（全量の同期書き換えをしない）、
//   認証は定数時間比較、API_KEY 未設定時は loopback のみ・外部 HOST 指定時は起動拒否（PR #295 / #296 と統合）
// - OAuth 認可 URL（state 入り）をログに出さない
// - Android: データ抽出ルールでクラウドバックアップとデバイス間転送の両方を除外する
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function request(port, method, pathname, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const buf = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: "127.0.0.1", port, method, path: pathname,
      headers: { "content-type": "application/json", ...(buf ? { "content-length": buf.length } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on("error", reject);
    req.end(buf || undefined);
  });
}

async function startService(serverPath, env) {
  const port = await freePort();
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, HOST: "", API_KEY: "", ...env, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const r = await request(port, "GET", "/health");
      if (r.status === 200) return { port, child, getLog: () => log };
    } catch { /* 起動待ち */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error("pi-vector-service が起動しませんでした: " + log.slice(0, 300));
}

function stopService(svc) {
  return new Promise((resolve) => {
    if (!svc || svc.child.exitCode !== null) return resolve();
    svc.child.once("exit", () => resolve());
    svc.child.kill();
  });
}

function waitExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve(child.exitCode);
    const timer = setTimeout(() => { child.kill(); resolve(null); }, timeoutMs);
    child.once("exit", (code) => { clearTimeout(timer); resolve(code); });
  });
}

// nginx テンプレートから `location <match> {` の本体（対応する `}` まで）を取り出す
function locationBlocks(src, matcher) {
  const out = [];
  const re = new RegExp("location\\s+" + matcher + "\\s*\\{", "g");
  let m;
  while ((m = re.exec(src))) {
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < src.length && depth > 0; i++) {
      if (src[i] === "{") depth++;
      else if (src[i] === "}") depth--;
    }
    out.push({ index: m.index, body: src.slice(m.index + m[0].length, i - 1) });
  }
  return out;
}

module.exports = {
  id: 46,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[46] #286 多層防御（nginx ヘッダ上書き・pi-vector 追記方式・ログ・Android バックアップ）");

    // ---- nginx: X-Tailnet-Admin ----
    const tmpl = fs.readFileSync(path.join(projectDir, "scripts", "nginx", "templates", "nginx.conf.tmpl"), "utf8");
    const serverStarts = [];
    for (const m of tmpl.matchAll(/server_name\s+([^;]+);/g)) serverStarts.push({ index: m.index, name: m[1].trim() });
    const vhostOf = (index) => {
      let name = "";
      for (const s of serverStarts) if (s.index < index) name = s.name;
      return name;
    };
    const apiBlocks = locationBlocks(tmpl, "/api/").map((b) => ({ ...b, vhost: vhostOf(b.index) }));
    const adminBlocks = locationBlocks(tmpl, "\\^~\\s+/api/admin").map((b) => ({ ...b, vhost: vhostOf(b.index) }));
    const blanks = (body) => /proxy_set_header\s+X-Tailnet-Admin\s+""\s*;/.test(body);
    const setsSecret = (body) => /proxy_set_header\s+X-Tailnet-Admin\s+\$tailnet_admin\s*;/.test(body);

    ok(
      "nginx: すべての location /api/ が X-Tailnet-Admin を空値で上書きし、秘密値を付けない",
      apiBlocks.length >= 3 && apiBlocks.every((b) => blanks(b.body) && !setsSecret(b.body)),
      JSON.stringify(apiBlocks.map((b) => ({ vhost: b.vhost, blank: blanks(b.body), secret: setsSecret(b.body) })))
    );
    const tailnetAdmin = adminBlocks.filter((b) => b.vhost.includes("TAILNET_HOSTNAME"));
    const publicAdmin = adminBlocks.filter((b) => !b.vhost.includes("TAILNET_HOSTNAME"));
    ok(
      "nginx: tailnet 自動認証の秘密値は tailnet vhost の IP 制限付き ^~ /api/admin だけで付与する",
      tailnetAdmin.length === 1 && setsSecret(tailnetAdmin[0].body) && /deny all;/.test(tailnetAdmin[0].body) &&
        (tmpl.match(/X-Tailnet-Admin\s+\$tailnet_admin/g) || []).length === 1
    );
    // 公開 vhost のうち、本 PR で対象とした mai.honna-yuzuki.com は空上書き済み
    // （koinoyamai.love vhost の /api/admin は PR #294 が同じ方針で対応する）
    const maiAdmin = publicAdmin.filter((b) => b.vhost === "mai.honna-yuzuki.com");
    ok(
      "nginx: 公開 vhost（mai.honna-yuzuki.com）の ^~ /api/admin も X-Tailnet-Admin を空値で上書きする",
      maiAdmin.length === 1 && blanks(maiAdmin[0].body) && !setsSecret(maiAdmin[0].body)
    );

    // ---- pi-vector-service ----
    const serverPath = path.join(projectDir, "pi-vector-service", "server.js");
    const src = fs.readFileSync(serverPath, "utf8");
    const reqHandler = (src.match(/http\.createServer\(async \(req, res\) => \{([\s\S]*?)\n\}\);/) || [])[1] || "";
    ok(
      "pi-vector: リクエスト処理は appendPoints で追記し、全量書き換え（persistAll / writeFileAtomic / renameSync）をしない",
      reqHandler.includes("appendPoints(") && !/persistAll|writeFileAtomic|writeFileSync|renameSync/.test(reqHandler) &&
        !/function persistAll/.test(src)
    );
    ok(
      "pi-vector: crypto の require は 1 回だけ（並行 PR 統合時の二重宣言なし）",
      (src.match(/require\("crypto"\)/g) || []).length === 1
    );
    const pv = require(serverPath);
    ok(
      "pi-vector: API キー比較は定数時間（timingSafeEqual）で、空キー・長さ違いを拒否する",
      /timingSafeEqual/.test(src) &&
        pv.isAuthorized("k-123", "k-123") === true &&
        pv.isAuthorized("k-124", "k-123") === false &&
        pv.isAuthorized("k-1234", "k-123") === false &&
        pv.isAuthorized("", "") === false
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-vector-286-"));
    let svc = null;
    try {
      // API_KEY 未設定 + 外部 HOST 指定は起動拒否（非 0 終了）
      const refused = spawn(process.execPath, [serverPath], {
        env: { ...process.env, API_KEY: "", HOST: "0.0.0.0", PORT: String(await freePort()), DATA_FILE: path.join(tmpDir, "refused.jsonl") },
        stdio: "ignore",
      });
      const refusedCode = await waitExit(refused, 10000);
      ok("pi-vector: API_KEY 未設定で外部 HOST を指定すると起動を拒否する", refusedCode !== null && refusedCode !== 0, `exit=${refusedCode}`);

      // API_KEY 未設定は loopback のみで起動する
      svc = await startService(serverPath, { DATA_FILE: path.join(tmpDir, "loopback.jsonl") });
      ok("pi-vector: API_KEY 未設定は 127.0.0.1 で待ち受ける", /listening on 127\.0\.0\.1:/.test(svc.getLog()), svc.getLog().slice(0, 200));
      await stopService(svc);
      svc = null;

      // API_KEY 設定時: 誤キーは 401、正キーの upsert は既存ファイルの末尾へ追記（先頭はそのまま）
      const key = "regression-286-" + process.pid;
      const dataFile = path.join(tmpDir, "vectors.jsonl");
      svc = await startService(serverPath, { API_KEY: key, HOST: "127.0.0.1", DATA_FILE: dataFile });
      const pts = (start, n) => Array.from({ length: n }, (_, i) => ({ id: start + i, vector: [1, (start + i) / 100, 0.5], payload: { n: start + i } }));
      const bad = await request(svc.port, "PUT", "/points", { collection: "c286", points: pts(1, 1) }, { "x-api-key": key + "x" });
      const missing = await request(svc.port, "PUT", "/points", { collection: "c286", points: pts(1, 1) });
      const first = await request(svc.port, "PUT", "/points", { collection: "c286", points: pts(1, 3) }, { "x-api-key": key });
      const before = fs.readFileSync(dataFile);
      const second = await request(svc.port, "PUT", "/points", { collection: "c286", points: pts(1, 1).concat(pts(10, 2)) }, { "x-api-key": key });
      const after = fs.readFileSync(dataFile);
      const lines = after.toString("utf8").split("\n").filter((l) => l.trim());
      ok(
        "pi-vector: 誤キー・キー無しは 401、正キーは 200",
        bad.status === 401 && missing.status === 401 && first.status === 200 && second.status === 200,
        JSON.stringify({ bad: bad.status, missing: missing.status, first: first.status, second: second.status })
      );
      ok(
        "pi-vector: 同一 id の更新を含む upsert も既存内容を書き換えず末尾へ追記する（コンパクションは起動時のみ）",
        after.length > before.length && after.subarray(0, before.length).equals(before) && lines.length === 3 + 3,
        `lines=${lines.length}`
      );
      await stopService(svc);
      svc = null;

      // 再起動時のコンパクションで重複 id が後勝ちで畳まれる
      svc = await startService(serverPath, { API_KEY: key, HOST: "127.0.0.1", DATA_FILE: dataFile });
      const compacted = fs.readFileSync(dataFile, "utf8").split("\n").filter((l) => l.trim());
      const health = await request(svc.port, "GET", "/health");
      ok(
        "pi-vector: 再起動時のコンパクションで重複 id を畳む（5 点）",
        compacted.length === 5 && health.status === 200 && health.json && health.json.points === 5,
        `lines=${compacted.length} points=${health.json && health.json.points}`
      );
    } finally {
      await stopService(svc);
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 後片付け失敗は無視 */ }
    }

    // ---- OAuth 認可 URL をログに出さない ----
    const authSrc = fs.readFileSync(path.join(projectDir, "src", "core", "auth.js"), "utf8");
    const userAuthSrc = fs.readFileSync(path.join(projectDir, "routes", "user-auth.js"), "utf8");
    ok(
      "OAuth 認可 URL（state 入り）をログに出さない（src/core/auth.js・routes/user-auth.js）",
      !/console\.(log|info|debug|warn)\([^)]*\b(authUrl|finalUrl)\b/.test(authSrc + "\n" + userAuthSrc) &&
        !/Full Redirect URL|AUTH URL GENERATED/.test(authSrc + "\n" + userAuthSrc)
    );

    // ---- Android: バックアップ・デバイス間転送の除外 ----
    const appDir = path.join(projectDir, "mai_notification", "app", "src", "main");
    const manifest = fs.readFileSync(path.join(appDir, "AndroidManifest.xml"), "utf8");
    // XML コメント内の記述（サンプルの <include> 等）を判定に含めないよう、コメント外の区間だけを連結する。
    // 置換ではなく先頭から走査して区間を拾う。閉じていないコメント以降は捨てる（＝判定は失敗側に倒れる）。
    const stripXmlComments = (xml) => {
      const parts = [];
      let pos = 0;
      while (pos < xml.length) {
        const open = xml.indexOf("<!--", pos);
        if (open === -1) {
          parts.push(xml.slice(pos));
          break;
        }
        parts.push(xml.slice(pos, open));
        const close = xml.indexOf("-->", open + 4);
        if (close === -1) break;
        pos = close + 3;
      }
      return parts.join("");
    };
    const rules = stripXmlComments(fs.readFileSync(path.join(appDir, "res", "xml", "data_extraction_rules.xml"), "utf8"));
    const section = (tag) => (rules.match(new RegExp("<" + tag + ">([\\s\\S]*?)</" + tag + ">")) || [])[1] || "";
    const excludesAll = (body) =>
      ["root", "file", "database", "sharedpref", "external"].every((d) => new RegExp(`<exclude\\s+domain="${d}"\\s+path="\\."\\s*/>`).test(body)) &&
      !/<include\b/.test(body);
    ok(
      "Android: allowBackup=false かつ dataExtractionRules が cloud-backup / device-transfer の両方で全ドメインを除外する",
      /android:allowBackup="false"/.test(manifest) && /android:dataExtractionRules="@xml\/data_extraction_rules"/.test(manifest) &&
        excludesAll(section("cloud-backup")) && excludesAll(section("device-transfer"))
    );
  },
};
