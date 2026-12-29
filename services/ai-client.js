'use strict';
// ai-client.js - OpenAI互換 chat completions の共通クライアント
//
// 背景（2026-12-12 整理）: AI 呼び出しが minutes-gen / tweet-analyzer / rag.js に
// 散らばり、プロバイダ切替・リトライ・エラー判定を各所で再実装していた。
// モデル廃止（410）を「予算切れ」として検知できず数日回り続けた事故
// （2026-12-05〜11）を受け、エラー分類と経路切替をここへ一元化する。
// 全体像は docs/AI-PIPELINE.md を参照。
//
// 経路(route) = { name, endpoint, apiKey, model, headers?, body?, kind? }
//   kind   : ai-quota 記録用の種別（省略時は呼び出し側の opts.kind）
//   name   : ai-quota 記録用のプロバイダ名（'cloudflare' | 'groq' | 'gemini' | 'ollama' 等）
//   body   : 経路固有のリクエスト追加パラメータ
//            （例: Cloudflare gemma-4 の chat_template_kwargs: { enable_thinking: false }）
//
// エラー分類:
//   fatalConfig    401/403/404/410。モデル廃止・不存在・認証エラー。リトライしても直らない
//   dailyExhausted 日次枠の枯渇（CF neurons / Groq TPD・RPD）。翌日まで回復しない
//   rateLimit      429（分間制限等）。retry-after を尊重して待てば回復する
//   transient      408/5xx/ネットワーク/タイムアウト。指数バックオフでリトライ
//   clientError    その他 4xx。リクエスト自体の問題で、既定ではリトライも切替もしない
//
// 呼び出し側の責務（ここではやらない）:
//   - 予算管理（neurons の残量判定・ペース制御・経路の固定）は呼び出し側が
//     routes の組み立てと onUsage / onFallback フックで制御する
//   - 出力の後処理（<think> 除去・JSON パース）は呼び出し側

const aiQuota = require('./ai-quota');

const FATAL_STATUSES = [401, 403, 404, 410];
const DAILY_EXHAUSTED_RE = /daily free allocation|used up your daily|tokens per day|requests per day|\bTPD\b|\bRPD\b/i;
const DEFAULT_FALLBACK_ON = ['fatalConfig', 'dailyExhausted', 'rateLimit'];
const RETRYABLE = ['transient', 'rateLimit'];

class AiClientError extends Error {
  constructor(message, { classification, status, provider, model, retryAfterMs, attempts } = {}) {
    super(message);
    this.name = 'AiClientError';
    this.classification = classification;
    this.status = status;
    this.provider = provider;
    this.model = model;
    this.retryAfterMs = retryAfterMs;
    this.attempts = attempts || [];
    // 既存呼び出し側の判定（e.fatalConfig / e.cfDailyExhausted）との互換
    this.fatalConfig = classification === 'fatalConfig';
    this.cfDailyExhausted = classification === 'dailyExhausted';
  }
}

function classifyHttpError(status, bodyText) {
  if (FATAL_STATUSES.includes(status)) return 'fatalConfig';
  if (status === 429) {
    return DAILY_EXHAUSTED_RE.test(String(bodyText || '')) ? 'dailyExhausted' : 'rateLimit';
  }
  if (status === 408 || status >= 500) return 'transient';
  return 'clientError';
}

// retry-after / x-ratelimit-reset-* を待機 ms へ（minutes-gen から移設。Groq の "2h8m9.599s" 形式対応）
function parseRetryAfterMs(headers) {
  if (!headers || typeof headers.get !== 'function') return null;
  const raw =
    headers.get('retry-after') ||
    headers.get('x-ratelimit-reset-tokens') ||
    headers.get('x-ratelimit-reset-requests');
  if (!raw) return null;
  const s = String(raw).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.min(Math.round(parseFloat(s) * 1000), 120000);
  let ms = 0;
  let matched = false;
  const re = /(\d+(?:\.\d+)?)(h|m|s)/g;
  let m;
  while ((m = re.exec(s))) {
    matched = true;
    const v = parseFloat(m[1]);
    ms += m[2] === 'h' ? v * 3600000 : m[2] === 'm' ? v * 60000 : v * 1000;
  }
  if (!matched) return null;
  return Math.min(Math.round(ms), 120000);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildBody(route, opts, stream) {
  const body = {
    model: route.model,
    messages: opts.messages,
    ...(route.body || {}),
    ...(opts.extraBody || {}),
  };
  if (opts.temperature != null) body.temperature = opts.temperature;
  if (opts.maxTokens != null) body.max_tokens = opts.maxTokens;
  if (opts.responseFormat) body.response_format = opts.responseFormat;
  if (opts.reasoningEffort) body.reasoning_effort = opts.reasoningEffort;
  if (stream) body.stream = true;
  return body;
}

// 1経路ぶんの試行。成功時は { res, data }（stream 時は data=null）、
// 失敗時は AiClientError を投げる（リトライ可否は呼び出し側 chat() が判定）。
async function attemptRoute(route, opts, stream) {
  const fetchImpl = opts.fetchImpl || fetch;
  const quotaImpl = opts.quotaImpl || aiQuota.record;
  let res = null;
  try {
    res = await fetchImpl(route.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(route.apiKey ? { Authorization: `Bearer ${route.apiKey}` } : {}),
        ...(route.headers || {}),
      },
      body: JSON.stringify(buildBody(route, opts, stream)),
      signal: opts.signal
        ? AbortSignal.any([AbortSignal.timeout(opts.timeoutMs || 60000), opts.signal])
        : AbortSignal.timeout(opts.timeoutMs || 60000),
    });
    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      quotaImpl(route.name, res, null, {
        kind: route.kind || opts.kind, model: route.model, error: `api ${res.status}`,
      });
      throw new AiClientError(`api ${res.status}: ${bodyText.slice(0, 300)}`, {
        classification: classifyHttpError(res.status, bodyText),
        status: res.status,
        provider: route.name,
        model: route.model,
        retryAfterMs: parseRetryAfterMs(res.headers),
      });
    }
    if (stream) return { res, data: null };
    const data = await res.json();
    quotaImpl(route.name, res, data, { kind: route.kind || opts.kind, model: route.model });
    return { res, data };
  } catch (e) {
    if (e instanceof AiClientError) throw e;
    // ネットワーク断・タイムアウト等。応答が無い失敗も quota に記録する
    if (!res) {
      quotaImpl(route.name, null, null, {
        kind: route.kind || opts.kind, model: route.model, error: e.message,
      });
    }
    throw new AiClientError(e.message, {
      classification: 'transient',
      provider: route.name,
      model: route.model,
    });
  }
}

