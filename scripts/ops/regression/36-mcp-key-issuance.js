"use strict";
// 回帰テスト [36] MCP 接続用 API キーの発行（POST /api/keys / api_keys テーブル / mcp.js 認証拡張）
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

module.exports = {
  id: 36,
  async run(ctx) {
    const { ok, request, projectDir } = ctx;
    console.log("\n[36] MCP 接続用 API キーの発行（POST /api/keys）");

    const express = require(path.join(projectDir, "node_modules", "express"));
    const sqlite3 = require(path.join(projectDir, "services", "sqlite-compat.js")).verbose();
    const apiKeys = require(path.join(projectDir, "services", "api-keys.js"));
    const keysRoute = require(path.join(projectDir, "routes", "keys.js"));
    const mcp = require(path.join(projectDir, "routes", "mcp.js"));

    // 1. 純粋ヘルパー: キー形式・ハッシュ・ラベル丸め・Bearer トークン抽出
    {
      const sample = apiKeys.generateApiKey();
      ok(
        "generateApiKey が kmai_ プレフィックス + base64url 32 文字を返す",
        /^kmai_[A-Za-z0-9_-]{32,}$/.test(sample) && !sample.includes("=") && !sample.includes("+"),
        sample.slice(0, 10) + "…"
      );
      const h = apiKeys.hashApiKey(sample);
      ok("hashApiKey が SHA-256 hex（64 文字）を返し、生キーと一致するハッシュを計算する",
        /^[0-9a-f]{64}$/.test(h) && h === apiKeys.hashApiKey(sample) && h !== sample);

      const longLabel = "あ".repeat(150);
      const norm = apiKeys.normalizeLabel(longLabel);
      ok(
        "normalizeLabel が 100 文字で丸め、非文字列・空は null を返す",
        Array.from(norm).length === 100 && apiKeys.normalizeLabel(123) === null && apiKeys.normalizeLabel("  ") === null,
        `len=${Array.from(String(norm || "")).length}`
      );

      ok(
        "extractBearerToken が Bearer のみ抽出する（大小・空白・非 Bearer・空は null）",
        mcp.extractBearerToken("Bearer abc") === "abc"
          && mcp.extractBearerToken("bearer  abc") === "abc"
          && mcp.extractBearerToken("Basic dXNlcjpwYXNz") === null
          && mcp.extractBearerToken("Bearer") === null
          && mcp.extractBearerToken("Bearer ") === null
          && mcp.extractBearerToken("") === null
          && mcp.extractBearerToken(undefined) === null
      );
    }

    // 2. 共有サーバーでのエンドポイント疎通（server.js 登録・initDatabase の api_keys 作成込み）
    const shared = await request("POST", "/api/keys", { body: {} });
    ok(
      "共有サーバーの POST /api/keys が 201 で kmai_ キーを発行する",
      shared.status === 201
        && shared.json && typeof shared.json.api_key === "string" && shared.json.api_key.startsWith("kmai_")
        && typeof shared.json.created_at === "string" && !Number.isNaN(Date.parse(shared.json.created_at)),
      `status=${shared.status}, raw=${String(shared.raw || "").slice(0, 120)}`
    );

    // 3. 分離アプリ（実 sqlite DB + スタブ上流）で発行・認証・失効・レート制限を検証
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mai-keys-"));
    const db = new sqlite3.Database(path.join(tmpDir, "keys.db"));
    apiKeys.createTables(db);

    const app = express();
    app.use(express.json());
    keysRoute.register(app, db);
    mcp.register(app, db, {
      client: {
        searchTimeoutMs: 1000,
        fetchJson: async () => ({ ok: true, status: 200, body: { total_hits: 0, videos: {} } }),
      },
      searchRateBuckets: new Map(),
      skipSnapshots: true,
    });
    const srv = http.createServer(app);
    const port = await new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
    const base = `http://127.0.0.1:${port}`;

    const issue = (opts = {}) =>
      fetch(`${base}/api/keys`, {
        method: "POST",
        headers: {
          ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(opts.xff ? { "X-Forwarded-For": opts.xff } : {}),
        },
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));

    const mcpList = (authorization) =>
      fetch(`${base}/api/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(authorization !== undefined ? { Authorization: authorization } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }).then(async (r) => ({ status: r.status, headers: r.headers, body: await r.json().catch(() => null) }));
    const hasTools = (j) => Array.isArray(j?.result?.tools) && j.result.tools.some((t) => t.name === "search_archive");

    const dbGet = (sql, params = []) =>
      new Promise((resolve, reject) => db.get(sql, params, (e, row) => (e ? reject(e) : resolve(row || null))));
    const dbRun = (sql, params = []) =>
      new Promise((resolve, reject) => db.run(sql, params, function (e) { e ? reject(e) : resolve(this); }));

    const ENV_KEY = "regression-env-mcp-key-" + Math.random().toString(36).slice(2);
    const savedKey = process.env.MCP_API_KEY;

    try {
      // 3a. 発行（ラベル付き・150 文字で丸め）: XFF で専用バケットを使う
      const longLabel = "メ" + "モ".repeat(149);
      const issued1 = await issue({ xff: "203.0.113.10", body: { label: longLabel } });
      ok(
        "分離アプリの POST /api/keys が 201 でキーを返す（kmai_ + 十分な乱数）",
        issued1.status === 201 && typeof issued1.json?.api_key === "string" && /^kmai_[A-Za-z0-9_-]{32,}$/.test(issued1.json.api_key),
        `status=${issued1.status}, raw=${JSON.stringify(issued1.json).slice(0, 100)}`
      );
      const rawKey = issued1.json ? issued1.json.api_key : "";

      // 3b. DB 検査: 生キーは保存されず、key_hash（SHA-256）と丸められたラベルのみ
      const row1 = await dbGet("SELECT key_hash, label, created_at, last_used_at, revoked FROM api_keys WHERE key_hash = ?", [apiKeys.hashApiKey(rawKey)]);
      const allRows = await new Promise((resolve, reject) =>
        db.all("SELECT key_hash, label, created_at, last_used_at, revoked FROM api_keys", [], (e, rows) => (e ? reject(e) : resolve(rows || []))));
      ok(
        "DB に生キーが保存されていない（key_hash のみ・SHA-256 hex・ラベルは 100 文字に丸め）",
        Boolean(row1)
          && /^[0-9a-f]{64}$/.test(row1.key_hash)
          && !JSON.stringify(allRows).includes(rawKey)
          && !JSON.stringify(allRows).includes(rawKey.slice(6))
          && Array.from(String(row1.label || "")).length === 100
          && row1.revoked === 0
          && row1.last_used_at === null,
        JSON.stringify(row1).slice(0, 160)
      );

      // 3c. 認証行列（MCP_API_KEY 設定済み）: キーなし 200 / env キー正解 200 / 発行キー 200 / 誤キー・Basic 401
      process.env.MCP_API_KEY = ENV_KEY;

      const noAuth = await mcpList(undefined);
      ok("キーなしリクエストは 200（公開維持）", noAuth.status === 200 && hasTools(noAuth.body), `status=${noAuth.status}`);

      const envAuth = await mcpList("Bearer " + ENV_KEY);
      ok("env キー（MCP_API_KEY）正解は 200", envAuth.status === 200 && hasTools(envAuth.body), `status=${envAuth.status}`);

      const issuedAuth = await mcpList("Bearer " + rawKey);
      ok(
        "発行済みキーで /api/mcp が使える（tools/list が返る）",
        issuedAuth.status === 200 && hasTools(issuedAuth.body),
        `status=${issuedAuth.status}, raw=${JSON.stringify(issuedAuth.body).slice(0, 120)}`
      );

      const wrongAuth = await mcpList("Bearer wrong-" + Math.random().toString(36).slice(2));
      ok(
        "誤ったキーは 401 + WWW-Authenticate: Bearer",
        wrongAuth.status === 401 && String(wrongAuth.headers.get("www-authenticate") || "").startsWith("Bearer"),
        `status=${wrongAuth.status}`
      );

      const basicAuth = await mcpList("Basic dXNlcjpwYXNz");
      ok("Bearer 以外のスキーム（Basic）は 401", basicAuth.status === 401, `status=${basicAuth.status}`);

      // 3d. last_used_at: 初回の発行キー認証で更新され、連続リクエストでは書き換わらない（1時間スロットル）
      let lastUsed = null;
      for (let i = 0; i < 20; i++) {
        const row = await dbGet("SELECT last_used_at FROM api_keys WHERE key_hash = ?", [apiKeys.hashApiKey(rawKey)]);
        if (row && row.last_used_at) { lastUsed = row.last_used_at; break; }
        await ctx.sleep(100);
      }
      ok("発行キーの認証成功で last_used_at が更新される", Boolean(lastUsed), lastUsed || "(null)");

      await mcpList("Bearer " + rawKey);
      const rowAfter2nd = await dbGet("SELECT last_used_at FROM api_keys WHERE key_hash = ?", [apiKeys.hashApiKey(rawKey)]);
      ok(
        "1 時間以内の再認証では last_used_at を書き換えない（毎リクエスト書き込みなし）",
        rowAfter2nd.last_used_at === lastUsed,
        `${lastUsed} -> ${rowAfter2nd.last_used_at}`
      );

      // 3e. 失効: revoked = 1 のキーは 401
      await dbRun("UPDATE api_keys SET revoked = 1 WHERE key_hash = ?", [apiKeys.hashApiKey(rawKey)]);
      const revokedAuth = await mcpList("Bearer " + rawKey);
      ok(
        "revoked にしたキーは 401 になる",
        revokedAuth.status === 401 && String(revokedAuth.headers.get("www-authenticate") || "").startsWith("Bearer"),
        `status=${revokedAuth.status}`
      );

      // 3f. 発行レート制限（同一 IP 5件/時）: 6 件目で 429、別 IP は影響なし
      let allowed = 0;
      for (let i = 0; i < 5; i++) {
        const r = await issue({ xff: "198.51.100.77", body: {} });
        if (r.status === 201) allowed++;
      }
      const sixth = await issue({ xff: "198.51.100.77", body: {} });
      const otherIp = await issue({ xff: "198.51.100.78", body: {} });
      ok(
        "同一 IP からの発行は 5 件まで許可し 6 件目で 429（別 IP はそのまま発行可）",
        allowed === 5 && sixth.status === 429 && sixth.json && typeof sixth.json.error === "string" && otherIp.status === 201,
        `allowed=${allowed}, sixth=${sixth.status}, otherIp=${otherIp.status}`
      );

      // 3g. ボディなし・label 非文字列でも発行できる
      const noBody = await issue({ xff: "198.51.100.99" });
      const badLabel = await issue({ xff: "198.51.100.99", body: { label: 123 } });
      ok(
        "ボディなし・label 非文字列でも 201 で発行できる",
        noBody.status === 201 && typeof noBody.json?.api_key === "string" && badLabel.status === 201,
        `noBody=${noBody.status}, badLabel=${badLabel.status}`
      );

      // 3h. MCP_API_KEY 未設定は従来どおり全許可（ヘッダー付きでも）
      delete process.env.MCP_API_KEY;
      const unsetWithAuth = await mcpList("Bearer totally-wrong");
      ok(
        "MCP_API_KEY 未設定時: 不正 Bearer 付きでも許可される（従来の全許可を維持）",
        unsetWithAuth.status === 200 && hasTools(unsetWithAuth.body),
        `status=${unsetWithAuth.status}`
      );
    } finally {
      if (savedKey === undefined) delete process.env.MCP_API_KEY;
      else process.env.MCP_API_KEY = savedKey;
      await new Promise((r) => srv.close(r));
      try { db.close(); } catch (_) {}
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  },
};
