"use strict";
// 回帰テスト [35] Phase 4b-2 MCP Apps リッチ UI（ui://koinoyamai/viewer.html）
const fs = require("fs");
const http = require("http");
const path = require("path");

module.exports = {
  id: 35,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[35] MCP Apps リッチ UI（ui://koinoyamai/viewer.html）");

    const mcp = require(path.join(projectDir, "routes", "mcp.js"));
    const express = require(path.join(projectDir, "node_modules", "express"));

    // [33] が共有テストサーバーの mcpLimiter (30 req/min/IP) を 429 到達させるため、
    // 独立した Express インスタンス上で MCP Apps エンドポイントを検証する。
    const appMcp = express();
    appMcp.use(express.json());
    mcp.register(appMcp, null, {});
    const srv = http.createServer(appMcp);
    const port = await new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));

    const mcpPost = async (payload) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://claude.ai",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify(payload),
      });
      const json = await r.json().catch(() => null);
      return { status: r.status, json };
    };

    try {
      // 1. tools/list の _meta.ui.resourceUri
      const listRes = await mcpPost({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const tools = listRes?.json?.result?.tools || [];
    const allHaveUiMeta = tools.length === 5
      && tools.every((t) => t._meta && t._meta.ui && t._meta.ui.resourceUri === "ui://koinoyamai/viewer.html");
    ok(
      "tools/list の全 4 ツールに _meta.ui.resourceUri = ui://koinoyamai/viewer.html が付与されている",
      listRes.status === 200 && allHaveUiMeta,
      JSON.stringify(tools.map((t) => ({ name: t.name, meta: t._meta })))
    );

    // 2. resources/list
    const resList = await mcpPost({ jsonrpc: "2.0", id: 2, method: "resources/list", params: {} });
    const resources = resList?.json?.result?.resources || [];
    const viewerRes = resources.find((r) => r.uri === "ui://koinoyamai/viewer.html");
    ok(
      "resources/list に ui://koinoyamai/viewer.html (text/html;profile=mcp-app) が列挙される",
      resList.status === 200 && Boolean(viewerRes) && viewerRes.mimeType === "text/html;profile=mcp-app",
      JSON.stringify(resources)
    );

    // 3. resources/read
    const resRead = await mcpPost({
      jsonrpc: "2.0",
      id: 3,
      method: "resources/read",
      params: { uri: "ui://koinoyamai/viewer.html" },
    });
    const contents = resRead?.json?.result?.contents || [];
    const c0 = contents[0] || {};
    const html = typeof c0.text === "string" ? c0.text : "";
    const domains = c0._meta?.ui?.csp?.resourceDomains || [];
    const validOriginsOnly = domains.length === 2 && domains.every((d) => /^https:\/\/[a-z0-9.-]+$/i.test(d));
    const scriptOpenCount = (html.match(/<script>/gi) || []).length;
    const scriptCloseCount = (html.match(/<\/script>/gi) || []).length;
    const hasExternalScriptSrc = /<script[^>]+src=/i.test(html);
    ok(
      "resources/read が自己完結 HTML (<10MiB, bare origin CSP, 外部scriptなし, scriptタグ整合) を返す",
      resRead.status === 200
        && c0.mimeType === "text/html;profile=mcp-app"
        && validOriginsOnly
        && html.startsWith("<!doctype html>")
        && Buffer.byteLength(html, "utf8") < 10 * 1024 * 1024
        && !hasExternalScriptSrc
        && scriptOpenCount === 1
        && scriptCloseCount === 1
        && html.includes("koinoyamai-viewer"),
      `status=${resRead.status}, bytes=${Buffer.byteLength(html, "utf8")}, domains=${JSON.stringify(domains)}, sc=${scriptOpenCount}/${scriptCloseCount}`
    );

    // 4. ソース・ビルド生成物・ガイド整合
    const distHtmlPath = path.join(projectDir, "webui", "dist", "mcp-app-viewer.html");
    const distExists = fs.existsSync(distHtmlPath);
    const distText = distExists ? fs.readFileSync(distHtmlPath, "utf8") : "";
    const srcFilesExist = ["viewer.html", "viewer.css", "viewer.mjs"].every((f) =>
      fs.existsSync(path.join(projectDir, "mcp-app", f))
    );
    const guideHtml = fs.readFileSync(path.join(projectDir, "webui", "guide.html"), "utf8");
    const llmsTxt = fs.readFileSync(path.join(projectDir, "webui", "llms.txt"), "utf8");
      ok(
        "mcp-app ソース・webui/dist/mcp-app-viewer.html・guide.html・llms.txt が整合している",
        srcFilesExist && distExists && distText === mcp.loadMcpAppHtml()
          && guideHtml.includes("MCP Apps") && llmsTxt.includes("ui://koinoyamai/viewer.html"),
        `src=${srcFilesExist}, dist=${distExists}, match=${distText === mcp.loadMcpAppHtml()}`
      );

      // 5. テーマカラー変更と「もっと見る」（2026-12-04）
      //    ※ esbuild は非ASCII文字列を \uXXXX エスケープするため、ラベルはエスケープ形で検索する
      const escLoadMore = "\\u3082\\u3063\\u3068\\u898B\\u308B"; // もっと見る
      const escLoading = "\\u8AAD\\u307F\\u8FBC\\u307F\\u4E2D\\u2026"; // 読み込み中…
      ok(
        "ビルド済みビューアが新アクセント #b11e7c と「もっと見る」(.mv-loadmore) を含み、旧アクセント #e0538c を残していない",
        distText.includes("#b11e7c")
          && distText.includes("rgba(177, 30, 124, .14)")
          && !distText.includes("#e0538c")
          && !distText.includes("rgba(224, 83, 140")
          && distText.includes(".mv-loadmore{")
          && distText.includes('"mv-loadmore"')
          && distText.includes(".mv-loadmore-error")
          && distText.includes(escLoadMore)
          && distText.includes(escLoading),
        `accent=${distText.includes("#b11e7c")}, loadmore=${distText.includes('"mv-loadmore"')}, label=${distText.includes(escLoadMore)}, oldAcc=${distText.includes("#e0538c")}`
      );
    } finally {
      await new Promise((r) => srv.close(r));
    }
  },
};