/**
 * 経路を順に試す共通ループ。
 * 各経路では transient / rateLimit のみ retries 回までリトライし、
 * fallbackOn に該当する分類で落ちたら次の経路へ進む。
 */
async function runRoutes(opts, stream) {
  const routes = (opts.routes || []).filter((r) => r && r.endpoint && r.model);
  if (routes.length === 0) {
    throw new AiClientError('no AI route configured', { classification: 'fatalConfig' });
  }
  const retries = opts.retries != null ? opts.retries : 2;
  const fallbackOn = opts.fallbackOn || DEFAULT_FALLBACK_ON;
  const sleepImpl = opts.sleepImpl || sleep;
  const attempts = [];
  let lastErr = null;

  for (let ri = 0; ri < routes.length; ri++) {
    const route = routes[ri];
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const { res, data } = await attemptRoute(route, opts, stream);
        const usage = data && data.usage ? data.usage : null;
        if (opts.onUsage) {
          opts.onUsage({
            provider: route.name, model: route.model, usage,
            neurons: usage && usage.neurons != null ? usage.neurons : null,
          });
        }
        return {
          res,
          data,
          content: data ? (data.choices?.[0]?.message?.content || '') : null,
          usage,
          provider: route.name,
          model: route.model,
          routeIndex: ri,
          attempts,
        };
      } catch (e) {
        lastErr = e;
        attempts.push({
          provider: route.name, model: route.model,
          classification: e.classification, status: e.status, message: e.message,
        });
        const canRetry = RETRYABLE.includes(e.classification) && attempt < retries;
        if (canRetry) {
          const base = opts.retryDelayMs != null ? opts.retryDelayMs : 2000;
          const wait = e.retryAfterMs || Math.min(base * Math.pow(2, attempt), 80000);
          await sleepImpl(wait + Math.floor(Math.random() * 1000));
          continue;
        }
        break; // この経路は終了。次経路へ進むかは下で判定
      }
    }
    const hasNext = ri < routes.length - 1;
    if (!hasNext || !fallbackOn.includes(lastErr.classification)) break;
    if (opts.onFallback) {
      opts.onFallback({
        from: route, to: routes[ri + 1],
        classification: lastErr.classification, error: lastErr,
      });
    }
  }
  lastErr.attempts = attempts;
  throw lastErr;
}

/**
 * chat completions（非ストリーム）。
 * @returns {Promise<{content, usage, provider, model, routeIndex, attempts}>}
 */
async function chat(opts) {
  const r = await runRoutes(opts, false);
  return {
    content: r.content,
    data: r.data,
    usage: r.usage,
    provider: r.provider,
    model: r.model,
    routeIndex: r.routeIndex,
    attempts: r.attempts,
  };
}

/**
 * chat completions（ストリーム）。初期応答が OK になった時点で返し、
 * 以後の読み取りは呼び出し側。経路切替は初期応答のエラー分類でのみ行う。
 * @returns {Promise<{res, provider, model, routeIndex, attempts}>}
 */
async function chatStream(opts) {
  const r = await runRoutes(opts, true);
  return {
    res: r.res,
    provider: r.provider,
    model: r.model,
    routeIndex: r.routeIndex,
    attempts: r.attempts,
  };
}

module.exports = {
  chat,
  chatStream,
  classifyHttpError,
  parseRetryAfterMs,
  AiClientError,
};
