"use strict";
// 回帰テスト [44] pi-vector-service（pi-vector-service/server.js）の本文上限と JSONL 追記
// - 既定の本文上限で、呼び出し側の通常バッチ（768 次元 × 100 / 200 点）と MAX_POINTS_PER_REQUEST（1000 点）が通る
// - 上限超過は 413 + Connection: close（Content-Length 申告 / chunked の両方）
// - 追記は既存ファイルを読み直さず appendFileSync で行い、全量書き換え（一時ファイル + rename）は起動時のみ
// - 再起動時のコンパクションで、途中で切れた最終行を捨てて読み込める
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const DIM = 768;
const API_KEY = "regression-pi-vector-" + process.pid;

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

function makePoints(n, startId) {
  const payload = {
    source: "minutes",
    topic: "回帰テストの話題".repeat(5),
    summary: "要約本文".repeat(100),
    facts: "事実".repeat(150),
    title: "配信タイトル".repeat(10),
    url: "https://www.youtube.com/watch?v=abcdefghijk&t=1",
  };
  const points = [];
  for (let i = 0; i < n; i++) {
    const vector = new Array(DIM);
    // 実際の埋め込み（float32 由来）と同程度の桁数になるよう fround する
    for (let d = 0; d < DIM; d++) vector[d] = Math.fround(Math.sin(startId + i + d * 0.37) * 0.08);
    points.push({ id: startId + i, vector, payload: { ...payload, ref_id: startId + i } });
  }
  return points;
}

function request(port, method, pathname, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const buf = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: "127.0.0.1", port, method, path: pathname,
      headers: {
        "x-api-key": API_KEY,
        "content-type": "application/json",
        ...(buf ? { "content-length": buf.length } : {}),
        ...extraHeaders,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, json, bytes: buf ? buf.length : 0 });
      });
    });
    req.on("error", reject);
    req.end(buf || undefined);
  });
}

// 本文を送り切らずに応答を待つ（上限超過の早期拒否用）。応答を受けたら送信を止める。
function requestStreaming(port, headers, chunkBytes, maxChunks) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.request({
      host: "127.0.0.1", port, method: "PUT", path: "/points",
      headers: { "x-api-key": API_KEY, "content-type": "application/json", ...headers },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        settled = true;
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, json });
        req.destroy();
      });
    });
    req.on("error", (e) => { if (!settled) reject(e); });
    const chunk = Buffer.alloc(chunkBytes, 0x20);
    let sent = 0;
    const pump = () => {
      while (!settled && sent < maxChunks) {
        sent++;
        if (!req.write(chunk)) { req.once("drain", pump); return; }
      }
      if (!settled && sent >= maxChunks) req.end();
    };
    pump();
    setTimeout(() => { if (!settled) { settled = true; req.destroy(); reject(new Error("timeout")); } }, 15000).unref();
  });
}

async function startService(projectDir, dataFile, extraEnv = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(projectDir, "pi-vector-service", "server.js")], {
    env: { ...process.env, PORT: String(port), API_KEY, DATA_FILE: dataFile, ...extraEnv },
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
  throw new Error("pi-vector-service が起動しませんでした: " + log.slice(0, 500));
}

function stopService(svc) {
  return new Promise((resolve) => {
    if (!svc || svc.child.exitCode !== null) return resolve();
    svc.child.once("exit", () => resolve());
    svc.child.kill();
  });
}

function countLines(file) {
  return fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).length;
}

