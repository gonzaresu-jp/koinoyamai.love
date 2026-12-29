"use strict";
// 回帰テスト [42] 共通 AI クライアント（services/ai-client.js）
// ネットワーク無し・fetch スタブで経路切替とエラー分類を検証する。
const path = require("path");

function fakeRes(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headers[String(k).toLowerCase()] || null },
    async text() { return typeof body === "string" ? body : JSON.stringify(body); },
    async json() { return typeof body === "string" ? JSON.parse(body) : body; },
  };
}

function okBody(content, usage) {
  return { choices: [{ message: { content } }], usage: usage || { total_tokens: 10 } };
}

// responses: endpoint ごとに順に返す応答の配列。Error を入れると throw する
function makeFetch(map) {
  const calls = [];
  const queues = new Map(Object.entries(map).map(([k, v]) => [k, [...v]]));
  const fetchImpl = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    const q = queues.get(url);
    if (!q || q.length === 0) throw new Error("unexpected fetch: " + url);
    const next = q.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetchImpl, calls };
}

module.exports = {
  id: 42,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[42] 共通 AI クライアント（services/ai-client.js）");
    const ai = require(path.join(projectDir, "services", "ai-client.js"));

    const primary = { name: "cloudflare", endpoint: "https://primary.example/v1", apiKey: "k1", model: "m-primary" };
    const fallback = { name: "groq", endpoint: "https://fallback.example/v1", apiKey: "k2", model: "m-fallback" };
    const base = {
      kind: "test",
      routes: [primary, fallback],
      messages: [{ role: "user", content: "hi" }],
      quotaImpl: () => true,
      sleepImpl: async () => {},
      retries: 2,
      retryDelayMs: 1,
    };

    // --- 主経路成功 ---
    {
      const { fetchImpl, calls } = makeFetch({ [primary.endpoint]: [fakeRes(200, okBody("hello"))] });
      const r = await ai.chat({ ...base, fetchImpl });
      ok("主経路成功で content と provider を返す", r.content === "hello" && r.provider === "cloudflare" && r.routeIndex === 0);
      ok("主経路成功時は予備を呼ばない", calls.length === 1);
    }

    // --- 設定エラー(410)で予備へ切替、リトライしない ---
    {
      const { fetchImpl, calls } = makeFetch({
        [primary.endpoint]: [fakeRes(410, "model deprecated")],
        [fallback.endpoint]: [fakeRes(200, okBody("from fallback"))],
      });
      let fallbackNotified = null;
      const r = await ai.chat({ ...base, fetchImpl, onFallback: (i) => { fallbackNotified = i; } });
      ok("410 はリトライせず予備経路へ切替える", r.content === "from fallback" && r.routeIndex === 1 && calls.length === 2);
      ok("onFallback に分類が渡る", fallbackNotified && fallbackNotified.classification === "fatalConfig");
    }

    // --- 日次枯渇(429)で予備へ切替 ---
    {
      const { fetchImpl } = makeFetch({
        [primary.endpoint]: [fakeRes(429, "you have used up your daily free allocation")],
        [fallback.endpoint]: [fakeRes(200, okBody("fb"))],
      });
      const r = await ai.chat({ ...base, fetchImpl });
      ok("日次枯渇は予備経路へ切替える", r.content === "fb" && r.provider === "groq");
    }

    // --- 一時障害(500)は同一経路でリトライして回復 ---
    {
      const { fetchImpl, calls } = makeFetch({
        [primary.endpoint]: [fakeRes(500, "boom"), fakeRes(200, okBody("recovered"))],
      });
      const r = await ai.chat({ ...base, fetchImpl });
      ok("500 は同一経路でリトライして回復する", r.content === "recovered" && calls.length === 2);
    }

    // --- 分間制限(429)は retry-after を待って同一経路でリトライ ---
    {
      const waits = [];
      const { fetchImpl } = makeFetch({
        [primary.endpoint]: [
          fakeRes(429, "rate limited", { "retry-after": "3" }),
          fakeRes(200, okBody("after wait")),
        ],
      });
      const r = await ai.chat({ ...base, fetchImpl, sleepImpl: async (ms) => { waits.push(ms); } });
      ok("分間制限は retry-after 待機後に同一経路で成功する",
        r.content === "after wait" && waits.length === 1 && waits[0] >= 3000 && waits[0] < 4000,
        `waits=${JSON.stringify(waits)}`);
    }

    // --- リトライ上限を超えたら予備へ（rateLimit は fallbackOn 既定に含む） ---
    {
      const { fetchImpl } = makeFetch({
        [primary.endpoint]: [fakeRes(429, "rl"), fakeRes(429, "rl"), fakeRes(429, "rl")],
        [fallback.endpoint]: [fakeRes(200, okBody("fb2"))],
      });
      const r = await ai.chat({ ...base, fetchImpl });
      ok("リトライ上限後は予備経路へ切替える", r.content === "fb2");
    }

    // --- clientError(400)は既定でリトライも切替もしない ---
    {
      const { fetchImpl, calls } = makeFetch({
        [primary.endpoint]: [fakeRes(400, "bad request")],
        [fallback.endpoint]: [fakeRes(200, okBody("should not reach"))],
      });
      let err = null;
      try { await ai.chat({ ...base, fetchImpl }); } catch (e) { err = e; }
      ok("400 は即座に clientError で失敗する",
        !!err && err.classification === "clientError" && calls.length === 1,
        err && err.classification);
    }

    // --- 全経路が設定エラーなら fatalConfig で throw、attempts が残る ---
    {
      const { fetchImpl } = makeFetch({
        [primary.endpoint]: [fakeRes(404, "no model")],
        [fallback.endpoint]: [fakeRes(401, "bad key")],
      });
      let err = null;
      try { await ai.chat({ ...base, fetchImpl }); } catch (e) { err = e; }
      ok("全経路失敗時は最後のエラーと attempts を返す",
        !!err && err.fatalConfig === true && err.attempts.length === 2,
        err && `${err.classification}/${err.attempts && err.attempts.length}`);
    }

    // --- ネットワーク断は transient としてリトライ ---
    {
      const { fetchImpl } = makeFetch({
        [primary.endpoint]: [new Error("socket hang up"), fakeRes(200, okBody("net ok"))],
      });
      const r = await ai.chat({ ...base, fetchImpl });
      ok("ネットワーク断はリトライして回復する", r.content === "net ok");
    }

    // --- 経路固有 body と onUsage(neurons) ---
    {
      const route = { ...primary, body: { chat_template_kwargs: { enable_thinking: false } } };
      const { fetchImpl, calls } = makeFetch({
        [primary.endpoint]: [fakeRes(200, okBody("x", { total_tokens: 5, neurons: 12.5 }))],
      });
      let usageInfo = null;
      await ai.chat({ ...base, routes: [route], fetchImpl, onUsage: (u) => { usageInfo = u; } });
      ok("経路固有 body がリクエストに乗る",
        calls[0].body.chat_template_kwargs && calls[0].body.chat_template_kwargs.enable_thinking === false);
      ok("onUsage に neurons が渡る", usageInfo && usageInfo.neurons === 12.5);
    }

    // --- 分類ヘルパー単体 ---
    ok("classify: 410=fatalConfig", ai.classifyHttpError(410, "") === "fatalConfig");
    ok("classify: 429+TPD=dailyExhausted", ai.classifyHttpError(429, "tokens per day limit") === "dailyExhausted");
    ok("classify: 429+RPD=dailyExhausted", ai.classifyHttpError(429, "Rate limit reached for model `qwen/qwen3.8-27b` on requests per day (RPD): Limit 100, Used 100") === "dailyExhausted");
    ok("classify: 429=rateLimit", ai.classifyHttpError(429, "slow down") === "rateLimit");
    ok("classify: 503=transient", ai.classifyHttpError(503, "") === "transient");
    ok("parseRetryAfterMs: Groq形式", ai.parseRetryAfterMs({ get: () => "1m30s" }) === 90000);
  },
};
