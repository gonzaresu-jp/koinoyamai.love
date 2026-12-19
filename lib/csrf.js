"use strict";
/**
 * lib/csrf.js — /api/ の状態変更リクエスト（POST/PUT/PATCH/DELETE）の送信元判定（#282 SEC-12）
 *
 * 判定順:
 *   1. Origin（無ければ Referer）が http(s) の具体的なオリジンで、自オリジンと異なる → 拒否（従来どおり）
 *   2. Sec-Fetch-Site が cross-site / same-site → 拒否
 *      ブラウザ自身が「別サイト発」と申告している。Origin: null（sandbox iframe・data: URL 等）や
 *      Origin ヘッダ欠落で 1. をすり抜ける経路をここで止める。
 *   3. Origin が "null" 等の不透明値で Sec-Fetch-Site も無く、管理者の暗黙の資格情報
 *      （adminToken Cookie / tailnet 自動認証ヘッダ）が付いている → 拒否
 *
 * Origin: null を一律には拒否しない理由:
 *   公開ページは nginx で `Referrer-Policy: no-referrer` を返しており、この方針下では
 *   **同一オリジンの fetch POST でもブラウザは `Origin: null` を送る**（Fetch 仕様の
 *   "serialize a request origin"）。一律拒否するとサイトの全フォーム・設定保存が壊れる。
 *   代わりに、現行ブラウザが必ず付ける Sec-Fetch-Site で同一オリジンかを判定する。
 *   Sec-Fetch-Site を送らない古いブラウザ＋Origin: null は、一般ユーザー経路（SameSite=Strict の
 *   session Cookie で守られている）では従来どおり通し、管理者経路だけ拒否する。
 *
 * Origin も Referer も Sec-Fetch-Site も無いリクエストはブラウザ以外（アプリ・サーバー間通信）なので通す。
 */

const STATE_CHANGING = new Set(["POST", "PUT", "DELETE", "PATCH"]);

function normalizeOrigin(value) {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") ? url.origin : null;
  } catch { return null; }
}

function headerValue(v) {
  if (Array.isArray(v)) return String(v[0] ?? "");
  return typeof v === "string" ? v : "";
}

/**
 * @param {{
 *   method: string,
 *   origin?: string, referer?: string, secFetchSite?: string,
 *   requestOrigin: string|null,
 *   hasAdminAmbientCredential?: boolean,
 * }} p
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
function checkCsrf(p) {
  if (!STATE_CHANGING.has(String(p.method || "").toUpperCase())) return { ok: true };
  const origin = headerValue(p.origin).trim();
  const referer = headerValue(p.referer).trim();
  const site = headerValue(p.secFetchSite).trim().toLowerCase();

  const sourceOrigin = normalizeOrigin(origin) || normalizeOrigin(referer);
  if (sourceOrigin && sourceOrigin !== p.requestOrigin) return { ok: false, reason: "origin-mismatch" };

  if (site === "cross-site" || site === "same-site") return { ok: false, reason: "sec-fetch-site" };

  // Origin ヘッダはあるが具体的なオリジンでない（"null" 等）
  const opaqueOrigin = !!origin && !normalizeOrigin(origin);
  if (opaqueOrigin && !site && p.hasAdminAmbientCredential) return { ok: false, reason: "opaque-origin-admin" };

  return { ok: true };
}

/**
 * Express ミドルウェア版。
 * @param {{ publicUrl?: string, skip?: (req: any) => boolean }} [opts]
 */
function csrfMiddleware(opts = {}) {
  return (req, res, next) => {
    if (opts.skip && opts.skip(req)) return next();
    const requestOrigin = normalizeOrigin(opts.publicUrl || process.env.PUBLIC_URL || `${req.protocol}://${req.get("host")}`);
    const result = checkCsrf({
      method: req.method,
      origin: req.headers.origin,
      referer: req.headers.referer,
      secFetchSite: req.headers["sec-fetch-site"],
      requestOrigin,
      hasAdminAmbientCredential: !!(req.cookies && req.cookies.adminToken) || !!req.headers["x-tailnet-admin"],
    });
    if (!result.ok) return res.status(403).json({ error: "CSRF token mismatch or unauthorized origin" });
    next();
  };
}

module.exports = { checkCsrf, csrfMiddleware, normalizeOrigin };
