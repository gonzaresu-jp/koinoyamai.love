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

function jsonResponse(body, status, etag) {
  return {
    status: status || 200,
    headers: {
      get(name) {
        const key = String(name || "").toLowerCase();
        if (key === "etag") return etag || "";
        if (key === "content-type") return "application/json";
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

module.exports = {
  id: 58,
  async run(ctx) {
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

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "roadmap-58-"));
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
    const capDir = fs.mkdtempSync(path.join(os.tmpdir(), "roadmap-58-cap-"));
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

    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "roadmap-58-empty-"));
    const emptyStore = createRoadmapStore({
      cacheFile: path.join(emptyDir, "cache.json"),
      token: "",
      now: () => NOW,
      fetchImpl: async () => { throw new Error("github status 503"); },
    });
    const missing = await emptyStore.getPublicRoadmap();
    ok("キャッシュが無ければ空の案内", missing.unavailable === true && missing.planned.length === 0 && missing.done.length === 0);
    ok("失敗時はキャッシュファイルを作らない", !fs.existsSync(path.join(emptyDir, "cache.json")));

    const noneDir = fs.mkdtempSync(path.join(os.tmpdir(), "roadmap-58-404-"));
    let noneCalls = 0;
    const noneStore = createRoadmapStore({
      cacheFile: path.join(noneDir, "cache.json"),
      token: "",
      now: () => NOW,
      fetchImpl: async () => { noneCalls += 1; return jsonResponse({ message: "Not Found" }, 404, ""); },
    });
    const none = await noneStore.getPublicRoadmap();
    await noneStore.getPublicRoadmap();
    ok("ラベルが無い 404 は空の成功で、期限内は再取得しない", none.unavailable === false && none.planned.length === 0 && noneCalls === 2, String(noneCalls));

    let started = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const flightDir = fs.mkdtempSync(path.join(os.tmpdir(), "roadmap-58-flight-"));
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
    const dir304 = fs.mkdtempSync(path.join(os.tmpdir(), "roadmap-58-304-"));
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
    ok("機能要望テンプレートが roadmap を付ける", /labels:\s*\[[^\]]*roadmap/.test(yml));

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
