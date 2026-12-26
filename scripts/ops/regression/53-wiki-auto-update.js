"use strict";
/**
 * 回帰テスト [53]: 非公式 Wiki のデータ構造化（render-pages.mjs）と半自動更新（wiki-update.js）
 *
 * - render-pages.mjs の validateWikiData / renderWikiValues / expandWiki が:
 *   1) webui/pages/wiki-data.json を検証し、登録者数・統計・経歴・出典を展開できること
 *   2) 構造化経歴エントリのテキストを HTML エスケープし、javascript: URL を拒否すること
 *   3) 未定義の出典参照 #src-999 や重複 ID・年月逆順を fail-closed で拒否すること
 * - wiki-update.js のガードレールが:
 *   4) 登録者数データから最新値と新規マイルストーンを正確に抽出し、sinceDate 以前の過去値を掘り起こさないこと
 *   5) 入力素材に存在しないハルシネーション URL を機械的に拒否すること
 *   6) confidence !== "high" を自動反映せず manualReviewNotes へ降格すること
 *   7) 既存出典と同一 URL / 同一 YouTube video_id の重複を除外すること
 *   8) 未来日を拒否し、根拠と日付が違う・引用が素材に無い提案を manualReviewNotes へ降格すること
 *   9) 中止・メモ・未来のイベントを AI の素材に含めないこと
 *  10) applyWikiUpdates が既存エントリを破壊せず append-only で反映し、validateWikiData を通ること
 * - wiki-update-pr.sh が:
 *  11) オープンな chore/wiki-update-* の PR があるとき PR を重複作成しないこと
 */

const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const sqlite3 = require("../../../services/sqlite-compat");
const { bashExe, bashArg, rmRetry } = require("./bash-env");

/**
 * wiki-update-pr.sh を、使い捨てのリポジトリとスタブの gh で実行する。
 * スタブの gh は実物と同じく、--search にブランチ名を渡しても 0 件を返す。
 */
function runWikiUpdatePr(projectDir, prListOutput, opts = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "reg53-pr-"));
  try {
    const p = (...a) => path.join(tmp, ...a);
    const write = (file, content, mode) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, { mode });
    };
    // git フックから呼ばれたときの GIT_DIR 等を引き継ぐと、本物のリポジトリを操作してしまう（[30] 参照）
    const env = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (!/^(?:GIT_|GH_|GITHUB_|DISCORD_)/i.test(k)) env[k] = v;
    }
    write(p("gitconfig"), "");
    env.GIT_CONFIG_GLOBAL = p("gitconfig");
    env.GIT_CONFIG_NOSYSTEM = "1";
    const git = (...a) => {
      const r = spawnSync("git", a, { env, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
      return r.stdout;
    };

    fs.mkdirSync(p("prod"));
    git("init", "-q", "--bare", "-b", "main", p("origin.git"));
    git("init", "-q", "-b", "main", p("stg"));
    write(p("stg", "webui", "pages", "wiki-data.json"), "{}\n");
    write(p("stg", "webui", "wiki.html"), "old\n");
    write(p("stg", "scripts", "build", "render-pages.mjs"), "");
    const extraWrite = opts.extraFile
      ? `fs.writeFileSync(path.join(__dirname, "..", "..", ${JSON.stringify(opts.extraFile)}), "unexpected\\n");`
      : "";
    const stubWikiUpdateBody = opts.aiErrorOnly
      ? `
      const fs = require("fs");
      const jsonIdx = process.argv.indexOf("--json-out");
      if (jsonIdx >= 0) fs.writeFileSync(process.argv[jsonIdx + 1], JSON.stringify({ changed: false, aiError: { message: "api 410 model deprecated", classification: "fatalConfig", status: 410, provider: "gemini", model: "old-model" } }));
      `
      : `
      const fs = require("fs"), path = require("path");
      fs.writeFileSync(path.join(__dirname, "..", "..", "webui", "wiki.html"), "new\\n");
      ${extraWrite}
      fs.writeFileSync(process.argv[process.argv.indexOf("--pr-body-out") + 1], "body\\n");
      `;
    write(p("stg", "scripts", "ops", "wiki-update.js"), stubWikiUpdateBody);
    git("-C", p("stg"), "add", "-A");
    git("-C", p("stg"), "-c", "user.name=reg53", "-c", "user.email=reg53@example.invalid", "commit", "-q", "-m", "init");
    git("-C", p("stg"), "remote", "add", "origin", p("origin.git"));
    git("-C", p("stg"), "push", "-q", "origin", "main");

    write(p("gh.log"), "");
    write(p("prs.json"), prListOutput);
    write(p("bin", "gh"), [
      "#!/bin/bash",
      'echo "$*" >> "$GH_STUB_LOG"',
      'case "$*" in',
      '  *--search*) ;;',
      '  "pr list "*) cat "$GH_STUB_PRS" ;;',
      opts.failCreate
        ? '  "pr create "*) echo "simulated pr create error" >&2; exit 1 ;;'
        : '  "pr create "*) echo "https://example.invalid/pull/1" ;;',
      "  *) exit 1 ;;",
      "esac",
      "",
    ].join("\n"), 0o755);

    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") || "PATH";
    env[pathKey] = p("bin") + path.delimiter + env[pathKey];
    const execOnce = () => spawnSync(bashExe, [bashArg(path.join(projectDir, "scripts", "ops", "wiki-update-pr.sh"))], {
      cwd: tmp,
      env: {
        ...env,
        PROD_DIR: bashArg(p("prod")),
        STG_DIR: bashArg(p("stg")),
        TMPDIR: bashArg(tmp),
        NODE_BIN: bashArg(process.execPath),
        GH_STUB_LOG: bashArg(p("gh.log")),
        GH_STUB_PRS: bashArg(p("prs.json")),
      },
      encoding: "utf8",
      timeout: 60000,
    });
    const r = execOnce();
    const r2 = opts.runTwice ? execOnce() : null;
    const ghLog = fs.readFileSync(p("gh.log"), "utf8");
    const listBranches = (dir) => git("-C", dir, "for-each-ref", "--format=%(refname:short)", "refs/heads").trim().split(/\r?\n/).filter(Boolean);
    return {
      status: r.status,
      status2: r2 ? r2.status : null,
      stdout: r.stdout,
      stderr: r.stderr,
      listed: /^pr list /m.test(ghLog),
      created: /^pr create /m.test(ghLog),
      draft: /^pr create .*--draft/m.test(ghLog),
      merged: /^pr merge /m.test(ghLog),
      branches: listBranches(p("origin.git")),
      localBranches: listBranches(p("stg")),
      stgClean: git("-C", p("stg"), "status", "--porcelain").trim() === "",
      detail: `status=${r.status} status2=${r2 ? r2.status : "-"} gh=${JSON.stringify(ghLog)} out=${r.stdout} err=${r.stderr}`,
    };
  } finally {
    rmRetry(tmp);
  }
}

