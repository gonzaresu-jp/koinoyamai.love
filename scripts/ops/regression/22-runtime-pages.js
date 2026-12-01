"use strict";

/**
 * 回帰テスト [22]: 実行時ページ（脱 PHP。トップ・配信アーカイブ）
 *
 * - render-pages.mjs の renderHistorySsr / renderArchiveSsr が、外部由来の文字列（通知本文・動画タイトル）を
 *   エスケープし、http(s) 以外の URL をリンクにせず、JSON-LD から <script> を脱出させないこと
 * - 要素に null が混じっていても描画を続けること（PHP は isset が偽になって既定値で描画していた）
 * - services/runtime-pages.js は start() を呼んだプロセス（server.js）だけが書き出すこと。
 *   起動後に index.html / archive.html が書き出されるのは一時ディレクトリ（RUNTIME_PAGES_DIR）で確認する
 * - 通知を 1 件投げると history JSON → schedule を通って index.html に反映されること
 * - 作業ツリーの webui/index.html・archive.html はテスト全体で一度も書き換わらないこと（開始時の mtime と比較）
 * - /api/health の runtimePages に両ページの最後の書き出し状態（ok）が出ること
 */

const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

module.exports = {
  id: 22,
  async run(ctx) {
    const { ok, sleep, projectDir, runtimePagesDir, request, hmacOf, TOKEN, webuiMtimeBefore } = ctx;
    console.log("\n[22] 実行時ページ（トップ・配信アーカイブ）");

    const mod = await import(pathToFileURL(path.join(projectDir, "scripts", "build", "render-pages.mjs")).href);

    // 1. 通知履歴の初期表示
    const hist = mod.renderHistorySsr({
      logs: [
        { title: '<img src=x onerror="alert(1)">', body: "本文 & <b>", url: "javascript:alert(1)", platform: "youtube", timestamp: 1795910400 /* 2026-11-29T00:00:00Z */ },
        { title: "", body: "", url: "https://example.com/?a=1&b=2", platform: "twitch", timestamp: 0 },
      ],
    });
    ok("通知のタイトル・本文をエスケープする", hist.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;") && hist.includes("本文 &amp; &lt;b&gt;") && !hist.includes("<img src=x"));
    ok("http(s) 以外の URL はリンクにしない", !hist.includes('href="javascript:'));
    ok("http(s) の URL はリンクにし、& をエスケープする", hist.includes('href="https://example.com/?a=1&amp;b=2"'));
    ok("タイトルが空ならプラットフォーム名を出す", hist.includes(">twitch</a>"));
    ok("時刻は JST の Y/m/d H:i", hist.includes('<time class="sns-time">2026/11/29 09:00</time>'));
    ok("データが無ければ「読み込んでいます」", mod.renderHistorySsr(null).includes("履歴を読み込んでいます"));
    // 要素に null が混じっていても描画を続ける（PHP は isset が偽になって既定値で描画していた）
    let nullSafe = true;
    try { mod.renderHistorySsr({ logs: [null] }); mod.renderArchiveSsr({ videos: [null] }); } catch (_) { nullSafe = false; }
    ok("logs・videos に null が混じっても落ちない", nullSafe);

    // 2. 配信アーカイブの初期表示
    const ar = mod.renderArchiveSsr({
      videos: [{ title: "</script><script>alert(1)</script>", url: "https://youtu.be/x", stream_date_jst: "2026-11-01 20:00:00", category: "雑談", thumbnail: "/thumbs/x.jpg" }],
    });
    ok("JSON-LD から </script> で脱出できない", !/<\/script>/i.test(ar.jsonLd) && ar.jsonLd.includes("\\u003C/script\\u003E"));
    ok("動画タイトルを本文でエスケープする", ar.body.includes("&lt;/script&gt;") && !ar.body.includes("</script>"));
    ok("データが無ければ本文も JSON-LD も空", mod.renderArchiveSsr(null).body === "" && mod.renderArchiveSsr(null).jsonLd === "");
    // サムネイル: 上流のパス /api/thumbnail/:id をそのまま出すと 404（#185）。video_id があれば YouTube の CDN、
    // 無ければこのサイトの中継 /api/archive/thumbnail/:id に読み替える。// 始まり（別ホスト）は出さない
    const th = mod.renderArchiveSsr({ videos: [
      { video_id: "Qs2UPojkiSw", title: "a", thumbnail: "/api/thumbnail/Qs2UPojkiSw" },
      { title: "b", thumbnail: "/api/thumbnail/abc" },
      { title: "c", thumbnail: "//evil.example/x.jpg" },
    ] });
    ok("アーカイブ初期表示のサムネイルが存在するパスを指す（/api/thumbnail/ を出さない）",
      th.body.includes('src="https://i.ytimg.com/vi/Qs2UPojkiSw/mqdefault.jpg"')
      && th.body.includes('src="/api/archive/thumbnail/abc"')
      && !th.body.includes('"/api/thumbnail/') && !th.body.includes("evil.example")
      && th.jsonLd.includes("https://i.ytimg.com/vi/Qs2UPojkiSw/hqdefault.jpg")
      && !th.jsonLd.includes("/api/thumbnail/") && !th.jsonLd.includes("evil.example"),
      th.body.slice(0, 200));

    // 3. 起動後に実行時ページが書き出される（server.js の start() → 1 秒まとめ）
    let files = [];
    for (let i = 0; i < 40; i++) {
      files = ["index.html", "archive.html"].filter((f) => fs.existsSync(path.join(runtimePagesDir, f)));
      if (files.length === 2) break;
      await sleep(250);
    }
    ok("起動後に index.html / archive.html を書き出す", files.length === 2, files.join(","));
    const idx = files.includes("index.html") ? fs.readFileSync(path.join(runtimePagesDir, "index.html"), "utf8") : "";
    ok("書き出した index.html は生成物で、通知履歴の枠を持つ", idx.includes("render-pages.mjs") && idx.includes('id="logs"') && !/<\?/.test(idx));

    // 4. 通知を 1 件投げると、書き出し済みの index.html に反映される（notify → history JSON → schedule → 再生成）
    //    待ち合わせは mtime の変化で行う。内容を読み続けると Windows でアンチウイルス等のスキャンと
    //    rename が競合して書き出しが失敗することがあるため、読み取るのは mtime が変わったときだけ。
    //    起動直後には history.js のモジュールタイマー由来の再生成など「この通知以外」の書き出しも来るので、
    //    タイトルが見つかるまで基準の mtime を更新して待ち続ける（初回の変化で打ち切らない）。
    const idxPath = path.join(runtimePagesDir, "index.html");
    let idxMtimeBefore = null;
    try { idxMtimeBefore = fs.statSync(idxPath).mtimeMs; } catch (_) {}
    const notifyTitle = `RT22-${Date.now()}`;
    const notifyBody = JSON.stringify({ type: "live", settingKey: "twitcasting", data: { title: notifyTitle, body: "[22] 通知から index.html への反映を確認" } });
    const sig = hmacOf(notifyBody);
    const accepted = await request("POST", "/api/notify", { body: notifyBody, headers: { "x-notify-token": TOKEN, "x-notify-hmac": sig.hmac, "x-notify-timestamp": sig.ts } });
    ok("通知は 200 で受理される（suppressed）", accepted.status === 200, `got ${accepted.status}`);
    let reflected = false;
    if (accepted.status === 200) {
      let lastM = idxMtimeBefore;
      for (let i = 0; i < 80; i++) {
        let m = null;
        try { m = fs.statSync(idxPath).mtimeMs; } catch (_) {}
        if (m != null && m !== lastM) {
          lastM = m;
          try { if (fs.readFileSync(idxPath, "utf8").includes(notifyTitle)) { reflected = true; break; } } catch (_) {}
        }
        await sleep(250);
      }
    }
    ok("通知の投入後に index.html が再生成され、新しいタイトルが入る", reflected);

    // 5. 作業ツリーの webui/index.html・archive.html は書き換えない（テスト開始時点の mtime と比較。
    //    既にファイルがある環境でも、テストが書き換えなければ通る）
    const workTreeUntouched = ["index.html", "archive.html"].every((f) => {
      let m;
      try { m = fs.statSync(path.join(projectDir, "webui", f)).mtimeMs; } catch (_) { return webuiMtimeBefore[f] == null; }
      return m === webuiMtimeBefore[f];
    });
    ok("作業ツリーの webui/index.html・archive.html は書き換えない", workTreeUntouched);

    // 6. /api/health に実行時ページの状態が出る（書き出しの失敗が health から見える）
    const health = await request("GET", "/api/health");
    const rp = health.json && health.json.runtimePages;
    ok("health の runtimePages に両ページの状態が出ており ok", !!rp && rp.index === "ok" && rp.archive === "ok", JSON.stringify(rp));
  },
};
