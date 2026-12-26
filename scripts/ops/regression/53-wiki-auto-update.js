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
 *   8) applyWikiUpdates が既存エントリを破壊せず append-only で反映し、validateWikiData を通ること
 */

const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

module.exports = {
  id: 53,
  async run(ctx) {
    const { ok, projectDir } = ctx;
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

    // 未定義の #src-999 参照を expandWiki が拒否する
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
        { url: "https://www.youtube.com/live/AbCdEfGhIjK", title: "新衣装お披露目配信", date: "2026-12-27" },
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
    }, { allowedUrlMap, existingRefs });

    ok("許可された high 信頼度の提案のみ accepted に入る（YouTube 短縮 URL も正規化一致）",
      filtered.accepted.length === 1 && filtered.accepted[0].sourceUrl === "https://www.youtube.com/watch?v=AbCdEfGhIjK",
      JSON.stringify(filtered.accepted));
    ok("捏造 URL・重複 URL・HTML タグ混入は rejected で遮断される",
      filtered.rejected.length === 3,
      JSON.stringify(filtered.rejected.map((r) => r.reason)));
    ok("confidence !== high の提案は manualReviewNotes へ降格される",
      filtered.manualNotes.length === 1 && filtered.manualNotes[0].sourceUrl === "https://vkano.jp/news/20261227-new-goods",
      JSON.stringify(filtered.manualNotes));

    // 6. applyWikiUpdates が既存エントリを破壊せず append-only で反映し、validateWikiData を通る
    const applied = wikiUpdate.applyWikiUpdates(data, {
      todayIso: "2026-12-27",
      subscribers: wikiUpdate.parseSubscribersText("2026/12/27:29.8"),
      archiveStats: archStats,
      acceptedAi: filtered.accepted,
    });
    let appliedValid = true;
    try { renderPages.validateWikiData(applied.data); } catch (_) { appliedValid = false; }
    ok("applyWikiUpdates の結果が validateWikiData を通り、既存履歴を保持しつつ追記される",
      applied.changed && appliedValid &&
      applied.data.stats.subscribers.value === "29.8" &&
      applied.data.history.length === data.history.length + 1 &&
      applied.data.sources.length === data.sources.length + 1 &&
      applied.data.history[0].html === data.history[0].html);

    // 7. 数値・AI ともに変化なしなら changed=false（ノイズ PR を作らない）
    const noChange = wikiUpdate.applyWikiUpdates(data, {
      todayIso: "2026-12-26",
      subscribers: wikiUpdate.parseSubscribersText(`2026/12/26:${data.stats.subscribers.value}`),
      archiveStats: null,
      acceptedAi: [],
    });
    ok("変化がないときは changed=false になりノイズ PR を作らない", !noChange.changed);

    // 8. CodeQL 対応のサニタイズ・URL 許可リスト・Markdown エスケープ検証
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
    ok("escapeMarkdownCell がバックスラッシュとパイプを両方エスケープする",
      wikiUpdate.escapeMarkdownCell("a\\b|c\nd") === "a\\\\b\\|c d");
  },
};
