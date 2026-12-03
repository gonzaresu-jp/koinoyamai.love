"use strict";
// 回帰テスト [29] 標準 fetch への移行（node-fetch・body-parser・querystring(npm) を外した）
//
// node-fetch v2 独自のオプション（timeout / agent）や body.buffer() は、標準 fetch では
// **エラーにならず黙って無視される**。タイムアウトが消えて通知送信が止まり続ける、を防ぐため静的に確かめる。
const fs = require("fs");
const path = require("path");

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "vendor"]);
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
      // fetch( … ) の呼び出し全体（括弧の対応を数えて切り出す）に timeout: / agent が残っていないか
      const re = /\bfetch\(/g;
      let m;
      while ((m = re.exec(src))) {
        let depth = 0, i = m.index + "fetch".length;
        for (; i < src.length; i++) {
          const c = src[i];
          if (c === "(" || c === "{" || c === "[") depth++;
          else if (c === ")" || c === "}" || c === "]") { depth--; if (depth === 0) break; }
        }
        const call = src.slice(m.index, i + 1);
        if (/[{,\s]timeout\s*:/.test(call)) bad.push(`${rel(f)}: fetch の timeout`);
        if (/[{,\s]agent\s*[,:}]/.test(call)) bad.push(`${rel(f)}: fetch の agent`);
        for (const k of ["compress", "follow", "size", "highWaterMark"]) {
          if (new RegExp(`[{,\\s]${k}\\s*:`).test(call)) bad.push(`${rel(f)}: fetch の ${k}`);
        }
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
      const line = src.split("\n").find((l) => /const transient = \//.test(l)) || "";
      const reSrc = (line.match(/= \/(.+)\/i\.test\(m \+ causeInfo\)/) || [])[1];
      const transient = reSrc ? new RegExp(reSrc, "i") : null;
      const cases = [`fetch failed${causeInfo}`, "fetch failed UND_ERR_SOCKET other side closed", "fetch failed UND_ERR_CONNECT_TIMEOUT Connect Timeout Error"];
      ok(`${f} の再試行判定が err.cause を見て、接続拒否・切断・接続タイムアウトを再試行する`,
        /err\.cause/.test(src) && transient && cases.every((c) => transient.test(c)) && !transient.test("The operation was aborted due to timeout"));
    }
    // 本文を中継するストリームは、タイムアウトや上流の切断で error になってもプロセスを落とさない
    const rag = fs.readFileSync(path.join(projectDir, "routes/rag.js"), "utf8");
    const speak = rag.slice(rag.indexOf("const ttsUrl"), rag.indexOf("src.pipe(res)") + 20);
    ok("TTS の中継: 中継中はタイムアウトしない・ストリームの error を拾う",
      !/signal:\s*AbortSignal\.timeout/.test(speak) && /clearTimeout\(ttsTimer\)/.test(speak) && /src\.on\("error"/.test(speak));
    // 実地: Readable.fromWeb のストリームが中断されたとき、error を拾えばプロセスは落ちない
    {
      const { Readable } = require("stream");
      const ac = new AbortController();
      const web = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("data: x\n\n")); ac.signal.addEventListener("abort", () => c.error(new Error("aborted"))); } });
      const src = Readable.fromWeb(web);
      let caught = false;
      src.on("error", () => { caught = true; });
      src.resume();
      ac.abort();
      await new Promise((r) => setTimeout(r, 50));
      ok("中継ストリームの error は error リスナーで拾える", caught);
    }
    const yt = fs.readFileSync(path.join(projectDir, "src/scrapers/youtube.js"), "utf8");
    ok("YouTube の WebSub は express.text で本文を受け取る", /express\.text\(\{ type: '\*\/\*' \}\)/.test(yt));
  },
};
