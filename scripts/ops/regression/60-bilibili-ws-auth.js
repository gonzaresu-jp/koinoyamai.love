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
          return { data: { code: 0, data: { live_status: liveStatus } } };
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

    // --- API エラー応答・不正な host_list（PR #367 レビュー B1 / B2） ---
    // 風控時は HTTP 200 のまま code が非 0 で返る。状態不明として扱い、
    // オフラインへ反転（→ 復帰時に重複通知）させないこと。
    for (const [label, bad] of [
      ["code=-412", { code: -412, data: null }],
      ["code=-352", { code: -352, data: null }],
      ["code=-509 で live_status あり", { code: -509, data: { live_status: 0 } }],
      ["live_status 欠落", { code: 0, data: {} }],
      ["data が null", { code: 0, data: null }],
      ["空の本文", ""],
    ]) {
      await withWatcher(ctx, async (w, check) => {
        w.roomInfo = LIVE;
        w.fire(10000);
        await w.flush();
        w.roomInfo = bad;
        const delays = [];
        // 60 → 120 → 240 → 300 秒（上限）と伸びること
        for (const ms of [60000, 60000, 120000, 240000, 300000]) {
          delays.push(w.fire(ms));
          await w.flush();
        }
        check(`bilibili API エラー（${label}）が続くとフォールバック間隔が上限 5 分まで伸びる`,
          delays.every(Boolean) && w.has(300000), JSON.stringify(delays));
        w.roomInfo = LIVE;
        if (!w.fire(300000)) w.fire(60000); // 間隔が伸びていなくても復帰後の挙動を検査する
        await w.flush();
        check(`bilibili 配信中の API エラー（${label}）から復帰しても重複通知しない`,
          w.liveStarts === 0, String(w.liveStarts));
        check(`bilibili API エラー（${label}）から復帰したら 60 秒間隔に戻る`, w.has(60000));
        // 状態が生きていること: 実際の終了 → 開始は通知する
        w.roomInfo = OFFLINE;
        w.fire(60000);
        await w.flush();
        w.roomInfo = LIVE;
        w.fire(60000);
        await w.flush();
        check(`bilibili API エラー（${label}）復帰後の新しい配信は通知する`, w.liveStarts === 1, String(w.liveStarts));
      });
    }

    await withWatcher(ctx, async (w, check) => {
      w.roomInfo = { code: -412, data: null };
      w.fire(10000);
      await w.flush();
      w.roomInfo = LIVE;
      w.fire(60000);
      await w.flush();
      check("bilibili 起動直後の API エラーを初回同期とみなさない（既に配信中なら通知しない）",
        w.liveStarts === 0, String(w.liveStarts));
    });

    // WS 接続直後の同期が API エラーになったら、接続中でもポーリングで同期し直す
    await withWatcher(ctx, async (w, check) => {
      w.roomInfo = LIVE;
      w.fire(10000);
      await w.flush();
      w.danmu = GOOD_DANMU;
      w.roomInfo = { code: -412, data: null };
      w.fire(5000);
      await w.flush();
      w.instances[0].emit("live");
      await w.flush();
      // 切断中に配信が終わっていた
      w.roomInfo = OFFLINE;
      w.fire(60000);
      await w.flush();
      check("bilibili 接続直後の同期失敗後は復旧を通知する", w.recoveries === 1, String(w.recoveries));
      const calls = w.roomInfoCalls;
      w.fire(60000);
      await w.flush();
      check("bilibili 同期し直せたら接続中のポーリングを止める", w.roomInfoCalls === calls);
      w.instances[0].emit("LIVE");
      check("bilibili 接続直後の同期に失敗しても次の LIVE を取りこぼさない", w.liveStarts === 1, String(w.liveStarts));
    });

    // 不正な host_list では WS を作らず、例外を漏らさずに再接続を予約する
    for (const [label, hostList] of [
      ["空要素", [{}]],
      ["null 要素", [null]],
      ["配列でない", { host: "example.chat.bilibili.com", wss_port: 443 }],
      ["空文字の host", [{ host: "", wss_port: 443 }]],
      ["wss_port 欠落", [{ host: "example.chat.bilibili.com" }]],
      ["wss_port が 0", [{ host: "example.chat.bilibili.com", wss_port: 0 }]],
    ]) {
      await withWatcher(ctx, async (w, check) => {
        w.danmu = { code: 0, data: { host_list: hostList, token: "test-token" } };
        w.fire(5000);
        await w.flush();
        check(`bilibili host_list 不正（${label}）で WS を作らず次の再接続を予約する`,
          w.instances.length === 0 && w.has(15000) && w.unhandled.length === 0,
          `ws=${w.instances.length} unhandled=${w.unhandled.join(",")}`);
      });
    }

    await withWatcher(ctx, async (w, check) => {
      w.danmu = { code: 0, data: { host_list: [{}, GOOD_DANMU.data.host_list[0]], token: "test-token" } };
      w.fire(5000);
      await w.flush();
      check("bilibili host_list の一部だけ不正なら正常な host へ接続する",
        w.instances.length === 1 && w.instances[0].options.address === "wss://example.chat.bilibili.com:443/sub");
    });

    // LiveWS のコンストラクタが同期例外を投げても worker を落とさない
    await withWatcher(ctx, async (w, check) => {
      w.danmu = GOOD_DANMU;
      w.constructorError = new Error("Invalid URL");
      w.fire(5000);
      await w.flush();
      check("bilibili LiveWS 生成の例外が未捕捉にならない", w.unhandled.length === 0, w.unhandled.join(","));
      check("bilibili LiveWS 生成に失敗しても再接続を予約する", w.has(15000));
      check("bilibili LiveWS 生成失敗を含めエラー通知は 1 回だけ", w.errors.length === 1, String(w.errors.length));
      w.constructorError = null;
      w.fire(15000);
      await w.flush();
      check("bilibili LiveWS 生成失敗の次の再試行で接続できる", w.instances.length === 1, String(w.instances.length));
    });
  },
};

