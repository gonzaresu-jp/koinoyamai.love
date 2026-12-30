"use strict";

// 回帰テスト [58] 開発予定（GitHub issue の roadmap ラベル → GET /api/roadmap）
// ネットワークへは出さない。分類・件数・除外・キャッシュ・トークン非露出・ページの静的殻を見る。

const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  LIMITS,
  TTL_MS,
  excerptFromBody,
  createRoadmapStore,
} = require("../../../services/roadmap");

const NOW = Date.parse("2026-12-30T00:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const AGE = LIMITS.closedMaxAgeDays * DAY;

function gh(n, extra) {
  const updated = new Date(NOW - n * 1000).toISOString();
  return Object.assign({
    number: n,
    title: "予定" + n,
    body: "### 概要\n\n説明" + n + "\n\n### 背景\n\n補足は出さない",
    state: "open",
    labels: [{ name: "roadmap" }, { name: "enhancement" }],
    created_at: updated,
    updated_at: updated,
    closed_at: null,
    html_url: "https://evil.example/issues/" + n,
  }, extra || {});
}

function jsonResponse(body, status, etag, extraHeaders) {
  const extra = extraHeaders || {};
  return {
    status: status || 200,
    headers: {
      get(name) {
        const key = String(name || "").toLowerCase();
        if (key === "etag") return etag || "";
        if (key === "content-type") return "application/json";
        if (Object.prototype.hasOwnProperty.call(extra, key)) return extra[key];
        return "";
      },
    },
    async json() { return body; },
  };
}

function issuesFrom(url, openItems, closedItems) {
  const state = new URL(url).searchParams.get("state");
  return state === "closed" ? closedItems : openItems;
}

const tempDirs = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const MARKERS = ["<!--", "-->", "--!>"];
const hasMarker = (text) => MARKERS.some((marker) => text.includes(marker));

const STORED_ITEM = {
  number: 7,
  title: "前回の予定",
  excerpt: "残す",
  state: "open",
  labels: ["roadmap", "enhancement"],
  updatedAt: "2026-12-30T00:00:00.000Z",
  closedAt: null,
  createdAt: "2026-12-30T00:00:00.000Z",
};

function writeCache(dir, fetchedAt) {
  fs.writeFileSync(path.join(dir, "cache.json"), JSON.stringify({
    fetchedAt, etagOpen: null, etagClosed: null, items: [STORED_ITEM],
  }));
}

// respond(url, opts) の応答で時計を動かせるストア。calls は GitHub へ出た回数。
function clockStore(respond, opts) {
  const o = opts || {};
  const dir = tempDir("roadmap-58-clock-");
  if (o.fetchedAt !== undefined) writeCache(dir, o.fetchedAt);
  const state = { now: NOW, calls: 0, dir };
  const store = createRoadmapStore({
    cacheFile: path.join(dir, "cache.json"),
    token: o.token || "",
    now: () => state.now,
    fetchImpl: async (url, fetchOpts) => {
      state.calls += 1;
      return respond(url, fetchOpts, state);
    },
  });
  state.get = () => store.getPublicRoadmap();
  return state;
}

// 失敗のあと waitMs の直前までは GitHub へ出ず、waitMs で出直すか。
async function retriesAfter(waitMs, respond, opts) {
  const s = clockStore(respond, opts);
  await s.get();
  const first = s.calls;
  const failedAt = s.now;
  await s.get();
  s.now = failedAt + waitMs - 1;
  await s.get();
  const held = s.calls;
  s.now = failedAt + waitMs;
  await s.get();
  return { pass: first > 0 && held === first && s.calls > held, detail: `first=${first} held=${held} after=${s.calls}` };
}

module.exports = {
  id: 58,
  async run(ctx) {
    try {
      await this.cases(ctx);
    } finally {
      for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    }
  },
  async cases(ctx) {
    const { ok, request, projectDir, runtimePagesDir } = ctx;
    console.log("\n[58] 開発予定（roadmap ラベルの issue）");

    const excerpt = excerptFromBody("### 概要\n\n[詳細](https://example.com) の <b>説明</b>\n\n### 背景\n\n出さない");
    ok("概要だけを抜き、リンク先とタグを残さない", excerpt === "詳細 の 説明", excerpt);
    const long = excerptFromBody("あ".repeat(400));
    ok("抜粋は 180 字で打ち切る", long.length === 180 && long.endsWith("…"), String(long.length));
    const nested = excerptFromBody("### 概要\n\n前<!-<!-- 隠し -->-->後<!-- 注記 -->\n\n### 背景\n\n出さない");
    ok("入れ子・重なりのコメントで <!-- を残さない", nested === "前- 後" && !nested.includes("<!--") && !nested.includes("-->"), nested);
    const overlap = excerptFromBody("<!-<!-- -->-->");
    ok("重なったコメント記号を残さない", overlap === "-" && !overlap.includes("<!--") && !overlap.includes("-->"), overlap);
    const plain = excerptFromBody("### 概要\n\n見<!-- secret -->える\n\n### 背景\n\n出さない");
    ok("通常のコメントは中身ごと除く", plain === "見える", plain);
    const unclosed = excerptFromBody("見える<!--まだ終わらない -->途中には残さない<!--まだ");
    ok("未終了コメントでも <!-- と --> を残さない", unclosed === "見える途中には残さないまだ" && !unclosed.includes("<!--") && !unclosed.includes("-->"), unclosed);
    const bang = excerptFromBody("### 概要\n\n見<!-- secret --!>える\n\n### 背景\n\n出さない");
    ok("コメント終了 --!> でも中身ごと除き、記号を残さない", bang === "見える" && !bang.includes("<!--") && !bang.includes("-->") && !bang.includes("--!>"), bang);
    const bangOverlap = excerptFromBody("前<!-<!-- 隠し --!>--!>後");
    ok("重なった --!> でも <!-- と --> と --!> を残さない", bangOverlap === "前-! 後" && !bangOverlap.includes("<!--") && !bangOverlap.includes("-->") && !bangOverlap.includes("--!>"), bangOverlap);
    const bangEnds = excerptFromBody("x<!-<!-- -->--!>y");
    ok("--> と --!> が重なっても終了記号を残さない", bangEnds === "x-! y" && !bangEnds.includes("<!--") && !bangEnds.includes("-->") && !bangEnds.includes("--!>"), bangEnds);
    const bangLeft = excerptFromBody("前--!>後-->まだ<!--");
    ok("残った --!> と --> と <!-- を落とす", bangLeft === "前後まだ" && !bangLeft.includes("<!--") && !bangLeft.includes("-->") && !bangLeft.includes("--!>"), bangLeft);
    const rejoined = [
      "<!--<!<!----", "<!<!<!------", "<!<!<!<!--------", "<!---->-", "<!---!>-", "a<!-<!-- x --!>-b",
      "前<!-`-`後", "<!`--`後", "[<!-](x)-後",
    ].map((src) => [src, excerptFromBody(src)]).filter((pair) => hasMarker(pair[1]));
    ok("記号や記法を外したあとにコメント記号がつながらない", rejoined.length === 0, JSON.stringify(rejoined));
    const pieces = ["<", "!", "-", ">", "`", "[", "](x)"];
    const leaked = [];
    for (let n = 0; n < pieces.length ** 6; n++) {
      let src = "";
      for (let k = n, i = 0; i < 6; i++, k = Math.floor(k / pieces.length)) src += pieces[k % pieces.length];
      if (hasMarker(excerptFromBody("<!" + src + "--"))) leaked.push(src);
    }
    ok("記号の 6 個の組み合わせすべてでコメント記号を残さない", leaked.length === 0, JSON.stringify(leaked.slice(0, 3)));
    const cut = excerptFromBody("見える<!-- 内部メモ" + "x".repeat(20000) + " -->後ろ");
    ok("上限をまたぐコメントの中身を出さない", cut === "見える", cut.slice(0, 40));
    const fill = (unit) => unit.repeat(Math.ceil(65536 / unit.length)).slice(0, 65536);
    const heavy = {
      comments: fill("<!-- -->"),
      opens: fill("<!--"),
      nested: "<!".repeat(4096) + "--".repeat(4096),
      review: "<!-".repeat(12000) + "<!--" + "-".repeat(12000),
      tags: fill("<"),
      brackets: fill("["),
      images: fill("!["),
      links: fill("[a]("),
      spaces: "### 概要\nx" + " ".repeat(60000) + "x",
      newlines: "### 概要\nx" + "\n".repeat(60000) + "x",
    };
    let heavyMs = 0;
    const heavyLeaks = [];
    for (const [name, src] of Object.entries(heavy)) {
      let best = Infinity;
      for (let i = 0; i < 3; i++) {
        const from = process.hrtime.bigint();
        if (hasMarker(excerptFromBody(src))) heavyLeaks.push(name);
        best = Math.min(best, Number(process.hrtime.bigint() - from) / 1e6);
      }
      heavyMs += best;
    }
    ok("64KB の重い本文 10 種を合計 400ms 以内に処理し、記号も残さない",
      heavyMs < 400 && heavyLeaks.length === 0, `${heavyMs.toFixed(1)}ms ${heavyLeaks.join(",")}`);
    const crlf = excerptFromBody("### 概要\r\n\r\n要約です。\r\n\r\n### 背景・困りごと\r\n\r\n出さない");
    ok("CRLF の本文でも概要だけを抜く", crlf === "要約です。", crlf);

    const open = [
      gh(1),
      gh(2, { pull_request: { url: "https://api.github.com/repos/x/y/pulls/2" } }),
      gh(3, { title: "定期評価ログ（テスト）" }),
      gh(4, { labels: [{ name: "roadmap" }, { name: "wontfix" }] }),
      gh(9, { labels: [{ name: "roadmap" }, { name: "bug" }] }),
      gh(10, { labels: [{ name: "roadmap" }, { name: "bug" }, { name: "enhancement" }] }),
    ];
    const closed = [
      gh(11, { state: "closed", closed_at: new Date(NOW - DAY).toISOString() }),
      gh(12, {
        state: "closed",
        closed_at: new Date(NOW - DAY).toISOString(),
        labels: [{ name: "roadmap" }, { name: "bug" }],
      }),
      gh(13, { state: "closed", closed_at: new Date(NOW - AGE).toISOString() }),
      gh(14, { state: "closed", closed_at: new Date(NOW - AGE - 1).toISOString() }),
      gh(15, { state: "closed", closed_at: new Date(NOW - DAY).toISOString(), labels: [{ name: "roadmap" }, { name: "duplicate" }] }),
    ];

    const dir = tempDir("roadmap-58-");
    const token = "roadmap-test-token-not-real";
    let calls = 0;
    let sawAuth = 0;
    let sawAnon = 0;
    const store = createRoadmapStore({
      cacheFile: path.join(dir, "cache.json"),
      token,
      now: () => NOW,
      fetchImpl: async (url, opts) => {
        calls += 1;
        const auth = opts && opts.headers && opts.headers.Authorization;
        if (auth) sawAuth += 1;
        else sawAnon += 1;
        if (auth) return jsonResponse({ message: "bad" }, 401, "");
        return jsonResponse(issuesFrom(url, open, closed), 200, "W/\"1\"");
      },
    });
    const body = await store.getPublicRoadmap();
    const rawCache = fs.readFileSync(path.join(dir, "cache.json"), "utf8");
    const titles = (list) => (list || []).map((item) => item.title);
    ok("401 のトークンでは取り直す", sawAuth === 2 && sawAnon === 2, `auth=${sawAuth} anon=${sawAnon}`);
    ok("予定に enhancement と bug+enhancement だけが入る", titles(body.planned).join(",") === "予定1,予定10", titles(body.planned).join(","));
    ok("既知の問題は bug だけで enhancement が無い", titles(body.known).join(",") === "予定9", titles(body.known).join(","));
    ok("完了は期間内の close だけ", titles(body.done).join(",") === "予定11,予定13", titles(body.done).join(","));
    ok("解消済みは期間内の bug だけ", titles(body.resolved).join(",") === "予定12", titles(body.resolved).join(","));
    ok("URL は自リポジトリの issue だけ", body.planned[0].url === "https://github.com/gonzaresu-jp/koinoyamai.love/issues/1" && body.planned[0].excerpt === "説明1");
    ok("応答とキャッシュにトークンが無い", !JSON.stringify(body).includes(token) && !rawCache.includes(token));
    ok("取得成功時は unavailable でない", body.unavailable === false && body.stale === false && body.label === "roadmap");
    const callsAfterFresh = calls;
    await store.getPublicRoadmap();
    ok("キャッシュの期限内は GitHub を呼ばない", calls === callsAfterFresh, String(calls));

    const many = [];
    for (let n = 1; n <= 45; n++) many.push(gh(n));
    let clock = NOW;
    const capDir = tempDir("roadmap-58-cap-");
    const capStore = createRoadmapStore({
      cacheFile: path.join(capDir, "cache.json"),
      token: "",
      now: () => clock,
      fetchImpl: async (url) => jsonResponse(issuesFrom(url, many, []), 200, "W/\"cap\""),
    });
    const capped = await capStore.getPublicRoadmap();
    ok("open は新しい順で 40 件まで", capped.planned.length === LIMITS.open && capped.planned[0].number === 1 && capped.planned[39].number === 40);

    clock = NOW + TTL_MS + 1;
    let capCalls = 0;
    const staleStoreFetch = createRoadmapStore({
      cacheFile: path.join(capDir, "cache.json"),
      token: "",
      now: () => clock,
      fetchImpl: async () => { capCalls += 1; throw new Error("connect ECONNREFUSED"); },
    });
    const stale = await staleStoreFetch.getPublicRoadmap();
    ok("取得失敗時は前回の内容を stale で返す", stale.stale === true && stale.unavailable === false && stale.planned.length === LIMITS.open, `calls=${capCalls} len=${stale.planned.length}`);

    const emptyDir = tempDir("roadmap-58-empty-");
    const emptyStore = createRoadmapStore({
      cacheFile: path.join(emptyDir, "cache.json"),
      token: "",
      now: () => NOW,
      fetchImpl: async () => { throw new Error("github status 503"); },
    });
    const missing = await emptyStore.getPublicRoadmap();
    ok("キャッシュが無ければ空の案内", missing.unavailable === true && missing.planned.length === 0 && missing.done.length === 0);
    ok("失敗時はキャッシュファイルを作らない", !fs.existsSync(path.join(emptyDir, "cache.json")));

    const MIN = 60 * 1000;
    const fail = (status, headers) => async () => jsonResponse({ message: "no" }, status, "", headers);
    const nowSec = Math.floor(NOW / 1000);
    const waits = [
      ["503 のあとは 5 分", 5 * MIN, fail(503)],
      ["通信エラーのあとは 5 分", 5 * MIN, async () => { throw new Error("connect ECONNREFUSED"); }],
      ["403 の Retry-After（秒）に従う", 2 * MIN, fail(403, { "retry-after": "120" })],
      ["429 の Retry-After（日時）に従う", 10 * MIN, fail(429, { "retry-after": new Date(NOW + 10 * MIN).toUTCString() })],
      ["残数 0 の X-RateLimit-Reset に従う", 20 * MIN, fail(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(nowSec + 1200) })],
      ["残数がある 403 の Reset は使わず 5 分", 5 * MIN, fail(403, { "x-ratelimit-remaining": "55", "x-ratelimit-reset": String(nowSec + 1200) })],
      ["Retry-After: 0 でも 1 分は空ける", MIN, fail(429, { "retry-after": "0" })],
      ["過去の Reset でも 1 分は空ける", MIN, fail(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(nowSec - 600) })],
      ["長すぎる Retry-After は 60 分まで", 60 * MIN, fail(429, { "retry-after": "86400" })],
      ["close 側だけの失敗でも 5 分", 5 * MIN, async (url) => (
        new URL(url).searchParams.get("state") === "closed" ? jsonResponse({}, 503, "") : jsonResponse([gh(1)], 200, "W/\"p\""))],
      ["応答待ちに 8 秒かかった失敗も、失敗した時点から 5 分", 5 * MIN, async (url, o, s) => {
        if (new URL(url).searchParams.get("state") === "open") s.now += 8000;
        throw new Error("timeout");
      }],
    ];
    for (const [name, waitMs, respond] of waits) {
      const empty = await retriesAfter(waitMs, respond);
      const old = await retriesAfter(waitMs, respond, { fetchedAt: NOW - TTL_MS - 1 });
      ok(`失敗後の再取得: ${name}（キャッシュの有無とも）`, empty.pass && old.pass, `空=${empty.detail} 期限切れ=${old.detail}`);
    }
    const anonLimited = await retriesAfter(2 * MIN, async (url, o) => (
      o.headers.Authorization ? jsonResponse({}, 401, "") : jsonResponse({}, 403, "", { "retry-after": "120" })
    ), { token: "roadmap-test-token-not-real" });
    ok("401 のあとトークン無しでも失敗したら間隔を空ける", anonLimited.pass, anonLimited.detail);

    let down = true;
    const recovering = clockStore(async (url) => (
      down ? jsonResponse({}, 503, "") : jsonResponse(issuesFrom(url, [gh(31)], []), 200, "W/\"r\"")
    ), { fetchedAt: NOW - TTL_MS - 1 });
    const staleFirst = await recovering.get();
    const staleHeld = await recovering.get();
    ok("失敗後の待ち時間は前回の内容を stale で返す",
      [staleFirst, staleHeld].every((v) => v.stale === true && v.planned[0] && v.planned[0].number === 7) && recovering.calls === 2,
      String(recovering.calls));
    down = false;
    recovering.now += 5 * MIN;
    const recovered = await recovering.get();
    ok("待ち時間のあとに取得できれば新しい内容へ戻る",
      recovered.stale === false && recovered.planned[0] && recovered.planned[0].number === 31 && recovering.calls === 4,
      String(recovering.calls));

    for (const [name, fetchedAt] of [["範囲外", 9e16], ["未来", NOW + DAY]]) {
      const broken = clockStore(async (url) => jsonResponse(issuesFrom(url, [gh(32)], []), 200, ""), { fetchedAt });
      const healed = await broken.get();
      ok(`fetchedAt が${name}のキャッシュは捨てて取り直す`, healed.stale === false && healed.planned[0] && healed.planned[0].number === 32);
    }

    const secret = "roadmap-test-token-not-real";
    const noisy = clockStore(async () => { throw new Error(secret + "x".repeat(1000)); }, { token: secret });
    const logged = [];
    const originalWarn = console.warn;
    console.warn = (...parts) => { logged.push(parts.join(" ")); };
    try {
      await noisy.get();
    } finally {
      console.warn = originalWarn;
    }
    ok("失敗ログは短く、トークンを含まない", logged.length === 1 && logged[0].length < 300 && !logged[0].includes(secret), String(logged[0] && logged[0].length));

    const none = clockStore(async () => jsonResponse([], 200, ""));
    const noneView = await none.get();
    await none.get();
    ok("該当 0 件は空の成功で、期限内は再取得しない", noneView.unavailable === false && noneView.planned.length === 0 && none.calls === 2, String(none.calls));
    const gone = clockStore(fail(404), { fetchedAt: NOW - TTL_MS - 1 });
    const goneView = await gone.get();
    const goneDisk = JSON.parse(fs.readFileSync(path.join(gone.dir, "cache.json"), "utf8"));
    ok("404 は失敗として扱い、前回の内容を消さない",
      goneView.stale === true && goneView.planned[0] && goneView.planned[0].number === 7 && goneDisk.items.length === 1);
    const hidden = clockStore(async (url, o) => (
      o.headers.Authorization ? jsonResponse({}, 404, "") : jsonResponse(issuesFrom(url, [gh(33)], []), 200, "")
    ), { token: secret });
    const hiddenView = await hidden.get();
    ok("トークン付きの 404 はトークン無しで取り直す", hiddenView.planned[0] && hiddenView.planned[0].number === 33 && hidden.calls === 4, String(hidden.calls));

    let started = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const flightDir = tempDir("roadmap-58-flight-");
    const flight = createRoadmapStore({
      cacheFile: path.join(flightDir, "cache.json"),
      token: "",
      now: () => NOW,
      fetchImpl: async (url) => {
        started += 1;
        await gate;
        return jsonResponse(issuesFrom(url, [gh(8)], []), 200, "W/\"f\"");
      },
    });
    const p1 = flight.getPublicRoadmap();
    const p2 = flight.getPublicRoadmap();
    for (let i = 0; i < 8 && started < 2; i++) await new Promise((r) => setImmediate(r));
    ok("同時の取得は GitHub を 2 回だけ呼ぶ", started === 2, String(started));
    release();
    const [a, b] = await Promise.all([p1, p2]);
    ok("同時の取得は同じ結果を返す", a.planned[0] && a.planned[0].number === 8 && b.planned[0].number === 8);

    let clock304 = NOW;
    let calls304 = 0;
    let conditional304 = 0;
    const dir304 = tempDir("roadmap-58-304-");
    const store304 = createRoadmapStore({
      cacheFile: path.join(dir304, "cache.json"),
      token: "",
      now: () => clock304,
      fetchImpl: async (url, opts) => {
        calls304 += 1;
        const inm = opts && opts.headers && opts.headers["If-None-Match"];
        if (inm) {
          conditional304 += 1;
          return jsonResponse(null, 304, inm);
        }
        return jsonResponse(issuesFrom(url, [gh(21)], []), 200, "W/\"etag21\"");
      },
    });
    const first304 = await store304.getPublicRoadmap();
    clock304 = NOW + TTL_MS + 5;
    const second304 = await store304.getPublicRoadmap();
    clock304 += 1000;
    await store304.getPublicRoadmap();
    ok("ETag の 304 では前回の予定を維持し、期限内は再取得しない",
      first304.planned[0] && first304.planned[0].number === 21
        && second304.stale === false && second304.planned[0].number === 21
        && conditional304 === 2 && calls304 === 4,
      `calls=${calls304} conditional=${conditional304}`);

    const page = fs.readFileSync(path.join(projectDir, "webui", "pages", "future.html"), "utf8");
    const generated = fs.readFileSync(path.join(projectDir, "webui", "future.html"), "utf8");
    ok("元ページは外部スクリプトだけで、手書きの予定を残していない",
      page.includes("/js/future-roadmap.js") && page.includes('id="roadmap-planned"') && !page.includes("まいちゃんwikiの追加"));
    ok("生成ページも同じ",
      generated.includes("/js/future-roadmap.js") && !generated.includes("まいちゃんwikiの追加"));
    const yml = fs.readFileSync(path.join(projectDir, ".github", "ISSUE_TEMPLATE", "feature_request.yml"), "utf8");
    const labelsLine = (yml.match(/^labels:.*$/m) || [""])[0];
    ok("機能要望テンプレートは enhancement だけを付け、roadmap は付けない",
      /^\s*labels:\s*\[\s*"enhancement"\s*\]\s*$/.test(labelsLine) && !labelsLine.includes("roadmap"),
      labelsLine);

    const first = await request("GET", "/api/roadmap");
    ok("キャッシュが無い API は 200 で案内を返す",
      first.status === 200 && first.json && first.json.unavailable === true && String(first.headers["cache-control"] || "").includes("no-store"),
      `status=${first.status}`);
    const cachePath = path.join(runtimePagesDir, "roadmap-cache.json");
    fs.writeFileSync(cachePath, JSON.stringify({
      fetchedAt: Date.now(),
      etagOpen: null,
      etagClosed: null,
      items: [{
        number: 4242,
        title: "表示テスト",
        excerpt: "短い説明",
        state: "open",
        labels: ["roadmap", "enhancement"],
        updatedAt: "2026-12-30T00:00:00.000Z",
        closedAt: null,
        createdAt: "2026-12-30T00:00:00.000Z",
      }],
    }));
    const second = await request("GET", "/api/roadmap");
    ok("API はキャッシュした予定を返す",
      second.status === 200 && second.json && second.json.unavailable === false && second.json.planned && second.json.planned[0]
        && second.json.planned[0].title === "表示テスト"
        && second.json.planned[0].url === "https://github.com/gonzaresu-jp/koinoyamai.love/issues/4242"
        && String(second.headers["cache-control"] || "").includes("max-age=300"),
      second.raw && second.raw.slice(0, 240));
    ok("API 応答にトークンが無い", !/Bearer|ghp_|github_pat_/.test(second.raw || ""));
    const oa = await request("GET", "/api/openapi.json");
    ok("OpenAPI に /api/roadmap がある", !!(oa.json && oa.json.paths && oa.json.paths["/api/roadmap"]));
  },
};
