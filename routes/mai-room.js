"use strict";

/**
 * まいちゃんのお部屋のデータを渡す API（公開・ログイン不要）
 *
 * - POST /api/mai-room/enter    … 3分だけ有効な鍵を渡す（同一 IP 10分に20回まで）
 * - GET  /api/mai-room/d/:name  … その鍵で暗号化したデータを渡す（1つの鍵で2回まで）
 *
 * 鍵を渡した時・断った時は [mai-room] で始まる1行を記録する（大量の取り出しを後から調べるため。鍵は書かない）。
 * 仕組みと置き場所は services/mai-room-vault.js を参照。
 */

const path = require("path");
const rateLimit = require("express-rate-limit");
const { ipKeyGenerator } = require("express-rate-limit");
const { clientIp } = require("../services/visitor-stats");
const { createVault } = require("../services/mai-room-vault");

const WINDOW_MS = 10 * 60 * 1000;
const MAX_ENTER = 20;

/** 他のサイトのページから呼ばれた時は断る（ブラウザが付けるヘッダで見分ける） */
function sameSite(req) {
  const site = req.get("sec-fetch-site");
  if (site) return site === "same-origin";
  const origin = req.get("origin");
  if (!origin) return false;
  try {
    return new URL(origin).host === req.get("host");
  } catch {
    return false;
  }
}

/** 記録用の1行。外から来た文字は JSON にして、改行などで行を偽れないようにする */
function note(what, req, more = {}) {
  const cut = (v) => String(v || "").slice(0, 160);
  console.log(`[mai-room] ${JSON.stringify({ at: new Date().toISOString(), what, ip: clientIp(req), ua: cut(req.get("user-agent")), ref: cut(req.get("referer")), ...more })}`);
}

function register(app, { vault = createVault(process.env.MAI_ROOM_VAULT || path.join(__dirname, "..", "private", "mai-room")) } = {}) {
  const limiter = rateLimit({
    windowMs: WINDOW_MS,
    max: MAX_ENTER,
    keyGenerator: (req) => ipKeyGenerator(clientIp(req)),
    standardHeaders: true,
    legacyHeaders: false,
    validate: { trustProxy: false },
    handler: (req, res) => {
      note("limit", req);
      res.set("Cache-Control", "no-store").status(429).json({ error: "Too many requests, please try again later." });
    },
  });

  app.post("/api/mai-room/enter", limiter, (req, res) => {
    res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" });
    if (!sameSite(req)) {
      note("other-site", req);
      return res.status(403).json({ error: "Forbidden" });
    }
    try {
      const ticket = vault.enter();
      if (!ticket) return res.status(503).json({ error: "Not ready" });
      note("enter", req);
      return res.json(ticket);
    } catch (err) {
      console.error("[mai-room] enter failed:", err.message);
      return res.status(500).json({ error: "Internal error" });
    }
  });

  app.get("/api/mai-room/d/:name", (req, res) => {
    res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" });
    try {
      const data = vault.take(req.get("x-mai-room"), req.params.name);
      if (!data) {
        note("refused", req);
        return res.status(404).json({ error: "Not found" });
      }
      return res.type("application/octet-stream").send(data);
    } catch (err) {
      console.error("[mai-room] read failed:", err.message);
      return res.status(500).json({ error: "Internal error" });
    }
  });
}

module.exports = { register, sameSite, note };