module.exports = {
  id: 44,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[44] pi-vector-service の本文上限と JSONL 追記");

    // 静的検査: 追記経路で全文読み込み・アトミック全量置換をしていないこと
    const src = fs.readFileSync(path.join(projectDir, "pi-vector-service", "server.js"), "utf8");
    const appendBody = (src.match(/function appendPoints\([^)]*\)\s*\{([\s\S]*?)\n\}/) || [])[1] || "";
    ok(
      "appendPoints は appendFileSync で追記し、readFileSync / writeFileAtomic を使わない",
      appendBody.includes("fs.appendFileSync(") && !/readFileSync|writeFileAtomic|renameSync/.test(appendBody),
      appendBody.slice(0, 300)
    );
    const compactBody = (src.match(/function loadAndCompact\(\)\s*\{([\s\S]*?)\n\}/) || [])[1] || "";
    ok("loadAndCompact はアトミック置換（writeFileAtomic）で書き戻す", compactBody.includes("writeFileAtomic("));
    ok(
      "loadAndCompact は readFileSync / out.join を使わずストリーミング読込・書出を行う（512MiB超 ERR_STRING_TOO_LONG 対策）",
      compactBody.includes("forEachJsonlLine(") && !/readFileSync|\.join\(/.test(compactBody),
      compactBody.slice(0, 300)
    );

    // ユニット検証: forEachJsonlLine がチャンク境界（4MiB超）と末尾改行なし行を正確に読み込める
    const pv = require(path.join(projectDir, "pi-vector-service", "server.js"));
    const unitDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-vector-stream-"));
    try {
      const streamFile = path.join(unitDir, "chunked.jsonl");
      const longPayload = "x".repeat(500 * 1024); // 500KiB/行 × 10行 = 約 5MiB（4MiBチャンク境界を跨ぐ）
      const expectedLines = Array.from({ length: 10 }, (_, i) => JSON.stringify({ id: i + 1, data: longPayload }));
      // 最終行は改行なしにしてチャンク末尾処理も検証
      fs.writeFileSync(streamFile, expectedLines.join("\n"));
      const gotLines = [];
      pv._test.forEachJsonlLine(streamFile, (l) => gotLines.push(l));
      ok(
        "forEachJsonlLine が 4MiB チャンク境界を跨ぐ複数行と末尾改行なし行を欠損なく読み込める",
        gotLines.length === expectedLines.length && gotLines.every((l, i) => l === expectedLines[i]),
        `got=${gotLines.length}, expected=${expectedLines.length}`
      );

      // NB6: マルチバイト文字（UTF-8 3バイト日本語・4バイト絵文字）が 4MiB チャンク境界を跨ぐケース
      // チャンクを個別に .toString("utf8") してから連結する誤実装では境界文字が U+FFFD に化ける
      const mbFile = path.join(unitDir, "multibyte-boundary.jsonl");
      const chunkBytes = pv._test.READ_CHUNK_BYTES; // 4MiB
      const mbOffsets = [1, 2, 3]; // 3バイト文字/4バイト文字が境界で 1/2/3 バイト分断される複数パターン
      const mbAllOk = mbOffsets.every((cut) => {
        const marker = "恋乃夜まい🎵境界テスト"; // 3バイト日本語＋4バイト絵文字
        const prefixLen = chunkBytes - cut;
        const line1 = JSON.stringify({ id: 1, pad: "a".repeat(prefixLen - 20), text: marker });
        // pad長を調整して marker の開始位置がちょうど chunkBytes - cut に来るようにする
        const markerPos = Buffer.byteLength(line1.slice(0, line1.indexOf(marker)), "utf8");
        const adjust = (chunkBytes - cut) - markerPos;
        const exactLine1 = JSON.stringify({ id: 1, pad: "a".repeat(prefixLen - 20 + adjust), text: marker });
        const exactLine2 = JSON.stringify({ id: 2, text: "次行の日本語🎵" });
        fs.writeFileSync(mbFile, exactLine1 + "\n" + exactLine2);
        const out = [];
        pv._test.forEachJsonlLine(mbFile, (l) => out.push(l));
        return out.length === 2 && out[0] === exactLine1 && out[1] === exactLine2 && !out[0].includes("\uFFFD");
      });
      ok(
        "forEachJsonlLine が 4MiB チャンク境界を跨ぐ UTF-8 マルチバイト文字（3B/4B）を文字化けなく読み込める（NB6）",
        mbAllOk
      );

      // writeFileAtomic(writer) のストリーミング書き出し＋失敗時の一時ファイル掃除
      const atomicTarget = path.join(unitDir, "atomic.jsonl");
      pv._test.writeFileAtomic((writeChunk) => {
        for (const l of expectedLines) writeChunk(l + "\n");
      }, atomicTarget);
      const written = fs.readFileSync(atomicTarget, "utf8");
      ok(
        "writeFileAtomic(writer) が 1MiB バッファ境界を跨いで全行をアトミックに書き出す",
        written === expectedLines.join("\n") + "\n",
        `len=${written.length}`
      );

      // NB1: fs.writeSync が短い書込み（short write）を返しても全量書き切るまでループする
      const shortTarget = path.join(unitDir, "short-write.jsonl");
      const shortContent = "あいうえお🎵".repeat(500) + "\n";
      let partialCalls = 0;
      pv._test.writeFileAtomic((writeChunk) => {
        writeChunk(shortContent);
      }, shortTarget, {
        writeSyncFn(fd, buf, offset, length) {
          partialCalls++;
          // 1回あたり最大 100 バイトしか書けない OS 応答を模擬
          return fs.writeSync(fd, buf, offset, Math.min(length, 100));
        },
      });
      ok(
        "writeFileAtomic は fs.writeSync の短い書込みで全バイト書き切るまでループする（NB1）",
        partialCalls > 10 && fs.readFileSync(shortTarget, "utf8") === shortContent,
        `partialCalls=${partialCalls}`
      );

      // NB1: 短い書込みの途中で 0 返却または EFBIG/ENOSPC 例外になった場合、元ファイルを置換せず無傷で残す
      const originalGood = '{"id":999,"ok":true}\n';
      fs.writeFileSync(shortTarget, originalGood, "utf8");
      let shortErrCode = null;
      let zeroCalls = 0;
      try {
        pv._test.writeFileAtomic((writeChunk) => {
          writeChunk("x".repeat(4096) + "\n");
        }, shortTarget, {
          writeSyncFn(fd, buf, offset, length) {
            zeroCalls++;
            if (zeroCalls === 1) return fs.writeSync(fd, buf, offset, Math.min(length, 512));
            return 0; // 残り書込み不能を模擬
          },
        });
      } catch (e) {
        shortErrCode = e && e.code;
      }
      let efbigErrCode = null;
      let efbigCalls = 0;
      try {
        pv._test.writeFileAtomic((writeChunk) => {
          writeChunk("y".repeat(4096) + "\n");
        }, shortTarget, {
          writeSyncFn(fd, buf, offset, length) {
            efbigCalls++;
            if (efbigCalls === 1) return fs.writeSync(fd, buf, offset, Math.min(length, 512));
            const err = new Error("EFBIG: file too large");
            err.code = "EFBIG";
            throw err;
          },
        });
      } catch (e) {
        efbigErrCode = e && e.code;
      }
      const leftoverAfterShort = fs.readdirSync(unitDir).filter((f) => f.includes(".tmp-"));
      ok(
        "writeFileAtomic は短い書込み失敗（0返却 / EFBIG）時に例外を投げ、一時ファイルを掃除し元ファイルを無傷で残す（NB1）",
        shortErrCode === "EIO" && efbigErrCode === "EFBIG" &&
          leftoverAfterShort.length === 0 &&
          fs.readFileSync(shortTarget, "utf8") === originalGood,
        JSON.stringify({ shortErrCode, efbigErrCode, leftoverAfterShort })
      );

      let threw = false;
      try {
        pv._test.writeFileAtomic((writeChunk) => {
          writeChunk("partial\n");
          throw new Error("simulated write failure");
        }, atomicTarget);
      } catch {
        threw = true;
      }
      const leftoverTmps = fs.readdirSync(unitDir).filter((f) => f.includes(".tmp-"));
      ok(
        "writeFileAtomic(writer) が途中失敗しても既存ファイルを壊さず一時ファイルを削除する",
        threw && leftoverTmps.length === 0 && fs.readFileSync(atomicTarget, "utf8") === expectedLines.join("\n") + "\n",
        JSON.stringify({ threw, leftoverTmps })
      );
    } finally {
      try { fs.rmSync(unitDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-vector-rt-"));
    const dataFile = path.join(tmpDir, "vectors.jsonl");
    let svc = null;
    let small = null;
    try {
      // 既存データ: 正常な 1 行 + 途中で切れた最終行（改行なし）
      const seed = JSON.stringify({ collection: "rt", id: 1, vector: makePoints(1, 1)[0].vector, payload: { seed: true } });
      fs.writeFileSync(dataFile, seed + "\n" + '{"collection":"rt","id":2,"vec');
      svc = await startService(projectDir, dataFile);
      ok(
        "起動時コンパクションで途中で切れた行を捨て、改行終端の JSONL に書き直す",
        countLines(dataFile) === 1 && fs.readFileSync(dataFile, "utf8").endsWith("\n"),
        svc.getLog().slice(0, 300)
      );

      // 呼び出し側の通常バッチ（vector-sync = 100 / minutes-sync = 200）が既定上限で通る
      const r100 = await request(svc.port, "PUT", "/points", { collection: "rt", points: makePoints(100, 1000) });
      ok(`768 次元 × 100 点（${(r100.bytes / 1048576).toFixed(2)}MiB）を受け付ける`,
        r100.status === 200 && r100.json && r100.json.upserted === 100, JSON.stringify(r100.json));

      const before = fs.readFileSync(dataFile);
      const r200 = await request(svc.port, "PUT", "/points", { collection: "rt", points: makePoints(200, 2000) });
      ok(`768 次元 × 200 点（${(r200.bytes / 1048576).toFixed(2)}MiB）を受け付ける`,
        r200.status === 200 && r200.json && r200.json.upserted === 200, JSON.stringify(r200.json));
      const after = fs.readFileSync(dataFile);
      ok(
        "追記後のファイルは追記前の内容をそのまま先頭に持ち、200 行増えて改行終端",
        after.length > before.length && after.subarray(0, before.length).equals(before)
          && countLines(dataFile) === 1 + 100 + 200 && after[after.length - 1] === 0x0a
      );

      // MAX_POINTS_PER_REQUEST（1000 点）も既定の本文上限に収まる（両上限の整合）
      const r1000 = await request(svc.port, "PUT", "/points", { collection: "rt", points: makePoints(1000, 10000) });
      ok(`MAX_POINTS_PER_REQUEST の 1000 点（${(r1000.bytes / 1048576).toFixed(2)}MiB）が既定上限で 413 にならない`,
        r1000.status === 200 && r1000.json && r1000.json.upserted === 1000, `status=${r1000.status}`);
      const r1001 = await request(svc.port, "PUT", "/points", { collection: "rt", points: makePoints(1001, 20000) });
      ok("1001 点は 400 too many points", r1001.status === 400 && r1001.json && r1001.json.error === "too many points",
        `status=${r1001.status}`);

      const search = await request(svc.port, "POST", "/search", { collection: "rt", vector: makePoints(1, 2005)[0].vector, topK: 1 });
      ok("追記した点を検索できる", search.status === 200 && search.json.result[0] && search.json.result[0].id === 2005,
        JSON.stringify(search.json && search.json.result && search.json.result[0] && search.json.result[0].id));

      // Content-Length で上限超過を申告したら本文を受け取る前に 413 + Connection: close
      const big = await requestStreaming(svc.port, { "content-length": String(64 * 1024 * 1024) }, 64 * 1024, 4);
      ok("Content-Length 超過は 413 + Connection: close",
        big.status === 413 && String(big.headers.connection).toLowerCase() === "close",
        JSON.stringify({ status: big.status, connection: big.headers.connection }));

      // 413 の後もサービスは応答し続ける
      const health = await request(svc.port, "GET", "/health");
      ok("413 の後も /health が 200", health.status === 200);

      await stopService(svc);
      svc = null;

      // 再起動で全件を読み戻せる（1 + 100 + 200 + 1000）
      svc = await startService(projectDir, dataFile);
      ok("再起動後のコンパクションで 1301 点を読み戻す", countLines(dataFile) === 1301, svc.getLog().slice(0, 300));
      await stopService(svc);
      svc = null;

      // chunked（Content-Length なし）で上限を超えた場合も 413 + Connection: close
      small = await startService(projectDir, path.join(tmpDir, "small.jsonl"), { MAX_BODY_BYTES: String(256 * 1024) });
      const chunked = await requestStreaming(small.port, { "transfer-encoding": "chunked" }, 64 * 1024, 64);
      ok("chunked 本文の上限超過も 413 + Connection: close",
        chunked.status === 413 && String(chunked.headers.connection).toLowerCase() === "close",
        JSON.stringify({ status: chunked.status, connection: chunked.headers.connection }));
      const health2 = await request(small.port, "GET", "/health");
      ok("chunked 413 の後も /health が 200", health2.status === 200);
    } finally {
      await stopService(svc);
      await stopService(small);
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 後片付け失敗は無視 */ }
    }
  },
};
