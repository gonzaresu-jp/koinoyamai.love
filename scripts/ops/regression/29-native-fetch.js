"use strict";
// 回帰テスト [29] 標準 fetch への移行（node-fetch・body-parser・querystring(npm) を外した）
//
// node-fetch v2 独自のオプション（timeout / agent）や body.buffer() は、標準 fetch では
// **エラーにならず黙って無視される**。タイムアウトが消えて通知送信が止まり続ける、を防ぐため静的に確かめる。
const fs = require("fs");
const path = require("path");

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "vendor", "archive"]);
function listJs(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listJs(p, out);
    else if (/\.(c?js|mjs)$/.test(e.name)) out.push(p);
  }
  return out;
}

module.exports = {
  id: 29,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[29] 標準 fetch への移行");
    const roots = ["main.js", "routes", "services", "src", "weekly", "scripts"].map((r) => path.join(projectDir, r));
    const files = roots.flatMap((r) => (fs.existsSync(r) && fs.statSync(r).isDirectory() ? listJs(r) : fs.existsSync(r) ? [r] : []))
      .filter((f) => !f.includes(`${path.sep}regression${path.sep}`));
    const rel = (f) => path.relative(projectDir, f).replace(/\\/g, "/");

    const pkg = JSON.parse(fs.readFileSync(path.join(projectDir, "package.json"), "utf8"));
    const removed = ["node-fetch", "body-parser", "querystring"];
    ok("package.json の依存から node-fetch・body-parser・querystring を外した", removed.every((m) => !(m in (pkg.dependencies || {}))));

    const bad = [];
    for (const f of files) {
      const src = fs.readFileSync(f, "utf8");
      if (/require\(\s*['"](node-fetch|body-parser)['"]\s*\)|import\(\s*['"]node-fetch['"]\s*\)/.test(src)) bad.push(`${rel(f)}: require`);
      // fetch( … ) の呼び出しの中に timeout: / agent が残っていないか（ざっくり、呼び出しから 40 行以内の閉じ括弧まで）
      const re = /\bfetch\(/g;
      let m;
      while ((m = re.exec(src))) {
        const seg = src.slice(m.index, m.index + 2000);
        const end = seg.indexOf("})");
        const call = end >= 0 ? seg.slice(0, end) : seg;
        if (/^\s*timeout\s*:/m.test(call) || /[{,]\s*timeout\s*:/.test(call)) bad.push(`${rel(f)}: fetch の timeout`);
        if (/^\s*agent\s*[,:]/m.test(call)) bad.push(`${rel(f)}: fetch の agent`);
      }
      if (/\.buffer\(\)/.test(src) && /\bfetch\(/.test(src)) bad.push(`${rel(f)}: body.buffer()`);
    }
    ok("node-fetch 独自のオプション（timeout / agent / buffer()）を標準 fetch に渡していない", bad.length === 0, bad.slice(0, 5).join(" / "));

    // 標準 fetch のタイムアウトが実際に効く（AbortSignal.timeout）
    const http = require("http");
    const srv = http.createServer(() => { /* 応答しない */ });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const t0 = Date.now();
    let err = null;
    try { await fetch(`http://127.0.0.1:${srv.address().port}/`, { signal: AbortSignal.timeout(300) }); } catch (e) { err = e; }
    srv.closeAllConnections && srv.closeAllConnections();
    srv.close();
    ok("AbortSignal.timeout で応答しない相手を打ち切れる", err && err.name === "TimeoutError" && Date.now() - t0 < 5000, err && err.name);

    // 接続エラーの再試行判定: 標準 fetch はコードを err.cause に入れる
    let refused = null;
    const dead = http.createServer();
    await new Promise((r) => dead.listen(0, "127.0.0.1", r));
    const port = dead.address().port;
    await new Promise((r) => dead.close(r));
    try { await fetch(`http://127.0.0.1:${port}/`); } catch (e) { refused = e; }
    const causeInfo = refused && refused.cause ? ` ${refused.cause.code || ""} ${refused.cause.message || ""}` : "";
    ok("接続拒否のコード（ECONNREFUSED）は err.cause から取れる", /ECONNREFUSED/.test(causeInfo), refused && refused.message);
    for (const f of ["src/scrapers/twitcasting.js", "src/scrapers/twitter.js"]) {
      const src = fs.readFileSync(path.join(projectDir, f), "utf8");
      ok(`${f} の再試行判定が err.cause を見る`, /\.test\(m \+ causeInfo\)/.test(src) && /err\.cause/.test(src));
    }
    const yt = fs.readFileSync(path.join(projectDir, "src/scrapers/youtube.js"), "utf8");
    ok("YouTube の WebSub は express.text で本文を受け取る", /express\.text\(\{ type: '\*\/\*' \}\)/.test(yt));
  },
};
