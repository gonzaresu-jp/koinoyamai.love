"use strict";
// 回帰テスト [65] YouTube RSS 503 バックオフ＋ログ抑制
// 2027-01-02: 503 が10分間隔ログで約288件/日となり Log Anomaly 警告水準に達した。
// axios.get / 時刻を差し替えて、バックオフ遷移・ログ抑制・回復を検証する。
const path = require("path");

const T0 = 1_700_000_000_000;
const CH = "UCtestchannel0000000000";

async function withScraper(projectDir, fn) {
  const file = require.resolve(path.join(projectDir, "src", "scrapers", "youtube.js"));
  const axios = require("axios");
  const saved = {
    cache: require.cache[file],
    get: axios.get,
    now: Date.now,
    log: console.log, warn: console.warn, error: console.error,
  };
  const h = { now: T0, logs: [], calls: 0, handler: null };
  h.count = (re) => h.logs.filter((l) => re.test(l)).length;
  try {
    for (const k of ["log", "warn", "error"]) console[k] = (...a) => h.logs.push(a.map(String).join(" "));
    Date.now = () => h.now;
    axios.get = async (...a) => { h.calls++; return h.handler(...a); };
    delete require.cache[file];
    h.yt = require(file);
    await fn(h);
  } finally {
    axios.get = saved.get;
    Date.now = saved.now;
    console.log = saved.log; console.warn = saved.warn; console.error = saved.error;
    if (saved.cache) require.cache[file] = saved.cache; else delete require.cache[file];
  }
  return h;
}

const err503 = () => { throw Object.assign(new Error("Request failed with status code 503"), { response: { status: 503 } }); };
const err404 = () => { throw Object.assign(new Error("Request failed with status code 404"), { response: { status: 404 } }); };
const okEmpty = () => ({ status: 200, data: "<feed></feed>" });

module.exports = {
  id: 65,
  async run(ctx) {
    const { projectDir } = ctx; const ok = (cond, name) => ctx.ok(name, cond);
    console.log("\n[65] YouTube RSS 503 バックオフ＋ログ抑制");

    await withScraper(projectDir, async (h) => {
      h.handler = err503;
      const r1 = await h.yt.fetchRssVideoIds(CH);
      ok(r1 === null, "503: nullを返す（プレイリストフォールバックへ）");
      ok(h.calls === 3, `503: リトライ3回 (calls=${h.calls})`);
      ok(h.count(/Error for/) === 1, "503: 初回ログ1件");
      ok(h.yt._rssBackoff.get(CH)?.failures === 1, "503: バックオフ記録 failures=1");

      // バックオフ中（10分未満）はRSSを叩かない
      h.now += 5 * 60 * 1000;
      const callsBefore = h.calls;
      const r2 = await h.yt.fetchRssVideoIds(CH);
      ok(r2 === null && h.calls === callsBefore, "バックオフ中: RSS取得スキップ");
      ok(h.count(/Error for/) === 1, "バックオフ中: ログ増えない");

      // 10分経過で再試行、失敗でバックオフ20分へ
      h.now += 6 * 60 * 1000;
      await h.yt.fetchRssVideoIds(CH);
      ok(h.yt._rssBackoff.get(CH)?.failures === 2, "再失敗: failures=2");
      ok(h.count(/Error for/) === 1, "同一状態1時間以内: ログ抑制");

      // 1時間要約: 抑制件数併記で再ログ
      h.now += 61 * 60 * 1000;
      await h.yt.fetchRssVideoIds(CH);
      ok(h.count(/Error for/) === 2, "1時間経過: 要約ログ");
      ok(h.logs.some((l) => /件抑制/.test(l)), "要約に抑制件数併記");

      // 回復: バックオフ解除＋回復ログ
      h.now += 61 * 60 * 1000;
      h.handler = okEmpty;
      const r3 = await h.yt.fetchRssVideoIds(CH);
      ok(Array.isArray(r3), "回復: 配列を返す");
      ok(!h.yt._rssBackoff.has(CH), "回復: バックオフ解除");
      ok(h.count(/Recovered/) === 1, "回復: ログ1件");
    });

    await withScraper(projectDir, async (h) => {
      h.handler = err503;
      await h.yt.fetchRssVideoIds(CH);
      h.now += 11 * 60 * 1000;
      await h.yt.fetchRssVideoIds(CH);
      h.handler = okEmpty;
      h.now += 21 * 60 * 1000;
      await h.yt.fetchRssVideoIds(CH);
      ok(h.count(/Recovered/) === 1, "回復後再障害: Recovered 1件");
      h.handler = err503;
      h.now += 5 * 60 * 1000;
      await h.yt.fetchRssVideoIds(CH);
      ok(h.count(/Error for/) === 2, "回復後1時間以内の再失敗: 初回ログ即時");
      ok(!h.logs.some((l) => /件抑制/.test(l)), "回復後再失敗: 抑制件数を持ち越さない");
    });

    await withScraper(projectDir, async (h) => {
      h.handler = err404;
      await h.yt.fetchRssVideoIds(CH);
      ok(!h.yt._rssBackoff.has(CH), "404: バックオフしない（既存挙動維持）");
      ok(h.count(/Error for/) === 1, "404: ログ1件");
    });

    await withScraper(projectDir, async (h) => {
      ok(h.yt.rssBackoffDelayMs(1) === 10 * 60 * 1000, "delay: 1回目10分");
      ok(h.yt.rssBackoffDelayMs(2) === 20 * 60 * 1000, "delay: 2回目20分");
      ok(h.yt.rssBackoffDelayMs(3) === 40 * 60 * 1000, "delay: 3回目40分");
      ok(h.yt.rssBackoffDelayMs(9) === 60 * 60 * 1000, "delay: 上限60分");
    });
  },
};
