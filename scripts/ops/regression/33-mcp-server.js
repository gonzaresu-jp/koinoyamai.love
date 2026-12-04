"use strict";
// 回帰テスト [33] Phase 2b リモート MCP サーバー（POST /api/mcp）
const fs = require("fs");
const http = require("http");
const path = require("path");

module.exports = {
  id: 33,
  async run(ctx) {
    const { ok, request, projectDir } = ctx;
    console.log("\n[33] リモート MCP サーバー（POST /api/mcp）");

    const mcp = require(path.join(projectDir, "routes", "mcp.js"));

    // 1. 純粋ヘルパー: isValidHostHeader & formatSearchHits
    ok(
      "isValidHostHeader が許可ホストのみ受理し不正ホストを拒否する",
      mcp.isValidHostHeader("koinoyamai.love")
        && mcp.isValidHostHeader("test.koinoyamai.love")
        && mcp.isValidHostHeader("127.0.0.1:8081")
        && mcp.isValidHostHeader("localhost:3000")
        && !mcp.isValidHostHeader("evil.example")
        && !mcp.isValidHostHeader("")
        && !mcp.isValidHostHeader(null)
    );

    const longText = "あ".repeat(250);
    const formatted = mcp.formatSearchHits({
      total_hits: 2,
      videos: {
        Qs2UPojkiSw: { title: "晩酌配信", stream_date_jst: "2026-10-23" },
      },
      transcript: [{ video_id: "Qs2UPojkiSw", start_ms: 125400, snippet: `<mark>${longText}</mark>` }],
      chat: [{ video_id: "Qs2UPojkiSw", offset_ms: 90000, author: "リスナー", snippet: "かわいい" }],
    }, 10);
    ok(
      "formatSearchHits が抜粋を 200 文字でカットし transcript のみ ?t= URL を生成する",
      formatted.hits.length === 2
        && formatted.hits[0].excerpt.length <= 203
        && formatted.hits[0].excerpt.endsWith("...")
        && !formatted.hits[0].excerpt.includes("<mark>")
        && formatted.hits[0].url === "https://www.youtube.com/watch?v=Qs2UPojkiSw&t=125s"
        && formatted.hits[1].url === "https://www.youtube.com/watch?v=Qs2UPojkiSw",
      JSON.stringify(formatted.hits)
    );

    // 2. OPTIONS /api/mcp プリフライト（外部 Origin）
    const opt = await request("OPTIONS", "/api/mcp", {
      headers: { Origin: "https://claude.ai" },
    });
    ok(
      "OPTIONS /api/mcp が外部 Origin でも 204 と ACAO:* を返す",
      opt.status === 204 && opt.headers["access-control-allow-origin"] === "*",
      `status=${opt.status}, acao=${opt.headers["access-control-allow-origin"]}`
    );

    // 3. DNS Rebinding 対策: 不正 Host ヘッダー拒否
    const badHost = await request("POST", "/api/mcp", {
      headers: { Host: "evil.example", Accept: "application/json, text/event-stream" },
      body: { jsonrpc: "2.0", id: 1, method: "initialize" },
    });
    ok("不正 Host ヘッダーの POST /api/mcp を 403 で拒否する", badHost.status === 403, `got ${badHost.status}`);

    // 4. GET /api/mcp は 405 Method Not Allowed
    const getMcp = await request("GET", "/api/mcp");
    ok("GET /api/mcp が 405 Method Not Allowed を返す", getMcp.status === 405, `got ${getMcp.status}`);

    // 5. 64KB 超のボディは 413 Payload Too Large
    const hugeBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(70000) } });
    const tooLarge = await request("POST", "/api/mcp", {
      headers: { Accept: "application/json, text/event-stream" },
      body: hugeBody,
    });
    ok("64KB 超の POST /api/mcp を 413 で拒否する", tooLarge.status === 413, `got ${tooLarge.status}`);

    // 6. MCP initialize / tools/list / tools/call
    const mcpPost = (payload) =>
      request("POST", "/api/mcp", {
        headers: {
          Origin: "https://claude.ai",
          Accept: "application/json, text/event-stream",
        },
        body: payload,
      });

    const initRes = await mcpPost({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "regression-test", version: "1.0.0" },
      },
    });
    ok(
      "MCP initialize が 200 と serverInfo を返す",
      initRes.status === 200 && initRes.json && initRes.json.result && initRes.json.result.serverInfo && initRes.json.result.serverInfo.name === "koinoyamai-love",
      `status=${initRes.status}, raw=${String(initRes.raw || "").slice(0, 200)}`
    );

    const listRes = await mcpPost({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const toolNames = (listRes.json && listRes.json.result && Array.isArray(listRes.json.result.tools))
      ? listRes.json.result.tools.map((t) => t.name)
      : [];
    ok(
      "tools/list が初期 4 ツールを返す",
      ["search_archive", "get_schedule", "get_recent_streams", "get_stream_info"].every((n) => toolNames.includes(n)),
      JSON.stringify(toolNames)
    );

    const schedRes = await mcpPost({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "get_schedule", arguments: { days_ahead: 7 } },
    });
    const schedText = schedRes.json?.result?.content?.[0]?.text || "";
    const schedParsed = (() => { try { return JSON.parse(schedText); } catch { return null; } })();
    ok(
      "tools/call get_schedule が Asia/Tokyo 予定を正常返却する",
      schedRes.status === 200 && !schedRes.json?.result?.isError && schedParsed && schedParsed.timezone === "Asia/Tokyo" && Array.isArray(schedParsed.events),
      `status=${schedRes.status}, text=${schedText.slice(0, 200)}`
    );

    const badSearchRes = await mcpPost({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "search_archive", arguments: {} },
    });
    ok(
      "search_archive の q/author 欠落で isError: true を返す",
      badSearchRes.status === 200 && badSearchRes.json?.result?.isError === true,
      JSON.stringify(badSearchRes.json)
    );

    // 7. search_archive レート制限 (10 req/min/IP)
    const rateIp = `rt33-${Date.now()}`;
    let rateAllowed = 0;
    for (let i = 0; i < 10; i++) {
      if (mcp.checkSearchRateLimit(rateIp).allowed) rateAllowed++;
    }
    const rate11 = mcp.checkSearchRateLimit(rateIp);
    ok(
      "checkSearchRateLimit が 10 回まで許可し 11 回目を retryAfterSec 付きで拒否する",
      rateAllowed === 10 && !rate11.allowed && rate11.retryAfterSec >= 1
    );

    // 7b. HTTP 経由の search_archive スロットリング（10 req/min/IP）確認（分離アプリ + スタブ上流）
    {
      const express = require(path.join(projectDir, "node_modules", "express"));
      const app2 = express();
      app2.use(express.json());
      mcp.register(app2, null, {
        client: {
          searchTimeoutMs: 1000,
          fetchJson: async () => ({ ok: true, status: 200, body: { total_hits: 0, videos: {} } }),
        },
      });
      const srv2 = http.createServer(app2);
      const port2 = await new Promise((r) => srv2.listen(0, "127.0.0.1", () => r(srv2.address().port)));
      try {
        const callSearch = () =>
          fetch(`http://127.0.0.1:${port2}/api/mcp`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "search_archive", arguments: { q: "テスト" } },
            }),
          }).then((r) => r.json());

        let ok10 = true;
        for (let i = 0; i < 10; i++) {
          const j = await callSearch();
          if (j?.result?.isError) ok10 = false;
        }
        const j11 = await callSearch();
        const p11 = (() => { try { return JSON.parse(j11?.result?.content?.[0]?.text || "{}"); } catch { return {}; } })();
        ok(
          "HTTP POST /api/mcp 経由の search_archive が 10 回まで通り 11 回目で rate_limited を返す",
          ok10 && j11?.result?.isError === true && p11.error === "rate_limited" && p11.retryAfterSec >= 1,
          JSON.stringify(p11)
        );
      } finally {
        await new Promise((r) => srv2.close(r));
      }
    }

    // 7c. HTTP レベル mcpLimiter (30 req/min/IP) による 429 確認（このテストまでで POST /api/mcp を数回消費済み）
    {
      let got429 = false;
      for (let i = 0; i < 32; i++) {
        const r = await mcpPost({
          jsonrpc: "2.0",
          id: 100 + i,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "rate-test", version: "1.0.0" },
          },
        });
        if (r.status === 429) { got429 = true; break; }
      }
      ok("POST /api/mcp の連続アクセスが mcpLimiter (30 req/min/IP) で 429 を返す", got429);
    }

    // 8. llms.txt & guide.html 導線確認
    const llms = fs.readFileSync(path.join(projectDir, "webui", "llms.txt"), "utf8");
    const guide = fs.readFileSync(path.join(projectDir, "webui", "guide.html"), "utf8");
    ok(
      "webui/llms.txt と生成済み webui/guide.html に /api/mcp が掲載されている",
      llms.includes("https://koinoyamai.love/api/mcp") && guide.includes("https://koinoyamai.love/api/mcp")
    );
  },
};
