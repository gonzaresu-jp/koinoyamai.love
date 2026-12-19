'use strict';
// AI 呼び出しのクォータ／使用量を記録する。
//
// 背景: Gemini / Groq はレート制限ヘッダを返すのに、これまで一度も読んでいなかった
// （headers.get の利用は AI 呼び出し側にゼロ）。Cloudflare は body の usage.neurons
// のみ取得している＝唯一の成功例。そこで呼び出し毎に
//   - レート制限系ヘッダ（x-ratelimit-* / x-goog-quota-* / retry-after など）
//   - body の usage（トークン数）
//   - ステータス別カウント
// を tmp/ai_quota_state.json に蓄積する。
//
// 保存先を DB にしない理由: 既存の minutes_neurons_state.json と同じ JSON 状態方式で
// スキーマ移行が不要、書込みもデバウンス済みで呼び出し毎の IO を抑えるため。

const path = require('path');
const { readJson, updateJson } = require('./atomic-json');

// テスト時のみ AI_QUOTA_STATE_PATH で保存先を差し替えられる
const STATE_PATH = process.env.AI_QUOTA_STATE_PATH || path.join(__dirname, '..', 'tmp', 'ai_quota_state.json');
// レート制限に関係しうるヘッダだけ拾う（認証系ヘッダは絶対に書かない）
const QUOTA_HEADER_RE = /^(x-ratelimit|x-goog-quota|x-quota|ratelimit|retry-after|x-ai-quota)/i;
const WRITE_DEBOUNCE_MS = 2000;
const LATEST_FIELDS = ['at', 'headers', 'usage', 'kind', 'model', 'lastError'];

// base: 最後にディスクから読んだ（または保存した）状態
// pending: このプロセスでまだ保存していない差分（calls / statuses は加算量、その他は最新値）
// 保存時は差分だけを最新のファイル内容へ加算マージするため、別プロセスの書込みで
// calls が巻き戻ったり、保存の非同期実行中に record() された分が消えたりしない。
let base = null;
let baseAt = 0;
let pending = {};
let writeTimer = null;
let flushing = null;

function loadBase() {
  const now = Date.now();
  // 60秒以内なら同じ内容を使う（プロセス内で複数呼び出しが連発してもIOしない）
  if (base && now - baseAt < 60000) return base;
  base = readJson(STATE_PATH, { providers: {} });
  if (!base.providers || typeof base.providers !== 'object') base.providers = {};
  baseAt = now;
  return base;
}

function mergeDelta(target, delta) {
  const out = { ...(target || {}) };
  out.calls = Number(out.calls || 0) + Number(delta.calls || 0);
  out.statuses = { ...(out.statuses && typeof out.statuses === 'object' ? out.statuses : {}) };
  for (const [status, count] of Object.entries(delta.statuses || {})) {
    out.statuses[status] = Number(out.statuses[status] || 0) + Number(count || 0);
  }
  // 記録時刻が古い差分でヘッダ等の最新値を上書きしない（件数の加算は常に行う）
  const stale = out.at && delta.at && String(delta.at) < String(out.at);
  if (!stale) {
    for (const key of LATEST_FIELDS) {
      if (delta[key] !== undefined) out[key] = delta[key];
    }
  }
  return out;
}

function addPending(into, from) {
  for (const [name, delta] of Object.entries(from)) {
    const cur = into[name] || { calls: 0, statuses: {} };
    into[name] = mergeDelta(cur, delta);
  }
  return into;
}

function view() {
  const b = loadBase();
  const providers = { ...b.providers };
  for (const [name, delta] of Object.entries(pending)) {
    providers[name] = mergeDelta(providers[name], delta);
  }
  return { ...b, providers };
}

function flush() {
  if (flushing) return flushing;
  const snapshot = pending;
  pending = {};
  if (!Object.keys(snapshot).length) return Promise.resolve(view());
  flushing = updateJson(STATE_PATH, latest => {
    latest.providers = latest.providers && typeof latest.providers === 'object' ? latest.providers : {};
    for (const [name, delta] of Object.entries(snapshot)) {
      latest.providers[name] = mergeDelta(latest.providers[name], delta);
    }
    latest.updatedAt = new Date().toISOString();
    return latest;
  }).then(saved => {
    base = saved;
    baseAt = Date.now();
    return view();
  }).catch(e => {
    // 失敗した差分は捨てずに次回へ持ち越す（保存中に増えた差分とも加算で合わせる）
    pending = addPending(addPending({}, snapshot), pending);
    console.error('[ai-quota] save failed:', e.message);
    return view();
  }).finally(() => {
    flushing = null;
    if (Object.keys(pending).length) save();
  });
  return flushing;
}

function save() {
  if (writeTimer) return; // まとめて書く
  writeTimer = setTimeout(() => {
    writeTimer = null;
    // 保存中なら、完了時の finally が残りの差分を再スケジュールする
    if (!flushing) flush();
  }, WRITE_DEBOUNCE_MS);
  if (writeTimer.unref) writeTimer.unref();
}

function pickQuotaHeaders(res) {
  const out = {};
  try {
    const h = res && res.headers;
    if (!h) return out;
    if (typeof h.forEach === 'function') {
      h.forEach((value, key) => {
        const k = String(key || '').toLowerCase();
        if (QUOTA_HEADER_RE.test(k) && value) out[k] = String(value);
      });
    } else if (typeof h.entries === 'function') {
      for (const [key, value] of h.entries()) {
        const k = String(key || '').toLowerCase();
        if (QUOTA_HEADER_RE.test(k) && value) out[k] = String(value);
      }
    }
  } catch (e) { /* ヘッダ取得失敗は記録を諦めるだけで処理は止めない */ }
  return out;
}

/**
 * AI 呼び出し1回ぶんを記録する。
 * @param {string} provider  'gemini' | 'groq' | 'cloudflare' | 'ollama'
 * @param {object|null} res  fetch の Response（ヘッダ取得用）
 * @param {object|null} body パース済みのレスポンス body（usage 拾い用）
 * @param {object} [meta]    { usage, kind, model }
 */
function record(provider, res, body, meta = {}) {
  try {
    const p = pending[provider] = pending[provider] || {
      calls: 0, statuses: {},
    };
    p.calls += 1;
    p.at = new Date().toISOString();

    const status = res && res.status ? String(res.status) : 'unknown';
    p.statuses[status] = (p.statuses[status] || 0) + 1;

    const headers = pickQuotaHeaders(res);
    if (Object.keys(headers).length) p.headers = headers;

    // OpenAI互換の usage（トークン数）
    const usage = meta.usage || (body && typeof body === 'object' ? body.usage : null);
    if (usage && typeof usage === 'object') p.usage = usage;

    if (meta.kind) p.kind = meta.kind;
    if (meta.model) p.model = meta.model;
    if (meta.error) p.lastError = String(meta.error).slice(0, 300);

    save();
    return true;
  } catch (e) {
    // 計測の失敗が本処理を止めてはいけない
    console.error('[ai-quota] record failed:', e.message);
    return false;
  }
}

function read() {
  return view();
}

module.exports = { record, read, flush, STATE_PATH };
