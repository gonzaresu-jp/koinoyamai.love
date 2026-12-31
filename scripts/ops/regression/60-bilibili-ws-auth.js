"use strict";

// 回帰テスト [60] Bilibili 弾幕 WS 認証とフォールバックポーリング
// 認証なし WS 接続は welcome を返さず即切断され、getDanmuInfo も
// WBI 署名なしでは風控（code=-352）で弾かれる（2026-12-31 実測）。
// 署名付きで取得した host / token / buvid で接続することと、
// WS 切断中は 60 秒間隔のフォールバックで配信開始を検知することを検証する。
// ネットワークへは出さない。LiveWS / axios を差し替える。

const fs = require("fs");
const path = require("path");

module.exports = {
  id: 60,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    const bilibili = require(path.join(projectDir, "src", "scrapers", "bilibili-live.js"));
    const { fallbackPollDelayMs, FALLBACK_POLL_INTERVAL_MS, FALLBACK_POLL_MAX_MS } = bilibili._test;

    ok("bilibili フォールバック間隔は 60 秒", FALLBACK_POLL_INTERVAL_MS === 60000);
    ok("bilibili フォールバック成功時は通常間隔", fallbackPollDelayMs(0) === 60000);
    ok("bilibili フォールバック連続失敗で間隔が伸び上限 5 分",
      fallbackPollDelayMs(1) === 60000 && fallbackPollDelayMs(2) === 120000
      && fallbackPollDelayMs(3) === 240000 && fallbackPollDelayMs(10) === FALLBACK_POLL_MAX_MS
      && FALLBACK_POLL_MAX_MS === 300000);

    const src = fs.readFileSync(path.join(projectDir, "src", "scrapers", "bilibili-live.js"), "utf8");
    ok("bilibili は getDanmuInfo を WBI 署名付きで取得する",
      /wbiSignedGet\(/.test(src) && /getDanmuInfo/.test(src));
    ok("bilibili は token / buvid を LiveWS に渡す",
      /key: danmu\.key/.test(src) && /buvid: danmu\.buvid/.test(src) && /address: danmu\.address/.test(src));
    ok("bilibili は認証なし接続へフォールバックしない（取得失敗時は再試行）",
      /failed to fetch danmu info/.test(src) && /scheduleReconnect\(\)/.test(src));

    // --- 状態遷移（モック LiveWS / axios） ---
    // シナリオ: getDanmuInfo が失敗し続ける間、フォールバックポーリングで
    // 初回同期（通知なし）→ 配信開始検知（通知）まで進むこと。
    // その後 WS が接続できたらポーリングはスキップされること。
    {
      const { EventEmitter } = require("events");
      const axios = require("axios");
      const liveWsPath = require.resolve("bilibili-live-ws", { paths: [projectDir] });
      const bilibiliPath = require.resolve(path.join(projectDir, "src", "scrapers", "bilibili-live.js"));
      const instances = [];
      class FakeLiveWS extends EventEmitter {
        constructor(roomId, options) { super(); this.roomId = roomId; this.options = options; instances.push(this); }
        close() { this.emit("close"); }
      }
      const saved = {
        liveWsCache: require.cache[liveWsPath],
        bilibiliCache: require.cache[bilibiliPath],
        axiosGet: axios.get,
        setTimeout: global.setTimeout,
        log: console.log, error: console.error, warn: console.warn,
      };
      const timers = [];
      const checks = [];
      let liveStatus = 0;
      let danmuOk = false;
      let liveStarts = 0;
      let roomInfoCalls = 0;
      const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
      const fireTimer = (ms) => {
        const idx = timers.findIndex((t) => t.ms === ms);
        if (idx < 0) return false;
        const [t] = timers.splice(idx, 1);
        t.cb();
        return true;
      };
      try {
        console.log = () => {}; console.error = () => {}; console.warn = () => {};
        global.setTimeout = (cb, ms) => { timers.push({ cb, ms }); return { unref() {} }; };
        axios.get = async (url) => {
          const u = String(url);
          if (u.includes("/x/web-interface/nav")) {
            return { data: { code: -101, data: { wbi_img: {
              img_url: "https://i0.hdslb.com/bfs/wbi/0123456789abcdef0123456789abcdef.png",
              sub_url: "https://i0.hdslb.com/bfs/wbi/fedcba9876543210fedcba9876543210.png",
            } } } };
          }
          if (u.includes("/x/frontend/finger/spi")) {
            return { data: { code: 0, data: { b_3: "test-buvid3" } } };
          }
          if (u.includes("getDanmuInfo")) {
            if (!danmuOk) return { data: { code: -352, message: "-352", data: null } };
            return { data: { code: 0, data: {
              host_list: [{ host: "example.chat.bilibili.com", wss_port: 443 }],
              token: "test-token",
            } } };
          }
          roomInfoCalls++;
          return { data: { data: { live_status: liveStatus } } };
        };
        require.cache[liveWsPath] = { id: liveWsPath, filename: liveWsPath, loaded: true, exports: { LiveWS: FakeLiveWS } };
        delete require.cache[bilibiliPath];
        const fresh = require(bilibiliPath);
        fresh.startBilibiliWatcher({ roomId: 456, onLiveStart: () => { liveStarts++; } });
        await flush();
        checks.push(["bilibili 認証情報取得に失敗したら WS を作らない", instances.length === 0, String(instances.length)]);

        // 最初のフォールバックポーリング（10 秒）: オフラインで初回同期、通知なし
        checks.push(["bilibili 最初のフォールバックが予約される", fireTimer(10000)]);
        await flush();
        checks.push(["bilibili フォールバック初回同期では通知しない", liveStarts === 0 && roomInfoCalls === 1,
          `starts=${liveStarts} calls=${roomInfoCalls}`]);

        // 次のポーリング（60 秒）で配信開始を検知して通知する
        liveStatus = 1;
        checks.push(["bilibili フォールバック次回は 60 秒後", fireTimer(60000)]);
        await flush();
        checks.push(["bilibili WS 切断中でも配信開始を検知して通知する", liveStarts === 1, String(liveStarts)]);

        // 配信中が続いても二重通知しない
        fireTimer(60000);
        await flush();
        checks.push(["bilibili フォールバックで二重通知しない", liveStarts === 1, String(liveStarts)]);

        // 認証が通るようになったら、再接続で host/token/buvid 付き LiveWS を作る
        danmuOk = true;
        checks.push(["bilibili 再接続タイマーが残っている", fireTimer(5000)]);
        await flush();
        checks.push(["bilibili 認証付きで LiveWS を作る",
          instances.length === 1
          && instances[0].options.address === "wss://example.chat.bilibili.com:443/sub"
          && instances[0].options.key === "test-token"
          && instances[0].options.buvid === "test-buvid3",
          JSON.stringify(instances[0] && instances[0].options)]);

        // WS 接続（welcome）後はフォールバックポーリングをスキップする
        instances[0].emit("live");
        await flush();
        const callsBefore = roomInfoCalls;
        fireTimer(60000);
        await flush();
        checks.push(["bilibili WS 接続中はフォールバックをスキップする",
          roomInfoCalls === callsBefore, `before=${callsBefore} after=${roomInfoCalls}`]);
      } finally {
        console.log = saved.log; console.error = saved.error; console.warn = saved.warn;
        global.setTimeout = saved.setTimeout;
        axios.get = saved.axiosGet;
        if (saved.liveWsCache) require.cache[liveWsPath] = saved.liveWsCache; else delete require.cache[liveWsPath];
        if (saved.bilibiliCache) require.cache[bilibiliPath] = saved.bilibiliCache; else delete require.cache[bilibiliPath];
      }
      for (const [name, cond, detail] of checks) ok(name, cond, detail);
    }
  },
};