module.exports = {
  id: 53,
  async run(ctx) {
    const { ok, projectDir, dbAll, dbRun, DB_NAME } = ctx;
    console.log("\n[53] Wiki データ構造化・半自動更新ガードレール");

    const renderPages = await import(pathToFileURL(path.join(projectDir, "scripts", "build", "render-pages.mjs")).href);
    const wikiUpdate = require(path.join(projectDir, "scripts", "ops", "wiki-update.js"));

    // 1. 現行の webui/pages/wiki-data.json が検証を通り、基本値が揃っていること
    const data = renderPages.loadWikiData(path.join(projectDir, "webui", "pages", "wiki-data.json"));
    const vals = renderPages.renderWikiValues(data);
    ok("wiki-data.json の読み込みとレンダリングが通る",
      vals.subscribersApprox.includes(data.stats.subscribers.value) && vals.history.includes("<li><b>") && vals.sources.includes('id="src-30"'));

    // 2. 構造化経歴エントリの HTML エスケープと危険 URL 拒否
    const sample = JSON.parse(JSON.stringify(data));
    sample.sources.push({
      id: "src-99",
      title: 'テスト<script>alert(1)</script>',
      url: "https://example.com/news?a=1&b=2",
      note: "補足<b>強調</b>",
    });
    sample.history.push({
      year: 2027,
      month: 1,
      entries: [{
        day: 7,
        text: '誕生日配信<img src=x onerror="alert(1)">を開催',
        links: [{ label: "アーカイブ", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }],
        cites: ["src-99"],
      }],
    });
    const renderedSample = renderPages.renderWikiValues(sample);
    ok("構造化経歴・出典のテキストが HTML エスケープされる",
      renderedSample.history.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;") &&
      !renderedSample.history.includes("<img src=x") &&
      renderedSample.sources.includes("&lt;script&gt;alert(1)&lt;/script&gt;") &&
      !renderedSample.sources.includes("<script>"));

    // 危険 URL（javascript:）は拒否される
    const badUrlData = JSON.parse(JSON.stringify(data));
    badUrlData.sources.push({ id: "src-99", title: "悪性", url: "javascript:alert(1)" });
    let threwBadUrl = false;
    try { renderPages.validateWikiData(badUrlData); } catch (_) { threwBadUrl = true; }
    ok("javascript: URL を持つ出典を validateWikiData が拒否する", threwBadUrl);

    // ブラウザが外部サイトとして解釈する表記・ホストの無い URL を拒否する（出典と経歴リンクの両方）
    const urlAccepted = (url) => {
      const accepts = (mutate) => {
        const d = JSON.parse(JSON.stringify(data));
        mutate(d);
        try { renderPages.validateWikiData(d); return true; } catch (_) { return false; }
      };
      return [
        accepts((d) => d.sources.push({ id: "src-99", title: "検査", url })),
        accepts((d) => d.history.push({ year: 2027, month: 1, entries: [{ text: "検査", links: [{ label: "検査", url }] }] })),
      ];
    };
    const bypassUrls = [
      "/\\evil.example", "/\t/evil.example", "/\n/evil.example", "/\r/evil.example", "//evil.example",
      "https://", "https:///evil.example", "https://?q=1", "https://exa mple.com/", "https:\\\\evil.example",
      " https://example.com/", "https://example.com/\u0000", "http://example.com/",
    ];
    const leaked = bypassUrls.filter((u) => urlAccepted(u).some(Boolean));
    ok("制御文字・空白・バックスラッシュ・ホスト無しの URL を拒否する", leaked.length === 0, JSON.stringify(leaked));
    const goodUrls = ["https://example.com", "https://example.com/a?b=1&c=2#d", "/", "/wiki/3d-pfy.mp4"];
    const refused = goodUrls.filter((u) => !urlAccepted(u).every(Boolean));
    ok("正当な https:// URL とサイト内パスは受理する", refused.length === 0, JSON.stringify(refused));

    // 未定義の #src-999 参照を validateWikiData / expandWiki の両方が拒否する
    const badCiteData = JSON.parse(JSON.stringify(data));
    badCiteData.history.push({ year: 2027, month: 1, entries: [{ text: "テスト", cites: ["src-999"] }] });
    let threwMissingCite = false;
    try { renderPages.validateWikiData(badCiteData); } catch (_) { threwMissingCite = true; }
    ok("未定義の出典 ID を持つ entries[].cites を validateWikiData 時点で拒否する", threwMissingCite);

    let threwMissingSrc = false;
    try {
      renderPages.expandWiki('<p>{{wiki:lastUpdatedJa}}<a href="#src-999">[999]</a></p>', data, "wiki.html");
    } catch (_) { threwMissingSrc = true; }
    ok("未定義の出典参照 #src-999 を expandWiki が拒否する", threwMissingSrc);

    // 重複 ID を拒否する
    const dupSrc = JSON.parse(JSON.stringify(data));
    dupSrc.sources.push({ id: "src-1", title: "重複" });
    let threwDupSrc = false;
    try { renderPages.validateWikiData(dupSrc); } catch (_) { threwDupSrc = true; }
    ok("重複した出典 ID を validateWikiData が拒否する", threwDupSrc);

    // 年月逆順を拒否する
    const badOrder = JSON.parse(JSON.stringify(data));
    badOrder.history.push({ year: 2020, month: 1, entries: [{ text: "過去" }] });
    let threwBadOrder = false;
    try { renderPages.validateWikiData(badOrder); } catch (_) { threwBadOrder = true; }
    ok("経歴の年月逆順を validateWikiData が拒否する", threwBadOrder);

    // 3. 登録者数解析・過去値掘り起こし防止・新規マイルストーン検出
    const subParsed = wikiUpdate.parseSubscribersText([
      "2025/02/10:30.0",
      "2026/12/25:29.7",
      "2026/12/26:29.7",
      "2027/01/07:31.0",
    ].join("\n"));
    ok("登録者数データの最新行を正しく解析する", subParsed.latest && subParsed.latest.date === "2027-01-07" && subParsed.latest.value === "31.0");
    const msBefore = wikiUpdate.detectNewMilestones(subParsed.rows.slice(0, 3), ["10万", "27万", "28万", "29万"], { sinceDate: "2026-12-26" });
    ok("sinceDate より前に一度到達した値（2025-02-10 の 30.0）を掘り起こさない", msBefore.length === 0, JSON.stringify(msBefore));
    const msNew = wikiUpdate.detectNewMilestones(subParsed.rows, ["10万", "27万", "28万", "29万"], { sinceDate: "2026-12-26" });
    ok("sinceDate 以降に初達成した大台（31万）を新規マイルストーンとして検出する",
      msNew.length === 1 && msNew[0].label === "31万" && msNew[0].date === "2027-01-07",
      JSON.stringify(msNew));

    // 4. アーカイブ統計の安全弁（100本未満は無視）と丸め計算
    ok("動画本数が安全弁（100本）未満の異常スナップショットは無視する",
      wikiUpdate.computeArchiveStats({ videos: [{ duration_sec: 3600, category: "ASMR" }] }) === null);
    const fakeVideos = Array.from({ length: 855 }, (_, i) => ({
      duration_sec: 9000, // 2.5h * 855 = 2137.5h -> 2,100時間以上
      category: i < 342 ? "ASMR" : "雑談", // 40% -> 約4割
    }));
    const archStats = wikiUpdate.computeArchiveStats({ videos: fakeVideos });
    ok("アーカイブ統計を 10本・100時間・1割単位で丸める",
      archStats && archStats.videoCountText === "約850本" && archStats.totalHoursText === "2,100時間以上" && archStats.asmrRatioText === "約4割",
      JSON.stringify(archStats));

    // 5. AI 提案のガードレール検証
    const wikiPageHtml = fs.readFileSync(path.join(projectDir, "webui", "pages", "wiki.html"), "utf8");
    const existingRefs = wikiUpdate.collectExistingReferences(data, wikiPageHtml);
    const allowedUrlMap = wikiUpdate.buildAllowedEvidenceUrls({
      videos: [
        { url: "https://www.youtube.com/live/AbCdEfGhIjK", title: "新衣装お披露目配信", date: "2026-12-27", highlights: ["衣装 — 4th新衣装のお披露目 / 髪型も変更"] },
        { url: "https://www.youtube.com/watch?v=fA2E44rtsXM", title: "既存3Dお披露目", date: "2023-06-18" },
      ],
      events: [],
      news: [
        { url: "https://vkano.jp/news/20261227-new-goods", title: "新グッズ発売のお知らせ", date: "2026-12-27" },
      ],
    });
    const filtered = wikiUpdate.filterAiProposals({
      historyAdditions: [
        // OK: high & 許可URL & 未登録
        {
          date: "2026-12-27",
          text: "4th新衣装をお披露目した",
          sourceTitle: "YouTube「新衣装お披露目配信」（2026年12月27日）",
          sourceUrl: "https://youtu.be/AbCdEfGhIjK",
          sourceNote: "新衣装お披露目配信",
          evidenceQuote: "4th新衣装のお披露目",
          confidence: "high",
        },
        // NG: 入力に存在しない捏造 URL（ハルシネーション）
        {
          date: "2026-12-27",
          text: "架空のライブを開催",
          sourceTitle: "捏造サイト",
          sourceUrl: "https://example.invalid/hallucinated",
          sourceNote: "架空",
          confidence: "high",
        },
        // NG: 既存出典と同一 YouTube video_id 重複
        {
          date: "2026-12-27",
          text: "既存動画の重複提案",
          sourceTitle: "既存",
          sourceUrl: "https://www.youtube.com/watch?v=fA2E44rtsXM",
          sourceNote: "重複",
          confidence: "high",
        },
        // 降格: medium は自動反映せず manualReviewNotes へ
        {
          date: "2026-12-27",
          text: "新グッズの発売が告知された",
          sourceTitle: "ぶいカノ公式ニュース",
          sourceUrl: "https://vkano.jp/news/20261227-new-goods",
          sourceNote: "公式ニュース",
          confidence: "medium",
        },
        // NG: HTML タグ混入
        {
          date: "2026-12-27",
          text: "<b>HTMLタグ入り</b>の提案",
          sourceTitle: "テスト",
          sourceUrl: "https://vkano.jp/news/20261227-new-goods",
          sourceNote: "テスト",
          confidence: "high",
        },
      ],
      manualReviewNotes: [],
    }, { allowedUrlMap, existingRefs, todayIso: "2026-12-27" });

    ok("許可された high 信頼度の提案のみ accepted に入る（YouTube 短縮 URL も正規化一致）",
      filtered.accepted.length === 1 && filtered.accepted[0].sourceUrl === "https://www.youtube.com/watch?v=AbCdEfGhIjK",
      JSON.stringify(filtered.accepted));
    ok("捏造 URL・重複 URL・HTML タグ混入は rejected で遮断される",
      filtered.rejected.length === 3,
      JSON.stringify(filtered.rejected.map((r) => r.reason)));
    ok("confidence !== high の提案は manualReviewNotes へ降格される",
      filtered.manualNotes.length === 1 && filtered.manualNotes[0].sourceUrl === "https://vkano.jp/news/20261227-new-goods",
      JSON.stringify(filtered.manualNotes));

    // 5b. 事実性の検証（未来日・根拠の日付・引用）
    const LIVE_URL = "https://www.youtube.com/watch?v=AbCdEfGhIjK";
    const TWITCH_URL = "https://www.twitch.tv/example_channel";
    const factMap = wikiUpdate.buildAllowedEvidenceUrls({
      videos: [{ url: LIVE_URL, title: "新衣装お披露目配信", date: "2026-12-20", highlights: ["衣装 — 4th新衣装の\n お披露目"] }],
      events: [
        // 同じ URL を別の日のイベントが共有する（チャンネル URL）
        { url: TWITCH_URL, title: "周年記念配信", date: "2026-12-22", description: "" },
        { url: TWITCH_URL, title: "コラボ配信", date: "2026-12-18", description: "" },
        // 配信日と食い違う予定日のイベントは根拠にしない
        { url: LIVE_URL, title: "新衣装お披露目配信", date: "2026-12-19", description: "" },
      ],
      news: [{ url: "https://vkano.jp/news/no-date", title: "日付の無いお知らせ", date: null }],
    });
    const judge = (over) => {
      const r = wikiUpdate.filterAiProposals({
        historyAdditions: [{
          date: "2026-12-20", text: "4th新衣装をお披露目した", sourceTitle: "出典", sourceUrl: LIVE_URL,
          sourceNote: "補足", evidenceQuote: "4th新衣装の お披露目", confidence: "high", ...over,
        }],
      }, { allowedUrlMap: factMap, existingRefs, todayIso: "2026-12-26" });
      const n = r.manualNotes[0];
      return r.accepted.length ? "accepted" : r.rejected.length ? `rejected:${r.rejected[0].reason}` : `manual:${n && n.section}`;
    };
    const expectJudge = (name, over, re) => { const v = judge(over); ok(name, re.test(v), v); };
    expectJudge("日付と引用が根拠と一致する提案は採用する（引用の空白・改行の差は無視）", {}, /^accepted$/);
    expectJudge("未来日の提案を拒否する", { date: "2026-12-27" }, /^rejected:未来の日付/);
    expectJudge("根拠の日付と一致しない提案は手動確認メモへ回す", { date: "2026-12-21" }, /^manual:.*2026-12-20 と不一致/);
    expectJudge("配信日と食い違う予定日を根拠にした提案は手動確認メモへ回す",
      { date: "2026-12-19", evidenceQuote: "新衣装お披露目配信" }, /^manual:.*不一致/);
    expectJudge("根拠の日付が不明な提案は手動確認メモへ回す",
      { sourceUrl: "https://vkano.jp/news/no-date", evidenceQuote: "日付の無いお知らせ" }, /^manual:.*日付が不明/);
    expectJudge("引用が空の提案は手動確認メモへ回す", { evidenceQuote: " \n " }, /^manual:.*引用がない/);
    expectJudge("短すぎる引用（4文字未満）は手動確認メモへ回す", { evidenceQuote: "新" }, /^manual:.*短すぎる/);
    expectJudge("引用が素材に無い提案は手動確認メモへ回す", { evidenceQuote: "5th新衣装のお披露目" }, /^manual:.*素材に見つからない/);
    expectJudge("同じ URL でも別の日のイベントの引用では採用しない",
      { sourceUrl: TWITCH_URL, date: "2026-12-22", evidenceQuote: "コラボ配信" }, /^manual:.*素材に見つからない/);

    // 5c. AI へ渡すイベントの絞り込み（サーバーが作った実スキーマの DDL を使う）
    const dbTmp = fs.mkdtempSync(path.join(os.tmpdir(), "reg53-db-"));
    try {
      const serverDb = new sqlite3.Database(path.join(projectDir, DB_NAME), sqlite3.OPEN_READONLY);
      const [ddl] = await dbAll(serverDb, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'events'");
      await new Promise((resolve) => serverDb.close(resolve));
      const dbFile = path.join(dbTmp, "events.db");
      const db = new sqlite3.Database(dbFile);
      await dbRun(db, ddl.sql);
      const events = [
        // [title, start_time, event_type, status, confirmed]。現在時刻は 2026-12-26 12:00 JST とする
        ["naive-past", "2026-12-26T11:59:00", "live", "ended", 1],
        ["naive-space-past", "2026-12-25 21:00:00", "live", "scheduled", 1],
        ["utc-past", "2026-12-25T16:00:00.000Z", "live", "ended", 1], // JST では 12/26 01:00
        ["naive-future", "2026-12-26T12:01:00", "live", "scheduled", 1],
        ["utc-future", "2026-12-26T04:00:00Z", "live", "scheduled", 1], // JST では 12/26 13:00
        ["cancelled", "2026-12-25T20:00:00", "live", "cancelled", 1],
        ["memo", "2026-12-25T20:00:00", "memo", "scheduled", 1],
        ["unconfirmed", "2026-12-25T20:00:00", "live", "scheduled", 0],
        ["too-old", "2026-12-01T20:00:00", "live", "ended", 1],
        ["no-start", null, "live", "scheduled", 1],
      ];
      for (const e of events) {
        await dbRun(db, "INSERT INTO events (title, start_time, event_type, status, confirmed) VALUES (?, ?, ?, ?, ?)", e);
      }
      await new Promise((resolve) => db.close(resolve));
      const got = (await wikiUpdate.collectDbSignals(dbFile, 14, new Date("2026-12-26T03:00:00Z"))).events;
      const titles = got.map((e) => e.title);
      ok("中止・メモのイベントを素材に含めない", titles.length > 0 && !titles.includes("cancelled") && !titles.includes("memo"), titles.join(","));
      ok("未来のイベントを素材に含めない（naive JST / UTC の混在を JST に揃えて判定）",
        titles.join(",") === "naive-past,utc-past,naive-space-past", titles.join(","));
      ok("UTC で保存されたイベントの日付を JST で返す", got.some((e) => e.title === "utc-past" && e.date === "2026-12-26"), JSON.stringify(got));
    } finally {
      rmRetry(dbTmp);
    }

    // 5d. プロンプトの日付と、固定取得先のリダイレクト禁止・サイズ上限ストリーム遮断
    const messages = wikiUpdate.buildAiMessages(data, { videos: [], events: [], news: [] }, "2026-12-26");
    ok("AI プロンプトに今日の日付（JST）が入る", messages[1].content.includes("【今日の日付（JST）】\n2026-12-26"));
    const realFetch = globalThis.fetch;
    let fetchOpts = null;
    let oversizedNews = null;
    try {
      globalThis.fetch = async (_url, opts) => { fetchOpts = opts; return new Response("", { status: 404 }); };
      await wikiUpdate.fetchVkanoNews();
      globalThis.fetch = async () => new Response("a".repeat(600 * 1024), { status: 200 });
      oversizedNews = await wikiUpdate.fetchVkanoNews();
    } finally {
      globalThis.fetch = realFetch;
    }
    ok("公式ニュースの取得でリダイレクトを追従しない", fetchOpts && fetchOpts.redirect === "error", JSON.stringify(fetchOpts));
    ok("公式ニュースのサイズ上限超過レスポンスを拒否して空配列を返す", Array.isArray(oversizedNews) && oversizedNews.length === 0);

    // 5d-2. AI 応答が finish_reason="length" で途切れた場合に truncated エラーとして検知する
    const prevWikiEndpoint = process.env.WIKI_AI_ENDPOINT;
    const prevWikiModel = process.env.WIKI_AI_MODEL;
    let truncatedErr = null;
    try {
      process.env.WIKI_AI_ENDPOINT = "https://stub-ai.invalid/v1/chat/completions";
      process.env.WIKI_AI_MODEL = "stub-model";
      globalThis.fetch = async () => new Response(JSON.stringify({
        choices: [{ finish_reason: "length", message: { content: '{"historyAdditions":[{"date":"2026-12-20"' } }],
      }), { status: 200, headers: { "content-type": "application/json" } });
      await wikiUpdate.askAiForProposals(
        data,
        { videos: [{ url: LIVE_URL, title: "配信", date: "2026-12-20", highlights: ["話題"] }], events: [], news: [] },
        "2026-12-26"
      );
    } catch (e) {
      truncatedErr = e;
    } finally {
      globalThis.fetch = realFetch;
      if (prevWikiEndpoint === undefined) delete process.env.WIKI_AI_ENDPOINT; else process.env.WIKI_AI_ENDPOINT = prevWikiEndpoint;
      if (prevWikiModel === undefined) delete process.env.WIKI_AI_MODEL; else process.env.WIKI_AI_MODEL = prevWikiModel;
    }
    ok("AI 応答が finish_reason=length で途切れた場合に truncated エラーとして検知する",
      !!truncatedErr && truncatedErr.classification === "truncated",
      truncatedErr ? `${truncatedErr.classification}: ${truncatedErr.message}` : "no error");

    // 5e. 1件の不正提案（http://・範囲外年・本文中許可外 URL）の単体除外と 5 件上限の検証
    const edgeSignals = {
      videos: Array.from({ length: 6 }, (_, i) => ({
        url: `https://www.youtube.com/watch?v=TestVid000${i}`,
        title: `記念配信${i}`,
        date: "2026-12-20",
        highlights: [`記念配信${i}を実施`],
      })),
      events: [
        { url: "http://insecure.example/ev1", title: "非HTTPSイベント", date: "2026-12-20", description: "非HTTPSイベント詳細" },
        { url: "https://example.com/old2019", title: "2019年の出来事", date: "2019-05-01", description: "2019年の出来事" },
      ],
      news: [],
    };
    const edgeMap = wikiUpdate.buildAllowedEvidenceUrls(edgeSignals);
    const edgeFiltered = wikiUpdate.filterAiProposals({
      historyAdditions: [
        { date: "2026-12-20", text: "非HTTPSイベントに参加", sourceTitle: "非HTTPS", sourceUrl: "http://insecure.example/ev1", sourceNote: "補足", evidenceQuote: "非HTTPSイベント", confidence: "high" },
        { date: "2019-05-01", text: "2019年の出来事を追加", sourceTitle: "2019", sourceUrl: "https://example.com/old2019", sourceNote: "補足", evidenceQuote: "2019年の出来事", confidence: "high" },
        { date: "2026-12-20", text: "詳細は https://hallucinated.example/x を参照", sourceTitle: "捏造本文URL", sourceUrl: "https://www.youtube.com/watch?v=TestVid0000", sourceNote: "補足", evidenceQuote: "記念配信0を実施", confidence: "high" },
        ...Array.from({ length: 6 }, (_, i) => ({
          date: "2026-12-20",
          text: `記念配信${i}を開催した`,
          sourceTitle: `記念配信${i}`,
          sourceUrl: `https://www.youtube.com/watch?v=TestVid000${i}`,
          sourceNote: `記念配信${i}の記録`,
          evidenceQuote: `記念配信${i}を実施`,
          confidence: "high",
        })),
      ],
    }, { allowedUrlMap: edgeMap, existingRefs, todayIso: "2026-12-26" });
    ok("http:// URL・2019年・本文中許可外 URL は単体除外され、5件上限で6件目は手動確認メモへ回る",
      edgeFiltered.accepted.length === 5 &&
      edgeFiltered.rejected.length === 3 &&
      edgeFiltered.manualNotes.some((n) => n.section.includes("上限件数超過")),
      `acc=${edgeFiltered.accepted.length} rej=${edgeFiltered.rejected.length} notes=${edgeFiltered.manualNotes.length}`);

    // 6. applyWikiUpdates が既存全要素を破壊せず append-only（同月追記含む）で反映し、validateWikiData を通る
    const sameMonthUrl = "https://www.youtube.com/watch?v=SameMonth01";
    const applied = wikiUpdate.applyWikiUpdates(data, {
      todayIso: "2026-12-27",
      subscribers: wikiUpdate.parseSubscribersText("2026/12/27:29.8"),
      archiveStats: archStats,
      acceptedAi: [
        ...filtered.accepted,
        {
          date: "2026-10-28", // 既存の 2026年10月バケットへの同月追記
          text: "10月の追加イベントを開催した",
          sourceTitle: "10月イベント",
          sourceUrl: sameMonthUrl,
          sourceNote: "同月追記テスト",
          evidenceQuote: "追加イベント",
          confidence: "high",
        },
      ],
    });
    let appliedValid = true;
    try { renderPages.validateWikiData(applied.data); } catch (_) { appliedValid = false; }
    // 既存の全 history 要素の html / 既存 entries と、既存全 sources 要素が一字一句保持されていることを検証
    const allHistoryPreserved = data.history.every((orig) => {
      const cur = applied.data.history.find((h) => h.year === orig.year && h.month === orig.month);
      if (!cur || cur.html !== orig.html) return false;
      const origEntries = orig.entries || [];
      const curEntries = cur.entries || [];
      return origEntries.every((oe) => curEntries.some((ce) => JSON.stringify(ce) === JSON.stringify(oe)));
    });
    const allSourcesPreserved = data.sources.every((orig, idx) => JSON.stringify(applied.data.sources[idx]) === JSON.stringify(orig));
    const origOct2026 = data.history.find((h) => h.year === 2026 && h.month === 10);
    const origOctCount = (origOct2026 && Array.isArray(origOct2026.entries)) ? origOct2026.entries.length : 0;
    const oct2026 = applied.data.history.find((h) => h.year === 2026 && h.month === 10);
    const sameMonthAppended = !!oct2026 && typeof oct2026.html === "string" && oct2026.html.length > 0 && Array.isArray(oct2026.entries) && oct2026.entries.length === origOctCount + 1;
    ok("applyWikiUpdates の結果が validateWikiData を通り、既存の全履歴・全出典を無改変で保持しつつ同月/新規月へ追記する",
      applied.changed && appliedValid &&
      applied.data.stats.subscribers.value === "29.8" &&
      applied.data.history.length === data.history.length + 1 &&
      applied.data.sources.length === data.sources.length + 2 &&
      allHistoryPreserved && allSourcesPreserved && sameMonthAppended);

    // 6b. 手編集で lastUpdated が進んだ後でも milestoneCheckedUntil で大台達成を取りこぼさず、同月内は day 昇順に並ぶ
    const handEdited = JSON.parse(JSON.stringify(data));
    handEdited.lastUpdated = "2027-01-15"; // 手編集で 1/15 に進んだ
    handEdited.stats.subscribers.milestoneCheckedUntil = "2026-12-26"; // 自動チェック基準日は 12/26 のまま
    const subWithMilestone = wikiUpdate.parseSubscribersText([
      "2025/02/10:30.0",
      "2026/12/26:29.7",
      "2027/01/10:31.0",
      "2027/01/18:31.1",
    ].join("\n"));
    const msAndOrder = wikiUpdate.applyWikiUpdates(handEdited, {
      todayIso: "2027-01-18",
      subscribers: subWithMilestone,
      archiveStats: null,
      acceptedAi: [
        { date: "2027-01-25", text: "25日のイベントを実施", sourceTitle: "25日", sourceUrl: "https://example.com/jan25", sourceNote: "補足", evidenceQuote: "25日のイベント", confidence: "high" },
        { date: "2027-01-05", text: "5日のイベントを実施", sourceTitle: "5日", sourceUrl: "https://example.com/jan05", sourceNote: "補足", evidenceQuote: "5日のイベント", confidence: "high" },
      ],
    });
    const jan2027 = msAndOrder.data.history.find((h) => h.year === 2027 && h.month === 1);
    const janDays = jan2027 ? jan2027.entries.map((e) => e.day) : [];
    ok("手編集で lastUpdated が進んでも milestoneCheckedUntil 基準で大台を取りこぼさず、同月内は day 昇順になる",
      msAndOrder.data.stats.subscribers.milestones.includes("31万") &&
      msAndOrder.data.stats.subscribers.milestoneCheckedUntil === "2027-01-18" &&
      janDays.join(",") === "5,10,25",
      `milestones=${JSON.stringify(msAndOrder.data.stats.subscribers.milestones)} checked=${msAndOrder.data.stats.subscribers.milestoneCheckedUntil} days=${janDays.join(",")}`);

    // 7. 数値・AI ともに変化なしなら changed=false（ノイズ PR を作らない）
    const noChange = wikiUpdate.applyWikiUpdates(data, {
      todayIso: "2026-12-26",
      subscribers: wikiUpdate.parseSubscribersText(`2026/12/26:${data.stats.subscribers.value}`),
      archiveStats: null,
      acceptedAi: [],
    });
    ok("変化がないときは changed=false になりノイズ PR を作らない", !noChange.changed);

    // 8. CodeQL 対応のサニタイズ・URL 許可リスト・PR 本文エスケープ検証
    ok("stripHtmlToText が入れ子タグから <script> を残さない",
      !wikiUpdate.stripHtmlToText("<scr<script>ipt>alert(1)</script>").includes("<"));
    const newsItems = wikiUpdate.parseVkanoNewsHtml(
      '<a href="javascript:alert(1)">2026.12.26 悪性1</a>' +
      '<a href="data:text/html,foo">2026.12.26 悪性2</a>' +
      '<a href="vbscript:msgbox(1)">2026.12.26 悪性3</a>' +
      '<a href="https://evil.example/news/1">2026.12.26 外部</a>' +
      '<a href="/news/20261226-test">2026.12.26 <span>公式ニュース</span></a>'
    );
    ok("parseVkanoNewsHtml が https://vkano.jp/news/* のみ受理する",
      newsItems.length === 1 && newsItems[0].url === "https://vkano.jp/news/20261226-test" && newsItems[0].date === "2026-12-26",
      JSON.stringify(newsItems));
    ok("escapeMarkdownCell がバックスラッシュ・パイプ・改行をエスケープする",
      wikiUpdate.escapeMarkdownCell("a\\b|c\nd") === "a\\\\b\\|c d");
    const prBody = wikiUpdate.buildPrBody({
      todayIso: "2026-12-26",
      changes: [{ kind: "aiHistory", summary: "さん@admin ：@foo <!--x--> ![img](https://evil.example/a.png) [link](https://evil.example) #123", evidence: "https://example.com", evidenceQuote: "line1\n『@everyone" }],
      manualNotes: [{ section: "メモ<!--", suggestion: "\"@owner *@star ![x](https://evil.example/b.png)\n改行 #324", sourceUrl: "https://example.com/ok", evidenceQuote: "<!--y-->" }],
      rejected: [{ reason: "@bot ![z](https://evil.example/c.png) <!--z-->" }],
      aiError: { message: "api 410 model deprecated", classification: "fatalConfig", status: 410 },
    });
    ok("buildPrBody があらゆる位置の @メンション・リンク/画像・#番号・HTML コメントを無害化し AI エラー警告も記載する",
      !prBody.includes("<!--") &&
      !/@[A-Za-z0-9]/.test(prBody) &&
      !/!\[/.test(prBody) &&
      !/(^|[^\\])\[link\]\(/.test(prBody) &&
      !/#(?:123|324)\b/.test(prBody) &&
      prBody.includes("[!WARNING]") && prBody.includes("api 410 model deprecated"),
      prBody);

    // 8b. @ を含む検証済み URL はそのまま開けるリンクになり、テキスト中の裸の @メンションは無効のまま（issue #325）
    const atUrl = "https://www.youtube.com/@name";
    const atFiltered = wikiUpdate.filterAiProposals({
      historyAdditions: [{ date: "2026-12-20", text: "記念イベントを開催 @owner", sourceTitle: "告知", sourceUrl: atUrl, sourceNote: "補足", evidenceQuote: "記念イベント @everyone a|b", confidence: "high" }],
      manualReviewNotes: [{ section: "SNS", suggestion: "@star を確認", sourceUrl: atUrl, evidenceQuote: "" }],
    }, {
      allowedUrlMap: wikiUpdate.buildAllowedEvidenceUrls({
        videos: [],
        events: [{ title: "記念イベント @everyone a|b", url: atUrl, date: "2026-12-20" }],
        news: [],
      }),
      existingRefs,
      todayIso: "2026-12-26",
    });
    const atApplied = wikiUpdate.applyWikiUpdates(data, { todayIso: "2026-12-26", subscribers: null, archiveStats: null, acceptedAi: atFiltered.accepted });
    const atBody = wikiUpdate.buildPrBody({ todayIso: "2026-12-26", changes: atApplied.changes, manualNotes: atFiltered.manualNotes });
    const atRow = atBody.split("\n").find((l) => l.startsWith("| aiHistory |")) || "";
    ok("@ を含む検証済み URL はゼロ幅スペースなしの [根拠](URL) になる",
      atRow.includes(`| [根拠](${atUrl})<br>抜粋: `) &&
      atBody.includes(`を確認 ([根拠](${atUrl}))`) &&
      !atBody.includes("youtube.com/@\u200B"),
      atBody);
    ok("@ 入り URL をリンク化しても、テキスト中の裸の @メンションは無効のままで表の | も壊れない",
      ["owner", "everyone", "star"].every((n) => atBody.includes(`@\u200B${n}`)) &&
      !/@[A-Za-z0-9]/.test(atBody.split(`(${atUrl})`).join("")) &&
      atRow.includes("a\\|b") &&
      (atRow.match(/(?<!\\)\|/g) || []).length === 4,
      atBody);
    const unsafeUrls = [
      "http://example.com/@name", "javascript:alert(1)", "https://example.com/a b", "https://example.com/a)[x](https://evil.example",
      "https://example.com/a|b", "https://example.com/?q=`a", "https://example.com/<b>", "https://example.com/\n@name", "https://example.com\\@evil.example/", "https://example.com@evil.example/",
    ];
    const linkedUnsafe = unsafeUrls.filter((u) => {
      const body = wikiUpdate.buildPrBody({
        todayIso: "2026-12-26",
        changes: [{ kind: "aiHistory", summary: "s", evidence: u, sourceUrl: u }],
        manualNotes: [{ section: "s", suggestion: "t", sourceUrl: u }],
      });
      return body.includes("[根拠](") || /@[A-Za-z0-9]/.test(body);
    });
    const unverifiedBody = wikiUpdate.buildPrBody({ todayIso: "2026-12-26", changes: [{ kind: "milestone", summary: "s", evidence: atUrl }] });
    ok("危険な文字を含む URL や、検証済み sourceUrl でない evidence は [根拠](URL) にしない",
      linkedUnsafe.length === 0 && !unverifiedBody.includes("[根拠]("),
      JSON.stringify(linkedUnsafe));

    // 9. ラッパー（wiki-update-pr.sh）の重複防止・想定外ファイル停止・失敗時後始末
    const others = [{ number: 10, headRefName: "feat/wiki-auto-update" }, { number: 11, headRefName: "docs/chore/wiki-update-x" }];
    const dup = runWikiUpdatePr(projectDir, JSON.stringify([...others, { number: 12, headRefName: "chore/wiki-update-20261220" }]));
    ok("オープンな chore/wiki-update-* の PR があれば gh pr create を呼ばない",
      dup.status === 0 && dup.listed && !dup.created && dup.branches.join() === "main", dup.detail);
    const fresh = runWikiUpdatePr(projectDir, JSON.stringify(others));
    ok("該当する PR が無ければ Draft PR を作成し、自動マージせずローカル一時ブランチ・stg ツリーも綺麗なまま保つ",
      fresh.status === 0 && fresh.created && fresh.draft && !fresh.merged &&
      fresh.branches.some((b) => b.startsWith("chore/wiki-update-")) &&
      fresh.localBranches.join() === "main" && fresh.stgClean, fresh.detail);
    const broken = runWikiUpdatePr(projectDir, "not json");
    ok("PR 一覧を解釈できないときは PR を作成せずに失敗する", broken.status === 1 && broken.listed && !broken.created, broken.detail);
    const unexpected = runWikiUpdatePr(projectDir, JSON.stringify(others), { extraFile: "webui/unexpected.txt" });
    ok("想定外ファイルが変更されたときは push も PR 作成もせず失敗する",
      unexpected.status === 1 && !unexpected.created && unexpected.branches.join() === "main" && unexpected.stgClean, unexpected.detail);
    const createFail = runWikiUpdatePr(projectDir, JSON.stringify(others), { failCreate: true, runTwice: true });
    ok("gh pr create 失敗時はエラーをログに残してリモートブランチを削除し、同日再実行でも衝突しない",
      createFail.status === 1 && createFail.status2 === 1 &&
      createFail.stdout.includes("simulated pr create error") &&
      createFail.branches.join() === "main" && createFail.localBranches.join() === "main", createFail.detail);
    const aiWarn = runWikiUpdatePr(projectDir, JSON.stringify(others), { aiErrorOnly: true });
    ok("AI 抽出失敗（410等）は変更なし終了でもラッパーが WARN ログを出す",
      aiWarn.status === 0 && !aiWarn.created &&
      aiWarn.stdout.includes("WARN: AI 抽出に失敗しました") && aiWarn.stdout.includes("410"), aiWarn.detail);
  },
};
