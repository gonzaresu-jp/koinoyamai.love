"use strict";

/**
 * MCP 接続用 API キーの発行（POST /api/keys）
 *
 * - ログイン不要で誰でも発行できる（キーは希少な資源へのアクセス権ではないため。
 *   一部の AI クライアント（Muse 等）の接続登録に API キーが必要なための窓口）。
 * - レート制限: 同一 IP から 1 時間に 5 件まで。超過は 429。
 * - レスポンスに生キーを返すのはこの発行時のみ（DB には SHA-256 ハッシュのみ保存）。
 * - 発行されたキーの使用判定は routes/mcp.js（環境変数 MCP_API_KEY と併用）。
 */

const rateLimit = require("express-rate-limit");
const { ipKeyGenerator } = require("express-rate-limit");
const apiKeys = require("../services/api-keys");
const { clientIp } = require("../services/visitor-stats");

const ISSUE_WINDOW_MS = 60 * 60 * 1000;
const ISSUE_MAX = 5;

function register(app, db) {
  // 送信元 IP は visitor-stats.js の clientIp と同じ方針（loopback 前段のみ XFF/CF ヘッダを信用）
  const issueLimiter = rateLimit({
    windowMs: ISSUE_WINDOW_MS,
    max: ISSUE_MAX,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(clientIp(req)),
    validate: { trustProxy: false },
    message: { error: "Too many key issuance requests. Please try again later." },
  });

  app.post("/api/keys", issueLimiter, async (req, res) => {
    res.set("Cache-Control", "no-store");
    const body = (req.body && typeof req.body === "object" && !Array.isArray(req.body)) ? req.body : {};
    try {
      const issued = await apiKeys.issueApiKey(db, { label: body.label });
      // 生キーがここに載るのは発行時のみ。以後は照合できない（ハッシュのみ保存）
      return res.status(201).json({ api_key: issued.apiKey, created_at: issued.createdAt });
    } catch (err) {
      console.error("[/api/keys] issue error:", err && err.message ? err.message : err);
      return res.status(500).json({ error: "キーの発行に失敗しました。しばらく待ってから再試行してください。" });
    }
  });
}

module.exports = { register };
