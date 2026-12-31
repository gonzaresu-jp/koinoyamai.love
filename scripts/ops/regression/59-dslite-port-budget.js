"use strict";

// 回帰テスト [59] DS-Lite ポート枯渇対策（2026-12-31）
// 自宅回線が transix DS-Lite（IPv4 ポート 1024 本を家全体で共有）になり、
// bilibili-live-ws の KeepLiveWS が切断時に 100ms 間隔で再接続を繰り返して
// 毎分約 2,000 回の TCP 試行でポートを枯渇させた事故の再発防止。
// ネットワークへは出さない。バックオフ計算と keep-alive 設定だけを見る。

const fs = require("fs");
const path = require("path");

module.exports = {
  id: 59,
  async run(ctx) {
    const { ok, projectDir } = ctx;

    // --- bilibili: 再接続バックオフ ---
    const bilibili = require(path.join(projectDir, "src", "scrapers", "bilibili-live.js"));
    const { reconnectDelayMs, RECONNECT_DELAYS_MS } = bilibili._test;
    ok("bilibili 再接続間隔は 5→15→30→60→120→240→300 秒",
      JSON.stringify(RECONNECT_DELAYS_MS) === JSON.stringify([5, 15, 30, 60, 120, 240, 300].map((s) => s * 1000)),
      JSON.stringify(RECONNECT_DELAYS_MS));
    ok("bilibili 初回失敗は 5 秒後", reconnectDelayMs(1) === 5000);
    ok("bilibili 失敗が続くほど間隔が伸びる",
      reconnectDelayMs(2) === 15000 && reconnectDelayMs(4) === 60000 && reconnectDelayMs(7) === 300000);
    ok("bilibili 上限は 300 秒で頭打ち（毎分 1 本以下の試行に収まる）",
      reconnectDelayMs(8) === 300000 && reconnectDelayMs(100) === 300000);
    ok("bilibili 不正な失敗回数でも最小間隔を返す",
      reconnectDelayMs(0) === 5000 && reconnectDelayMs(-3) === 5000);

    const bilibiliSrc = fs.readFileSync(path.join(projectDir, "src", "scrapers", "bilibili-live.js"), "utf8");
    ok("bilibili は KeepLiveWS（100ms 再接続）を使わない",
      !/KeepLiveWS\s*\(/.test(bilibiliSrc) && /new LiveWS\(/.test(bilibiliSrc));
    ok("bilibili は heartbeat 監視（45 秒）を自前で持つ",
      bilibili._test.HEARTBEAT_TIMEOUT_MS === 45000 && /live\.on\('heartbeat'/.test(bilibiliSrc));
    ok("bilibili 再接続時に配信状態を確認する（切断中の開始を取りこぼさない）",
      /live\.on\('live'/.test(bilibiliSrc) && /fetchLiveStatus\(roomId\)/.test(bilibiliSrc));

    // --- twitch: エラー時バックオフ（正常時は 2 秒のまま） ---
    const twitch = require(path.join(projectDir, "src", "scrapers", "twitch.js"));
    const { pollDelayMs } = twitch._test;
    ok("twitch 正常時は間隔そのまま（2 秒）", pollDelayMs(2000, 0) === 2000);
    ok("twitch 連続失敗で間隔が倍々に伸びる",
      pollDelayMs(2000, 1) === 4000 && pollDelayMs(2000, 2) === 8000 && pollDelayMs(2000, 4) === 32000);
    ok("twitch バックオフ上限は 60 秒",
      pollDelayMs(2000, 5) === 60000 && pollDelayMs(2000, 50) === 60000);

    // --- 共有 keep-alive エージェント ---
    const { httpsAgent, httpAgent, AGENT_OPTIONS } = require(path.join(projectDir, "src", "core", "http-agent.js"));
    ok("keep-alive が有効", AGENT_OPTIONS.keepAlive === true
      && httpsAgent.keepAlive === true && httpAgent.keepAlive === true);
    ok("同時接続数に上限がある（暴走時の接続増殖防止）",
      Number.isInteger(AGENT_OPTIONS.maxSockets) && AGENT_OPTIONS.maxSockets > 0 && AGENT_OPTIONS.maxSockets <= 8,
      String(AGENT_OPTIONS.maxSockets));

    // --- 各ポーラーが共有エージェントを使っている ---
    for (const [label, file] of [
      ["twitch", "src/scrapers/twitch.js"],
      ["twitcasting", "src/scrapers/twitcasting.js"],
      ["bilibili", "src/scrapers/bilibili-live.js"],
    ]) {
      const src = fs.readFileSync(path.join(projectDir, file), "utf8");
      ok(`${label} が共有 httpsAgent を使う`,
        /require\(['"]\.\.\/core\/http-agent['"]\)/.test(src) && /httpsAgent/.test(src));
    }

    // twitcasting の既存 API バックオフを壊していない
    const tc = require(path.join(projectDir, "src", "scrapers", "twitcasting.js"));
    ok("twitcasting の既存バックオフが残っている",
      typeof tc._test.apiBackoffDelayMs === "function"
      && tc._test.apiBackoffDelayMs(0, 1) === 10000
      && tc._test.apiBackoffDelayMs(0, 100) === 5 * 60 * 1000);
  },
};