const LIVE = { code: 0, data: { live_status: 1 } };
const OFFLINE = { code: 0, data: { live_status: 0 } };
const GOOD_DANMU = { code: 0, data: {
  host_list: [{ host: "example.chat.bilibili.com", wss_port: 443 }],
  token: "test-token",
} };

// LiveWS / axios / setTimeout を差し替えて監視を 1 つ起動し、scenario を実行する。
// 開始時点では getDanmuInfo が拒否され、5 秒後の再接続と 10 秒後の
// フォールバックポーリングが予約された状態になっている。
async function withWatcher({ ok, projectDir }, scenario) {
  const { EventEmitter } = require("events");
  const axios = require("axios");
  const liveWsPath = require.resolve("bilibili-live-ws", { paths: [projectDir] });
  const bilibiliPath = require.resolve(path.join(projectDir, "src", "scrapers", "bilibili-live.js"));
  const timers = [];
  const checks = [];
  const w = {
    roomInfo: OFFLINE,
    danmu: { code: -352, data: null },
    constructorError: null,
    instances: [], errors: [], unhandled: [],
    liveStarts: 0, recoveries: 0, roomInfoCalls: 0,
    flush: async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); },
    has: (ms) => timers.some((t) => t.ms === ms),
    fire: (ms) => {
      const idx = timers.findIndex((t) => t.ms === ms);
      if (idx < 0) return false;
      timers.splice(idx, 1)[0].cb();
      return true;
    },
  };
  class FakeLiveWS extends EventEmitter {
    constructor(roomId, options) {
      super();
      if (w.constructorError) throw w.constructorError;
      this.options = options;
      w.instances.push(this);
    }
    close() { this.emit("close"); }
  }
  const saved = {
    liveWsCache: require.cache[liveWsPath],
    bilibiliCache: require.cache[bilibiliPath],
    axiosGet: axios.get,
    setTimeout: global.setTimeout,
    log: console.log, error: console.error, warn: console.warn,
  };
  const onUnhandled = (e) => { w.unhandled.push(e?.message || String(e)); };
  process.on("unhandledRejection", onUnhandled);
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
      if (u.includes("/x/frontend/finger/spi")) return { data: { code: 0, data: { b_3: "test-buvid3" } } };
      if (u.includes("getDanmuInfo")) return { data: w.danmu };
      w.roomInfoCalls++;
      return { data: w.roomInfo };
    };
    require.cache[liveWsPath] = { id: liveWsPath, filename: liveWsPath, loaded: true, exports: { LiveWS: FakeLiveWS } };
    delete require.cache[bilibiliPath];
    require(bilibiliPath).startBilibiliWatcher({
      roomId: 789,
      onLiveStart: () => { w.liveStarts++; },
      onError: (msg) => { w.errors.push(msg); },
      onRecovery: () => { w.recoveries++; },
    });
    await w.flush();
    await scenario(w, (...c) => checks.push(c));
    await w.flush();
  } finally {
    process.removeListener("unhandledRejection", onUnhandled);
    console.log = saved.log; console.error = saved.error; console.warn = saved.warn;
    global.setTimeout = saved.setTimeout;
    axios.get = saved.axiosGet;
    if (saved.liveWsCache) require.cache[liveWsPath] = saved.liveWsCache; else delete require.cache[liveWsPath];
    if (saved.bilibiliCache) require.cache[bilibiliPath] = saved.bilibiliCache; else delete require.cache[bilibiliPath];
  }
  for (const [name, cond, detail] of checks) ok(name, cond, detail);
}
