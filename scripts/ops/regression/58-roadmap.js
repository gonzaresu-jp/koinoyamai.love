"use strict";

// 回帰テスト [58] 開発予定（GitHub issue の roadmap ラベル → GET /api/roadmap）
// ネットワークへは出さない。分類・件数・除外・キャッシュ・トークン非露出・ページの静的殻を見る。

const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  LIMITS,
  TTL_MS,
  COMMENT_BODY_MAX,
  COMMENT_TREE_MAX_DEPTH,
  excerptFromBody,
  sanitizeCommentBody,
  normalizeIssueComments,
  buildCommentTree,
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
      commentsPartial: false,
      items: [{
        number: 4242,
        title: "表示テスト",
        excerpt: "短い説明",
        state: "open",
        labels: ["roadmap", "enhancement"],
        updatedAt: "2026-12-30T00:00:00.000Z",
        closedAt: null,
        createdAt: "2026-12-30T00:00:00.000Z",
        githubCommentCount: 2,
        commentsFetched: true,
        commentsTruncated: false,
        hiddenCommentCount: 1,
        comments: [
          {
            id: 11,
            author: "gonzaresu-jp",
            body: "親コメント",
            createdAt: "2026-12-30T01:00:00.000Z",
            updatedAt: "2026-12-30T01:00:00.000Z",
            parentId: null,
            replyRelation: null,
          },
          {
            id: 12,
            author: "collab",
            body: "子コメント",
            createdAt: "2026-12-30T02:00:00.000Z",
            updatedAt: "2026-12-30T02:00:00.000Z",
            parentId: 11,
            replyRelation: "quote",
          },
        ],
      }],
    }));
    const second = await request("GET", "/api/roadmap");
    ok("API はキャッシュした予定とコメントを返す",
      second.status === 200 && second.json && second.json.unavailable === false && second.json.planned && second.json.planned[0]
        && second.json.planned[0].title === "表示テスト"
        && second.json.planned[0].url === "https://github.com/gonzaresu-jp/koinoyamai.love/issues/4242"
        && second.json.planned[0].comments.length === 2
        && second.json.planned[0].comments[1].parentId === 11
        && second.json.planned[0].comments[1].url === "https://github.com/gonzaresu-jp/koinoyamai.love/issues/4242#issuecomment-12"
        && second.json.planned[0].hiddenCommentCount === 1
        && String(second.headers["cache-control"] || "").includes("max-age=300"),
      second.raw && second.raw.slice(0, 320));
    ok("API 応答にトークンが無い", !/Bearer|ghp_|github_pat_/.test(second.raw || ""));
    const oa = await request("GET", "/api/openapi.json");
    ok("OpenAPI に /api/roadmap と RoadmapComment がある",
      !!(oa.json && oa.json.paths && oa.json.paths["/api/roadmap"]
        && oa.json.components && oa.json.components.schemas && oa.json.components.schemas.RoadmapComment));

    // ---- コメント サニタイズ境界 ----
    const cSan = sanitizeCommentBody("<b>重要</b> <script>alert(1)</script> [詳細](https://evil.example) 1 < 2");
    ok("コメント本文からタグとリンク先を除き、比較記号は残す",
      cSan === "重要 alert(1) 詳細 1 < 2" && !cSan.includes("<script") && !cSan.includes("<b>"), cSan);
    const cTagBypass = [
      "<<script>alert(1)</script>",
      "<scr<script>ipt>x</script>",
      "<`script`>x</`script`>",
      "[<](https://x)script>x",
      "<img src=x onerror=alert(1)>",
      "<a href=\"x\">ok</a><!-- hidden -->",
      "前<!-<!-- 隠し --!>--!>後",
      "見える<!-- 内部" + "x".repeat(20000) + "-->後ろ",
      "<script 未終了のまま",
    ].map((s) => sanitizeCommentBody(s));
    ok("コメント本文のタグ・コメント記号バイパス入力で記号や未終了タグを残さない",
      cTagBypass.every((out) => !hasMarker(out) && !/<[a-z/!?]/i.test(out))
        && cTagBypass[7] === "見える"
        && cTagBypass[8] === "",
      JSON.stringify(cTagBypass));
    const cLong = sanitizeCommentBody("い".repeat(COMMENT_BODY_MAX + 100));
    ok("コメント本文は上限文字数で打ち切る",
      cLong.length === COMMENT_BODY_MAX && cLong.endsWith("…"), String(cLong.length));
    const cLeaked = [];
    for (let n = 0; n < pieces.length ** 6; n++) {
      let src = "";
      for (let k = n, i = 0; i < 6; i++, k = Math.floor(k / pieces.length)) src += pieces[k % pieces.length];
      const out = sanitizeCommentBody("<!" + src + "--");
      if (hasMarker(out) || /<[a-z/!?]/i.test(out)) cLeaked.push(src);
    }
    ok("コメント本文でも記号 6 文字の組み合わせすべてで危険な記号を残さない",
      cLeaked.length === 0, JSON.stringify(cLeaked.slice(0, 3)));
    const cHeavy = {
      ...heavy,
      openTags: fill("<a "),
      nestedTags: fill("<<script>"),
      fences: fill("```js\n"),
    };
    let cHeavyMs = 0;
    const cHeavyLeaks = [];
    for (const [name, src] of Object.entries(cHeavy)) {
      let best = Infinity;
      for (let i = 0; i < 3; i++) {
        const from = process.hrtime.bigint();
        const out = sanitizeCommentBody(src);
        if (hasMarker(out) || /<[a-z/!?]/i.test(out)) cHeavyLeaks.push(name);
        best = Math.min(best, Number(process.hrtime.bigint() - from) / 1e6);
      }
      cHeavyMs += best;
    }
    ok("64KB の重いコメント 13 種を合計 400ms 以内に処理し、記号も残さない",
      cHeavyMs < 400 && cHeavyLeaks.length === 0, `${cHeavyMs.toFixed(1)}ms ${cHeavyLeaks.join(",")}`);

    // ---- 外部コメント除外 & ツリー組み立て ----
    const ghComment = (id, extra) => Object.assign({
      id,
      body: "コメント本文" + id,
      user: { login: "gonzaresu-jp", type: "User" },
      author_association: "OWNER",
      created_at: new Date(NOW - (1000 - id) * 1000).toISOString(),
      updated_at: new Date(NOW - (1000 - id) * 1000).toISOString(),
      html_url: "https://evil.example/issues/1#issuecomment-" + id,
    }, extra || {});

    const norm = normalizeIssueComments([
      ghComment(101, { body: "キャッシュ設計を固めます。\r\nETag を使って 304 を活かします。" }),
      ghComment(102, {
        user: { login: "stranger", type: "User" },
        author_association: "NONE",
        body: "外部ユーザーの無審査コメント <script>alert(1)</script>",
      }),
      ghComment(103, {
        user: { login: "github-actions[bot]", type: "Bot" },
        author_association: "CONTRIBUTOR",
        body: "bot コメント",
      }),
      ghComment(108, {
        user: { login: "ext-contributor", type: "User" },
        author_association: "CONTRIBUTOR",
        body: "CONTRIBUTOR の人間コメント（公開しない）",
      }),
      ghComment(104, {
        user: { login: "collab-dev", type: "User" },
        author_association: "COLLABORATOR",
        body: "> ETag を使って 304 を活かします。\n\nいいですね！バックオフも合わせましょう。",
      }),
      ghComment(105, {
        user: { login: "gonzaresu-jp", type: "User" },
        author_association: "OWNER",
        body: "@collab-devさん 了解です、5 分バックオフで進めます。",
      }),
      ghComment(106, {
        user: { login: "gonzaresu-jp", type: "User" },
        author_association: "OWNER",
        body: "https://github.com/gonzaresu-jp/koinoyamai.love/issues/1#issuecomment-101 への補足です。",
      }),
      ghComment(107, {
        user: { login: "gonzaresu-jp", type: "User" },
        author_association: "OWNER",
        body: "別件ですが、モバイル幅も整えます。",
      }),
    ], 8);
    ok("管理メンバー以外（NONE / CONTRIBUTOR）・Bot のコメント本文は除外し件数のみ数える",
      norm.comments.length === 5 && norm.hiddenCommentCount === 3
        && !JSON.stringify(norm.comments).includes("無審査コメント")
        && !JSON.stringify(norm.comments).includes("bot コメント")
        && !JSON.stringify(norm.comments).includes("CONTRIBUTOR の人間コメント"),
      `len=${norm.comments.length} hidden=${norm.hiddenCommentCount}`);
    const byId = new Map(norm.comments.map((c) => [c.id, c]));
    ok("引用ブロックから親コメントを特定し、重複する先頭引用を外す",
      byId.get(104).parentId === 101 && byId.get(104).replyRelation === "quote"
        && byId.get(104).body === "いいですね！バックオフも合わせましょう。",
      JSON.stringify(byId.get(104)));
    ok("先頭 @メンション（日本語敬称付き）から直前の相手コメントへぶら下げる",
      byId.get(105).parentId === 104 && byId.get(105).replyRelation === "mention",
      JSON.stringify(byId.get(105)));
    ok("#issuecomment-ID リンクから明示的な親コメントへぶら下げる",
      byId.get(106).parentId === 101 && byId.get(106).replyRelation === "link",
      JSON.stringify(byId.get(106)));
    ok("返信手がかりの無いコメントは無理に階層化せずルートに残す",
      byId.get(107).parentId === null && byId.get(107).replyRelation === null,
      JSON.stringify(byId.get(107)));

    const tree = buildCommentTree(norm.comments);
    ok("フラットなコメント列から親子ツリーを組み立てる",
      tree.length === 2
        && tree[0].id === 101
        && tree[0].children.map((c) => c.id).join(",") === "104,106"
        && tree[0].children[0].children.map((c) => c.id).join(",") === "105"
        && tree[1].id === 107,
      JSON.stringify(tree.map((r) => ({ id: r.id, ch: r.children.map((c) => c.id) }))));

    const deepChain = [
      { id: 1, author: "a", body: "d0", parentId: null },
      { id: 2, author: "b", body: "d1", parentId: 1 },
      { id: 3, author: "a", body: "d2", parentId: 2 },
      { id: 4, author: "b", body: "d3", parentId: 3 },
      { id: 5, author: "a", body: "d4", parentId: 4 },
      { id: 6, author: "b", body: "d5", parentId: 5 },
    ];
    const deepTree = buildCommentTree(deepChain);
    const maxDepthSeen = (nodes) => nodes.reduce((m, n) => Math.max(m, n.depth, maxDepthSeen(n.children)), 0);
    const countNodes = (nodes) => nodes.reduce((sum, n) => sum + 1 + countNodes(n.children), 0);
    ok("深い返信チェーンは最大階層で頭打ちにしつつ全件を保持する",
      maxDepthSeen(deepTree) === COMMENT_TREE_MAX_DEPTH - 1 && countNodes(deepTree) === 6,
      `maxDepth=${maxDepthSeen(deepTree)} count=${countNodes(deepTree)}`);

    // ---- コメント件数上限（issue あたり / 全体）・キャッシュ・フォールバック・バックオフ・応答サイズ上限 ----
    const manyComments = [];
    for (let i = 1; i <= 25; i++) manyComments.push(ghComment(500 + i, { body: "進捗メモ " + i }));
    const issueCapNorm = normalizeIssueComments(manyComments, 25);
    ok("1 issue あたりのコメントは上限 20 件で打ち切り truncated を立てる",
      issueCapNorm.comments.length === LIMITS.commentsPerIssue && issueCapNorm.commentsTruncated === true,
      `len=${issueCapNorm.comments.length} trunc=${issueCapNorm.commentsTruncated}`);

    const totalCapDir = tempDir("roadmap-58-ctotal-");
    const eightIssues = [];
    for (let n = 1; n <= 8; n++) eightIssues.push(gh(n, { comments: 20 }));
    let totalCommentFetches = 0;
    const totalCapStore = createRoadmapStore({
      cacheFile: path.join(totalCapDir, "cache.json"),
      token: "",
      now: () => NOW,
      fetchImpl: async (url) => {
        if (url.includes("/comments")) {
          totalCommentFetches += 1;
          const num = Number(/\/issues\/(\d+)\/comments/.exec(url)[1]);
          const list = [];
          for (let i = 1; i <= 20; i++) list.push(ghComment(num * 100 + i, { body: `i${num}-c${i}` }));
          return jsonResponse(list, 200, `W/"c-${num}"`);
        }
        return jsonResponse(issuesFrom(url, eightIssues, []), 200, "W/\"tot\"");
      },
    });
    const totalCapView = await totalCapStore.getPublicRoadmap();
    const totalReturned = totalCapView.planned.reduce((s, it) => s + it.comments.length, 0);
    ok("全体のコメント件数は上限 120 件で打ち切り、超過した issue は truncated になる",
      totalCommentFetches === 8
        && totalReturned === LIMITS.commentsTotal
        && totalCapView.planned[5].comments.length === 20
        && totalCapView.planned[6].comments.length === 0
        && totalCapView.planned[6].commentsTruncated === true,
      `fetches=${totalCommentFetches} returned=${totalReturned}`);
    ok("コメント URL は自リポジトリの issuecomment 形式のみ",
      totalCapView.planned[0].comments[0].url === "https://github.com/gonzaresu-jp/koinoyamai.love/issues/1#issuecomment-101",
      totalCapView.planned[0].comments[0].url);

    // コメント API 失敗時は issue 一覧を壊さず前回コメント（無ければ空）へフォールバック & バックオフ
    const fbDir = tempDir("roadmap-58-cfb-");
    let fbClock = NOW;
    let fbMode = "ok";
    let fbCommentCalls = 0;
    const fbStore = createRoadmapStore({
      cacheFile: path.join(fbDir, "cache.json"),
      token: "",
      ttlMs: 1000,
      now: () => fbClock,
      fetchImpl: async (url) => {
        if (url.includes("/comments")) {
          fbCommentCalls += 1;
          if (fbMode === "ok") {
            return jsonResponse([ghComment(901, { body: "初回コメント" })], 200, "W/\"c1\"");
          }
          if (fbMode === "ratelimit") {
            return jsonResponse({ message: "rate limit" }, 403, "", { "retry-after": "120" });
          }
          if (fbMode === "oversize") {
            return jsonResponse([ghComment(902, { body: "x".repeat(2000) })], 200, "", { "content-length": "9999999" });
          }
          return jsonResponse({ message: "err" }, 503, "");
        }
        const updated = new Date(fbClock).toISOString();
        return jsonResponse(issuesFrom(url, [
          gh(1, { comments: 1, updated_at: updated }),
          gh(2, { comments: 1, updated_at: updated }),
        ], []), 200, `W/"i-${fbClock}"`);
      },
    });
    const fbFirst = await fbStore.getPublicRoadmap();
    ok("初回取得でコメントが入り commentsPartial は false",
      fbFirst.unavailable === false && fbFirst.commentsPartial === false
        && fbFirst.planned[0].comments.length === 1 && fbFirst.planned[0].comments[0].body === "初回コメント",
      `calls=${fbCommentCalls}`);

    fbMode = "oversize";
    fbClock += 2000;
    const fbOversize = await fbStore.getPublicRoadmap();
    ok("コメント応答がサイズ上限を超えたときは前回コメントを残し issue 一覧は壊さない",
      fbOversize.unavailable === false && fbOversize.commentsPartial === true
        && fbOversize.planned.length === 2
        && fbOversize.planned[0].comments.length === 1 && fbOversize.planned[0].comments[0].body === "初回コメント",
      `partial=${fbOversize.commentsPartial}`);

    // 全コメント取得失敗後の 5 分バックオフ中はコメント API を呼ばない
    const callsAfterOversize = fbCommentCalls;
    fbClock += 2000;
    await fbStore.getPublicRoadmap();
    ok("コメント取得全滅後のバックオフ中はコメント API を再呼び出ししない",
      fbCommentCalls === callsAfterOversize, `before=${callsAfterOversize} after=${fbCommentCalls}`);

    // バックオフ経過後に 403 Retry-After を受けたら残りの issue のコメント取得も打ち切る
    fbMode = "ratelimit";
    fbClock += 5 * MIN;
    const callsBeforeRL = fbCommentCalls;
    const fbRL = await fbStore.getPublicRoadmap();
    ok("コメント取得の 403 レート制限時は残りの issue を即打ち切り、issue 一覧は維持する",
      fbCommentCalls === callsBeforeRL + 1 && fbRL.unavailable === false && fbRL.commentsPartial === true,
      `delta=${fbCommentCalls - callsBeforeRL}`);

    // 403 の Retry-After(120秒) の直前は呼ばず、120秒後に回復する
    fbMode = "ok";
    fbClock += 119 * 1000;
    const callsHeldRL = fbCommentCalls;
    await fbStore.getPublicRoadmap();
    fbClock += 1000;
    const fbRecovered = await fbStore.getPublicRoadmap();
    ok("コメント 403 の Retry-After 経過後にコメント取得が回復する",
      fbCommentCalls === callsHeldRL + 2 && fbRecovered.commentsPartial === false,
      `held=${callsHeldRL} after=${fbCommentCalls}`);

    // キャッシュ無しの初回でコメント API が落ちても issue 一覧はコメント無しで表示できる
    const coldFailDir = tempDir("roadmap-58-coldfail-");
    const coldFailStore = createRoadmapStore({
      cacheFile: path.join(coldFailDir, "cache.json"),
      token: "",
      now: () => NOW,
      fetchImpl: async (url) => {
        if (url.includes("/comments")) throw new Error("connect ECONNREFUSED");
        return jsonResponse(issuesFrom(url, [gh(55, { comments: 2 })], []), 200, "W/\"cf\"");
      },
    });
    const coldFailView = await coldFailStore.getPublicRoadmap();
    ok("初回からコメント API が失敗しても issue 一覧はコメント無しで正常に返す",
      coldFailView.unavailable === false && coldFailView.commentsPartial === true
        && coldFailView.planned.length === 1 && coldFailView.planned[0].number === 55
        && coldFailView.planned[0].comments.length === 0,
      JSON.stringify(coldFailView.planned[0]));

    // ストリーミング res.body のサイズ上限・304 ETag・401 トークンフォールバック・自己メンション無視・引用のみ保持
    const streamDir = tempDir("roadmap-58-stream-");
    const streamStore = createRoadmapStore({
      cacheFile: path.join(streamDir, "cache.json"),
      token: "",
      maxCommentsResponseBytes: 64,
      now: () => NOW,
      fetchImpl: async (url) => {
        if (url.includes("/comments")) {
          const payload = Buffer.from(JSON.stringify([ghComment(910, { body: "あ".repeat(100) })]));
          let pos = 0;
          return {
            status: 200,
            headers: { get: (k) => (String(k).toLowerCase() === "content-type" ? "application/json" : "") },
            body: {
              getReader() {
                return {
                  async read() {
                    if (pos >= payload.length) return { done: true, value: undefined };
                    const chunk = payload.subarray(pos, pos + 32);
                    pos += 32;
                    return { done: false, value: chunk };
                  },
                  async cancel() {},
                  releaseLock() {},
                };
              },
            },
          };
        }
        return jsonResponse(issuesFrom(url, [gh(66, { comments: 1 })], []), 200, "W/\"st\"");
      },
    });
    const streamView = await streamStore.getPublicRoadmap();
    ok("Content-Length 無しの巨大ストリーム応答もサイズ上限で遮断しフォールバックする",
      streamView.unavailable === false && streamView.commentsPartial === true
        && streamView.planned[0].comments.length === 0);

    const etagDir = tempDir("roadmap-58-c304-");
    let etagClock = NOW;
    let c304Hit = 0;
    let cAuthSeen = 0;
    let cAnonSeen = 0;
    const etagStore = createRoadmapStore({
      cacheFile: path.join(etagDir, "cache.json"),
      token: secret,
      ttlMs: 1000,
      now: () => etagClock,
      fetchImpl: async (url, fetchOpts) => {
        const auth = fetchOpts && fetchOpts.headers && fetchOpts.headers.Authorization;
        if (url.includes("/comments")) {
          if (auth) {
            cAuthSeen += 1;
            return jsonResponse({ message: "bad" }, 401, "");
          }
          cAnonSeen += 1;
          const inm = fetchOpts && fetchOpts.headers && fetchOpts.headers["If-None-Match"];
          if (inm === "W/\"cm1\"") {
            c304Hit += 1;
            return jsonResponse(null, 304, inm);
          }
          return jsonResponse([ghComment(920, { body: "304で維持されるコメント" })], 200, "W/\"cm1\"");
        }
        return jsonResponse(issuesFrom(url, [gh(77, { comments: 1, updated_at: new Date(etagClock).toISOString() })], []), 200, `W/"i-${etagClock}"`);
      },
    });
    const etagFirst = await etagStore.getPublicRoadmap();
    etagClock += 2000;
    const etagSecond = await etagStore.getPublicRoadmap();
    ok("コメントの 401 はトークン無しへフォールバックし、ETag 304 で前回コメントを維持する",
      cAuthSeen === 2 && cAnonSeen === 2 && c304Hit === 1
        && etagFirst.planned[0].comments[0].body === "304で維持されるコメント"
        && etagSecond.planned[0].comments[0].body === "304で維持されるコメント"
        && !JSON.stringify(etagSecond).includes(secret),
      `auth=${cAuthSeen} anon=${cAnonSeen} c304=${c304Hit}`);

    const edgeNorm = normalizeIssueComments([
      ghComment(201, { user: { login: "alice", type: "User" }, body: "最初のコメントです、十分な長さがあります" }),
      ghComment(202, { user: { login: "alice", type: "User" }, body: "@alice 自分宛メンションは入れ子にしない" }),
      ghComment(203, { user: { login: "bob", type: "User" }, body: "> 最初のコメントです、十分な長さがあります" }),
    ], 3);
    const edgeById = new Map(edgeNorm.comments.map((c) => [c.id, c]));
    ok("自己メンションは親にせず、引用のみのコメントは本文を空にせず残す",
      edgeById.get(202).parentId === null
        && edgeById.get(203).parentId === 201
        && edgeById.get(203).body === "最初のコメントです、十分な長さがあります",
      JSON.stringify(edgeNorm.comments));

    // ---- B1: 外部コメント引用の本文漏えい防止（先頭・文中・長文引用・引用のみ） ----
    const longExternal = "外部の秘密テキスト" + "あ".repeat(600) + "末尾マーカー";
    const extQuoteNorm = normalizeIssueComments([
      ghComment(301, {
        user: { login: "stranger", type: "User" },
        author_association: "NONE",
        body: "外部の秘密テキストです",
      }),
      ghComment(302, {
        user: { login: "gonzaresu-jp", type: "User" },
        author_association: "OWNER",
        body: "> 外部の秘密テキストです\n\n対応しました。",
      }),
      ghComment(303, {
        user: { login: "gonzaresu-jp", type: "User" },
        author_association: "OWNER",
        body: "なるほど\n\n> 文中の外部テキストそのまま\n\n了解です。",
      }),
      ghComment(304, {
        user: { login: "gonzaresu-jp", type: "User" },
        author_association: "OWNER",
        body: `> ${longExternal}\n\n長い外部引用のあとの返信です。`,
      }),
      ghComment(305, {
        user: { login: "gonzaresu-jp", type: "User" },
        author_association: "OWNER",
        body: "> 外部コメントを引用しただけの返信",
      }),
    ], 5);
    const extQById = new Map(extQuoteNorm.comments.map((c) => [c.id, c]));
    ok("B1: 外部コメントの先頭引用・文中引用は本文から除去し、外部文章を公開しない",
      extQById.has(302) && extQById.get(302).body === "対応しました。"
        && extQById.has(303) && extQById.get(303).body === "なるほど 了解です。"
        && !JSON.stringify(extQuoteNorm.comments).includes("外部の秘密テキスト")
        && !JSON.stringify(extQuoteNorm.comments).includes("文中の外部テキスト"),
      JSON.stringify(extQuoteNorm.comments));
    ok("B1: 長い外部引用のあとでも管理メンバーの返信本文が消えない",
      extQById.has(304) && extQById.get(304).body === "長い外部引用のあとの返信です。",
      JSON.stringify(extQById.get(304)));
    ok("B1: 未一致の引用のみで構成されたコメントは本文を出さず hiddenCommentCount に数える",
      !extQById.has(305) && extQuoteNorm.hiddenCommentCount === 2,
      `has305=${extQById.has(305)} hidden=${extQuoteNorm.hiddenCommentCount}`);

    // ---- B2: 200 / 201 / 500 字・複数段落の長い引用が親に紐付き返信本文が残る ----
    const makeText = (len, tag) => (tag + "あ".repeat(len)).slice(0, len);
    const p200 = makeText(200, "P200-");
    const p201 = makeText(201, "P201-");
    const p500 = makeText(500, "P500-");
    const multiParas = Array.from({ length: 12 }, (_, idx) => `第${idx + 1}段落の仕様メモです確認用文字列`).join("\n\n");
    const multiParasQuoted = multiParas.split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n");
    const longQuoteNorm = normalizeIssueComments([
      ghComment(401, { body: p200 }),
      ghComment(402, { body: `> ${p200}\n\n200字への返信` }),
      ghComment(403, { body: p201 }),
      ghComment(404, { body: `> ${p201}\n\n201字への返信` }),
      ghComment(405, { body: p500 }),
      ghComment(406, { body: `> ${p500}\n\n500字への返信` }),
      ghComment(407, { body: multiParas }),
      ghComment(408, { body: `${multiParasQuoted}\n\n複数段落への返信` }),
    ], 8);
    const lqById = new Map(longQuoteNorm.comments.map((c) => [c.id, c]));
    ok("B2: 200 / 201 / 500 字の引用がいずれも親に紐付き、返信本文が残る",
      lqById.get(402).parentId === 401 && lqById.get(402).body === "200字への返信"
        && lqById.get(404).parentId === 403 && lqById.get(404).body === "201字への返信"
        && lqById.get(406).parentId === 405 && lqById.get(406).body === "500字への返信",
      JSON.stringify([lqById.get(402), lqById.get(404), lqById.get(406)]));
    ok("B2: 12 段落（200 字超）の複数段落引用も親に紐付き、返信本文が残る",
      lqById.get(408).parentId === 407 && lqById.get(408).body === "複数段落への返信",
      JSON.stringify(lqById.get(408)));

    // ---- NB6: 短い定型文の引用・複数候補に一致する引用は紐付けない ----
    const nb6Norm = normalizeIssueComments([
      ghComment(601, { body: "仕様を確認しました。よろしくお願いします。次回も共通の十分な長さのフレーズを含みます。" }),
      ghComment(602, { body: "別件ですが、次回も共通の十分な長さのフレーズを含みます。進めておきます。" }),
      ghComment(603, { body: "> よろしくお願いします\n\n短い定型文引用の返信" }),
      ghComment(604, { body: "> 次回も共通の十分な長さのフレーズを含みます。\n\n複数候補がある引用の返信" }),
    ], 4);
    const nb6ById = new Map(nb6Norm.comments.map((c) => [c.id, c]));
    ok("NB6: 短い定型文の部分一致や複数候補に一致する引用は親に紐付けず引用も除去する",
      nb6ById.get(603).parentId === null && nb6ById.get(603).body === "短い定型文引用の返信"
        && nb6ById.get(604).parentId === null && nb6ById.get(604).body === "複数候補がある引用の返信",
      JSON.stringify([nb6ById.get(603), nb6ById.get(604)]));

    // ---- NB10: 不正 JSON 時のログに外部応答断片を出さない ----
    const badJsonDir = tempDir("roadmap-58-badjson-");
    const badJsonSecret = "EXTERNAL_BAD_JSON_FRAGMENT_98765";
    const badJsonStore = createRoadmapStore({
      cacheFile: path.join(badJsonDir, "cache.json"),
      token: "",
      now: () => NOW,
      fetchImpl: async (url) => {
        if (url.includes("/comments")) {
          return {
            status: 200,
            headers: { get: (k) => (String(k).toLowerCase() === "content-type" ? "application/json" : "") },
            async text() { return badJsonSecret + "{not-json"; },
          };
        }
        return jsonResponse(issuesFrom(url, [gh(88, { comments: 1 })], []), 200, "W/\"bj\"");
      },
    });
    const badJsonLogs = [];
    const origWarn2 = console.warn;
    console.warn = (...parts) => { badJsonLogs.push(parts.join(" ")); };
    try {
      await badJsonStore.getPublicRoadmap();
    } finally {
      console.warn = origWarn2;
    }
    ok("NB10: 不正 JSON の失敗ログは固定文言で、外部応答の断片を含まない",
      badJsonLogs.length === 1
        && badJsonLogs[0].includes("github invalid json")
        && !badJsonLogs[0].includes(badJsonSecret),
      JSON.stringify(badJsonLogs));

    // ---- NB1: コメント取得の上限付き並行化と全体期限（無応答時に一覧をブロックしない） ----
    const concDir = tempDir("roadmap-58-nb1-conc-");
    let concInFlight = 0;
    let concMax = 0;
    const concIssues = [1, 2, 3, 4, 5].map((n) => gh(n, { comments: 1 }));
    const concStore = createRoadmapStore({
      cacheFile: path.join(concDir, "cache.json"),
      token: "",
      commentsFetchConcurrency: 4,
      now: () => NOW,
      fetchImpl: async (url) => {
        if (url.includes("/comments")) {
          concInFlight += 1;
          concMax = Math.max(concMax, concInFlight);
          await new Promise((r) => setTimeout(r, 40));
          concInFlight -= 1;
          const num = Number(/\/issues\/(\d+)\/comments/.exec(url)[1]);
          return jsonResponse([ghComment(700 + num, { body: `並行コメント ${num}` })], 200, `W/"p-${num}"`);
        }
        return jsonResponse(issuesFrom(url, concIssues, []), 200, "W/\"conc\"");
      },
    });
    const concView = await concStore.getPublicRoadmap();
    ok("NB1: 複数 issue のコメントを上限付き並行で取得する",
      concView.unavailable === false && concView.commentsPartial === false
        && concView.planned.length === 5
        && concView.planned.every((it) => it.comments.length === 1)
        && concMax >= 2 && concMax <= 4,
      `maxConcurrent=${concMax}`);

    const hangDir = tempDir("roadmap-58-nb1-hang-");
    let hangClock = NOW;
    let hangAborted = 0;
    let hangCalls = 0;
    const hangIssues = [1, 2, 3, 4, 5].map((n) => gh(n, { comments: 1 }));
    const hangStore = createRoadmapStore({
      cacheFile: path.join(hangDir, "cache.json"),
      token: "",
      ttlMs: 1000,
      commentsFetchDeadlineMs: 120,
      commentsFetchTimeoutMs: 5000,
      commentsFetchConcurrency: 4,
      now: () => hangClock,
      fetchImpl: async (url, fetchOpts) => {
        if (url.includes("/comments")) {
          hangCalls += 1;
          return new Promise((_, reject) => {
            const sig = fetchOpts && fetchOpts.signal;
            if (sig) {
              sig.addEventListener("abort", () => {
                hangAborted += 1;
                reject(new Error("aborted"));
              }, { once: true });
            }
          });
        }
        return jsonResponse(issuesFrom(url, hangIssues, []), 200, `W/"hang-${hangClock}"`);
      },
    });
    const hangStart = Date.now();
    const hangView = await hangStore.getPublicRoadmap();
    const hangElapsed = Date.now() - hangStart;
    const callsAfterHang = hangCalls;
    hangClock += 2000;
    await hangStore.getPublicRoadmap();
    ok("NB1: コメント API が無応答でも全体期限で打ち切って issue 一覧を返し、直後はバックオフする",
      hangView.unavailable === false && hangView.commentsPartial === true
        && hangView.planned.length === 5
        && hangView.planned.every((it) => it.comments.length === 0)
        && hangElapsed < 1000
        && hangAborted >= 1
        && hangCalls === callsAfterHang,
      `elapsed=${hangElapsed}ms aborted=${hangAborted} calls=${callsAfterHang}->${hangCalls}`);

    // 先頭 1 件が成功し残りが signal を無視して無応答でも、全体期限で打ち切り成功分を返す
    const partialHangDir = tempDir("roadmap-58-nb1-partial-");
    const partialHangIssues = [1, 2, 3, 4].map((n) => gh(n, { comments: 1 }));
    const partialHangStore = createRoadmapStore({
      cacheFile: path.join(partialHangDir, "cache.json"),
      token: "",
      commentsFetchDeadlineMs: 120,
      commentsFetchTimeoutMs: 5000,
      commentsFetchConcurrency: 4,
      now: () => NOW,
      fetchImpl: async (url) => {
        if (url.includes("/comments")) {
          const num = Number(/\/issues\/(\d+)\/comments/.exec(url)[1]);
          if (num === 1) return jsonResponse([ghComment(751, { body: "先頭だけ取得成功" })], 200, "W/\"p1\"");
          return new Promise(() => {});
        }
        return jsonResponse(issuesFrom(url, partialHangIssues, []), 200, "W/\"ph\"");
      },
    });
    const phStart = Date.now();
    const phView = await partialHangStore.getPublicRoadmap();
    const phElapsed = Date.now() - phStart;
    ok("NB1: 一部のコメント API が無応答（signal 無視）でも全体期限で打ち切り、取得済み分と issue 一覧を返す",
      phView.unavailable === false && phView.commentsPartial === true
        && phView.planned.length === 4
        && phView.planned[0].comments.length === 1 && phView.planned[0].comments[0].body === "先頭だけ取得成功"
        && phView.planned[1].comments.length === 0
        && phElapsed < 1000,
      `elapsed=${phElapsed}ms`);

    // フロントエンドの CSP・XSS 静的検査
    const frontJs = fs.readFileSync(path.join(projectDir, "webui", "js", "future-roadmap.js"), "utf8");
    ok("future-roadmap.js は innerHTML やインライン style を使わず SAFE_COMMENT_URL で検証する",
      !/(innerHTML|outerHTML|insertAdjacentHTML|\.style\s*[.=]|document\.write)/.test(frontJs)
        && frontJs.includes("SAFE_COMMENT_URL")
        && frontJs.includes("details")
        && frontJs.includes("summary"));
  },
};
