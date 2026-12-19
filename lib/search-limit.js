"use strict";
/**
 * lib/search-limit.js — 公開検索 API 共通のレート制限とクエリ長上限
 *
 * 埋め込み計算・ベクトル検索・上流 FTS を伴う公開検索（/api/search・
 * /api/archive/search の semantic/hybrid・/api/shortcut?q=）は 1 リクエストあたりの
 * 処理コストが通常 API より大きい。IP 単位の共通バケツで回数を絞り、クエリ長も揃えて
 * 上限を設ける（issue #283）。
 *
 * - レート制限は**全検索エンドポイントで 1 つのバケツを共有**する（エンドポイントを
 *   替えて上限を回避できないように）。
 * - 上限回数は SEARCH_RATE_LIMIT_PER_MIN で調整できる（既定 30 回/分/IP）。
 */
const rateLimit = require("express-rate-limit");
const { ipKeyGenerator } = require("express-rate-limit");

const SEARCH_WINDOW_MS = 60 * 1000;
const DEFAULT_SEARCH_MAX_PER_WINDOW = 30;
/** 公開検索のクエリ長上限（文字数）。既存の /api/archive/search・/api/shortcut と同じ値 */
const MAX_SEARCH_QUERY_CHARS = 100;

function searchMaxPerWindow() {
  const n = parseInt(process.env.SEARCH_RATE_LIMIT_PER_MIN || "", 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SEARCH_MAX_PER_WINDOW;
}

/**
 * 検索用レートリミッタを作る。テストでは独立したインスタンスを作れるように関数にしている。
 * @param {{ max?: number, windowMs?: number, message?: any }} [opts]
 */
function createSearchLimiter(opts = {}) {
  return rateLimit({
    windowMs: opts.windowMs || SEARCH_WINDOW_MS,
    max: opts.max || searchMaxPerWindow(),
    // trust proxy は loopback のみ（server.js）。req.ip はその前提で決まる。
    keyGenerator: (req) => ipKeyGenerator(req.ip || (req.socket && req.socket.remoteAddress) || "unknown"),
    standardHeaders: true,
    legacyHeaders: false,
    validate: { trustProxy: false },
    message: opts.message || { error: "Too many search requests, please try again later." },
  });
}

// プロセス内で共有する既定のリミッタ（全検索エンドポイントで同じバケツを使う）
let sharedLimiter = null;
function sharedSearchLimiter() {
  if (!sharedLimiter) sharedLimiter = createSearchLimiter();
  return sharedLimiter;
}

/**
 * 条件付きでリミッタを掛けるミドルウェア。predicate が false のリクエストは素通しする
 * （例: /api/archive/search は keyword モードを対象外にする）。
 * @param {(req: any) => boolean} predicate
 * @param {Function} [limiter]
 */
function limitSearchWhen(predicate, limiter) {
  return (req, res, next) => {
    let applies = false;
    try { applies = !!predicate(req); } catch { applies = true; }
    if (!applies) return next();
    return (limiter || sharedSearchLimiter())(req, res, next);
  };
}

module.exports = {
  MAX_SEARCH_QUERY_CHARS,
  createSearchLimiter,
  sharedSearchLimiter,
  limitSearchWhen,
};
