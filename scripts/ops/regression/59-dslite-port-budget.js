"use strict";

// 回帰テスト [59] NAT ポート枯渇対策
// bilibili-live-ws の KeepLiveWS が切断時に 100ms 間隔で再接続を繰り返し、
// 毎分約 2,000 回の TCP 試行でポート数に上限のある NAT の割り当てを
// 枯渇させた事故の再発防止。
// ネットワークへは出さない。LiveWS / axios を差し替えて状態遷移も検証する。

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

    // --- twitch: axios timeout 明示（無応答時にバックオフへ遷移できる） ---
    const twitchSrc = fs.readFileSync(path.join(projectDir, "src", "scrapers", "twitch.js"), "utf8");
    ok("twitch の axios 3 箇所に timeout: 10000 がある",
      (twitchSrc.match(/timeout: 10000/g) || []).length >= 3,
      String((twitchSrc.match(/timeout: 10000/g) || []).length));
    ok("twitch ポーリングタイマーに unref がある", /timer\.unref/.test(twitchSrc));
    ok("bilibili のタイマーに unref がある", /watchdog\.unref/.test(bilibiliSrc) && /timer\.unref/.test(bilibiliSrc));

    // --- twitcasting: private チェック失敗時も間引きが効く ---
    const tcSrc = fs.readFileSync(path.join(projectDir, "src", "scrapers", "twitcasting.js"), "utf8");
    ok("twitcasting は checkPrivateLive 失敗時も lastPrivateCheckAt を更新する（finally）",
      /finally \{[\s\S]{0,300}lastPrivateCheckAt\.set/.test(tcSrc));

    // --- bilibili: 状態遷移（モック LiveWS / axios） ---
    // 初回同期では通知せず、再接続時に配信中になっていたら onLiveStart を呼ぶ。
    // heartbeat 前に切断するフラッピングではバックオフが伸び、heartbeat 後は戻る。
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
        log: console.log, error: console.error,
      };
      const timers = []; // {cb, ms}
      const checks = []; // [名前, 条件, 詳細]
      let liveStatus = 0;
      let liveStarts = 0;
      const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
      const fireReconnect = () => {
        const idx = timers.findIndex((t) => ![45000, 10000, 60000].includes(t.ms));
        if (idx < 0) return null;
        const [t] = timers.splice(idx, 1);
        t.cb();
        return t.ms;
      };
      try {
        console.log = () => {}; console.error = () => {};
        global.setTimeout = (cb, ms) => { timers.push({ cb, ms }); return { unref() {} }; };
        axios.get = async (url) => {
          if (String(url).includes("/x/web-interface/nav")) {
            return { data: { code: -101, data: { wbi_img: {
              img_url: "https://i0.hdslb.com/bfs/wbi/0123456789abcdef0123456789abcdef.png",
              sub_url: "https://i0.hdslb.com/bfs/wbi/fedcba9876543210fedcba9876543210.png",
            } } } };
          }
          if (String(url).includes("/x/frontend/finger/spi")) {
            return { data: { code: 0, data: { b_3: "test-buvid3" } } };
          }
          if (String(url).includes("getDanmuInfo")) {
            return { data: { code: 0, data: {
              host_list: [{ host: "example.chat.bilibili.com", wss_port: 443 }],
              token: "test-token",
            } } };
          }
          return { data: { code: 0, data: { live_status: liveStatus } } };
        };
        require.cache[liveWsPath] = { id: liveWsPath, filename: liveWsPath, loaded: true, exports: { LiveWS: FakeLiveWS } };
        delete require.cache[bilibiliPath];
        const fresh = require(bilibiliPath);
        fresh.startBilibiliWatcher({ roomId: 123, onLiveStart: () => { liveStarts++; } });
        await flush(); // getDanmuInfo 取得後に LiveWS が作られる

        // 初回接続: 配信中でも通知しない（再起動時の重複通知防止）
        liveStatus = 1;
        instances[0].emit("live");
        await flush();
        checks.push(["bilibili 初回同期では配信中でも onLiveStart を呼ばない", liveStarts === 0, String(liveStarts)]);

        // オフラインへ遷移してから切断（heartbeat 前＝フラッピング扱い）
        instances[0].emit("PREPARING");
        instances[0].emit("close");
        checks.push(["bilibili 初回切断の再接続は 5 秒後", fireReconnect() === 5000]);
        await flush();
        checks.push(["bilibili 再接続で新しい LiveWS が作られる", instances.length === 2, String(instances.length)]);

        // 切断中に配信が始まっていたら、再接続時の同期で通知する
        instances[1].emit("live");
        await flush();
        checks.push(["bilibili 再接続時に配信中なら onLiveStart を呼ぶ", liveStarts === 1, String(liveStarts)]);

        // heartbeat 前に再び切断: failures がリセットされず 15 秒へ伸びる
        instances[1].emit("close");
        checks.push(["bilibili フラッピング時はバックオフが 15 秒へ伸びる", fireReconnect() === 15000]);
        await flush();

        // heartbeat まで維持できたらリセットされ、次回切断は 5 秒に戻る
        instances[2].emit("heartbeat");
        instances[2].emit("close");
        checks.push(["bilibili heartbeat 後はバックオフが 5 秒に戻る", fireReconnect() === 5000]);
        await flush();
      } finally {
        console.log = saved.log; console.error = saved.error;
        global.setTimeout = saved.setTimeout;
        axios.get = saved.axiosGet;
        if (saved.liveWsCache) require.cache[liveWsPath] = saved.liveWsCache; else delete require.cache[liveWsPath];
        if (saved.bilibiliCache) require.cache[bilibiliPath] = saved.bilibiliCache; else delete require.cache[bilibiliPath];
      }
      for (const [name, cond, detail] of checks) ok(name, cond, detail);
    }

    // twitcasting の既存 API バックオフを壊していない
    const tc = require(path.join(projectDir, "src", "scrapers", "twitcasting.js"));
    ok("twitcasting の既存バックオフが残っている",
      typeof tc._test.apiBackoffDelayMs === "function"
      && tc._test.apiBackoffDelayMs(0, 1) === 10000
      && tc._test.apiBackoffDelayMs(0, 100) === 5 * 60 * 1000);
  },
};
