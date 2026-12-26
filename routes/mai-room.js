"use strict";

/**
 * まいちゃんのお部屋のデータを渡す API（本番は公開・ログイン不要。本番以外は管理者ログインが必要）
 *
 * - POST /api/mai-room/enter    … 3分だけ有効な鍵を渡す（同一 IP 10分に20回まで）
 * - GET  /api/mai-room/d/:name  … その鍵で暗号化したデータを渡す（1つの鍵で2回まで、同一 IP 10分に200回まで）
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
const MAX_DATA = 200; // 入室20回 × データ4つ × やり直し1回 = 160 に余裕を足した数

/** 他のサイトのページから呼ばれた時は断る（ブラウザが付けるヘッダで見分ける） */
function sameSite(req) {
  const site = req.get("sec-fetch-site");
  if (site) return site === "same-origin";
  const origin = req.get("origin");
  // 古いブラウザは GET にどちらのヘッダも付けない。GET は入室で受け取った鍵が無いと何も返さないので通す
  if (!origin) return req.method === "GET";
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

/** 本番（NODE_ENV=production）だけ公開する。検証環境や設定もれの時は、管理者ログインが無ければ渡さない */
function gate(env = process.env.NODE_ENV) {
  return env === "production" ? (req, res, next) => next() : require("../lib/admin").requireAuth;
}

function limiter(max) {
  return rateLimit({
    windowMs: WINDOW_MS,
    max,
    keyGenerator: (req) => ipKeyGenerator(clientIp(req)),
    standardHeaders: true,
    legacyHeaders: false,
    validate: { trustProxy: false },
    handler: (req, res) => {
      // 断り続ける間、記録を増やさない（超えた最初の1回だけ書く）
      if (req.rateLimit?.used === max + 1) note("limit", req);
      res.set("Cache-Control", "no-store").status(429).json({ error: "Too many requests, please try again later." });
    },
  });
}

/** どちらの入口にも共通: 控えさせない・検索に出さない・他のサイトから使わせない */
function guard(req, res, next) {
  res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" });
  if (sameSite(req)) return next();
  note("other-site", req);
  return res.status(403).json({ error: "Forbidden" });
}

function register(app, { vault = createVault(process.env.MAI_ROOM_VAULT || path.join(__dirname, "..", "private", "mai-room")), auth = gate() } = {}) {
  app.post("/api/mai-room/enter", limiter(MAX_ENTER), guard, auth, (req, res) => {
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

  app.get("/api/mai-room/d/:name", limiter(MAX_DATA), guard, auth, (req, res) => {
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

module.exports = { register, sameSite, note, gate };
