"use strict";
// 回帰テスト [56] TwitCasting API エラー時の間引き（401/403 バックオフ＋ログ抑制）
// 2026-12-30: 401 が 5 秒ごとに連打され worker ログが数千件に膨らんだ事故の再発防止。
// ネットワーク無し・純粋関数のみで検証する。
const path = require("path");

module.exports = {
  id: 56,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[56] TwitCasting API 401/403 バックオフ＋ログ抑制");
    const tc = require(path.join(projectDir, "src", "scrapers", "twitcasting.js"));
    const { noteApiResult, apiBackoffDelayMs, API_BACKOFF_MAX_MS, API_ERROR_LOG_INTERVAL_MS } = tc._test;

    // --- 401 継続: 指数バックオフで最大10分、ログは初回のみ ---
    {
      const state = new Map();
      const t0 = 1_700_000_000_000;
      const r1 = noteApiResult("c:koinoya_mai", 401, t0, state);
      ok("401 初回はログを出す", r1.shouldLog === true && r1.failures === 1);
      ok("401 初回の待機は通常間隔より長い", r1.delayMs > 5000, `delay=${r1.delayMs}`);
      ok("次回 API 呼び出し時刻が待機分だけ先になる", r1.nextApiAt === t0 + r1.delayMs);
      let prev = r1.delayMs;
      let monotonic = true;
      let logs = 0;
      let last = r1;
      for (let i = 0; i < 20; i++) {
        last = noteApiResult("c:koinoya_mai", 401, t0 + (i + 1) * 1000, state);
        if (last.delayMs < prev) monotonic = false;
        prev = last.delayMs;
        if (last.shouldLog) logs++;
      }
      ok("401 継続で待機が単調に伸びる", monotonic);
      ok("401 継続の待機上限は10分", last.delayMs === API_BACKOFF_MAX_MS, `delay=${last.delayMs}`);
      ok("401 継続中（1時間以内）は追加ログを出さない", logs === 0, `logs=${logs}`);
      ok("抑制したログ件数を数えている", last.suppressed > 0, `suppressed=${last.suppressed}`);

      // 1時間経過でサマリログを1回出す
      const rHour = noteApiResult("c:koinoya_mai", 401, t0 + API_ERROR_LOG_INTERVAL_MS + 1000, state);
      ok("1時間経過でサマリログを出す", rHour.shouldLog === true);
      const rNext = noteApiResult("c:koinoya_mai", 401, t0 + API_ERROR_LOG_INTERVAL_MS + 2000, state);
      ok("サマリ直後は再び抑制する", rNext.shouldLog === false);

      // 成功で復帰し、状態が消える
      const rOk = noteApiResult("c:koinoya_mai", 200, t0 + API_ERROR_LOG_INTERVAL_MS + 3000, state);
      ok("成功で recovered になり通常間隔へ戻る", rOk.recovered === true && rOk.failures === 0 && rOk.delayMs === 5000);
      ok("成功後はエラー状態が残らない", state.size === 0);
      const rOk2 = noteApiResult("c:koinoya_mai", 200, t0 + API_ERROR_LOG_INTERVAL_MS + 4000, state);
      ok("正常継続では recovered ログを出さない", rOk2.recovered === false && rOk2.shouldLog === false);
    }

    // --- ステータス変化時はログを出す ---
    {
      const state = new Map();
      const t0 = 1_700_000_100_000;
      noteApiResult("s", 401, t0, state);
      const r = noteApiResult("s", 403, t0 + 1000, state);
      ok("401→403 の変化時はログを出す", r.shouldLog === true && r.failures === 2);
    }

    // --- 429 / 5xx / 接続エラーも高速リトライにならない ---
    {
      ok("429 初回でも最低60秒待つ", apiBackoffDelayMs(429, 1) >= 60 * 1000, `delay=${apiBackoffDelayMs(429, 1)}`);
      ok("429 継続の上限は10分", apiBackoffDelayMs(429, 30) === API_BACKOFF_MAX_MS);
      ok("503 継続の上限は5分", apiBackoffDelayMs(503, 30) === 5 * 60 * 1000);
      ok("接続エラー(status=0)も伸びる", apiBackoffDelayMs(0, 3) > 5000 && apiBackoffDelayMs(0, 30) === 5 * 60 * 1000);
      ok("403 は 401 と同じ扱い", apiBackoffDelayMs(403, 4) === apiBackoffDelayMs(401, 4));
    }

    // --- screenId ごとに独立 ---
    {
      const state = new Map();
      const t0 = 1_700_000_200_000;
      noteApiResult("a", 401, t0, state);
      const rb = noteApiResult("b", 401, t0 + 1000, state);
      ok("別 screenId は初回としてログを出す", rb.shouldLog === true && rb.failures === 1);
    }
  },
};
