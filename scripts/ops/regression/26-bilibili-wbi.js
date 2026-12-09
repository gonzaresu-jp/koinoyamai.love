"use strict";
// 回帰テスト [26] bilibili WBI 署名（-352 対策・src/scrapers/bilibili-wbi.js）
// ネットワーク無し・スタブクライアントで検証する。実 API の code=0 確認は
// 受け入れ時の手動実行で行う（docs/tasks/2026-12-01-bilibili-wbi.md）。
const crypto = require("crypto");
const path = require("path");

const NAV_URL = "https://api.bilibili.com/x/web-interface/nav";
const SPI_URL = "https://api.bilibili.com/x/frontend/finger/spi";
const FEED_URL = "https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space";

function navBody(keys) {
  return {
    code: 0,
    data: { wbi_img: { img_url: `https://i0.hdslb.com/bfs/wbi/${keys.img}.png`, sub_url: `https://i0.hdslb.com/bfs/wbi/${keys.sub}.png` } }
  };
}

// nav は navBodies を順に返し、feed は handler(callIndex, params) の返り値を返すスタブ
function makeStubClient({ navBodies, feedHandler }) {
  const state = { navCalls: 0, feedCalls: 0, feedParams: [] };
  return {
    state,
    async get(url, opts) {
      if (url === NAV_URL) {
        const body = navBodies[Math.min(state.navCalls, navBodies.length - 1)];
        state.navCalls++;
        return { data: body };
      }
      if (url === SPI_URL) {
        return { data: { code: 0, data: { b_3: "stub-buvid3" } } };
      }
      if (url === FEED_URL) {
        const res = feedHandler(state.feedCalls, opts.params);
        state.feedParams.push(opts.params);
        state.feedCalls++;
        return { data: res };
      }
      throw new Error("unexpected url: " + url);
    }
  };
}

function ridOf(params, mixinKey) {
  const keys = Object.keys(params).filter((k) => k !== "w_rid").sort();
  const query = keys.map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`).join("&");
  return crypto.createHash("md5").update(query + mixinKey).digest("hex");
}

module.exports = {
  id: 26,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    // src/scrapers/bilibili-wbi.js はネットワーク・DB 非依存（crypto のみ）なので
    // require しても副作用が無い。bilibili-dynamic.js は dotenv・状態ファイルの
    // 副作用があるため require しない（実経路は手動実行で確認）。
    const wbi = require(path.join(projectDir, "src", "scrapers", "bilibili-wbi.js"));
    console.log("[26] bilibili WBI 署名");

    // --- 純粋関数: mixin_key 生成 ---
    // 64 種類の識別可能文字を img/sub に割り当て、対応表による並べ替え結果を固定値でピン止め
    const raw64 = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ@%";
    ok("getMixinKey は対応表どおりに並べ替えて先頭32文字",
      wbi.getMixinKey(raw64.slice(0, 32), raw64.slice(32)) === "KLi2R8nwfOavW3JzrH5Nx9GjtseDcCFd",
      wbi.getMixinKey(raw64.slice(0, 32), raw64.slice(32)));
    ok("getMixinKey は常に32文字", wbi.getMixinKey("a".repeat(30), "b".repeat(30)).length === 32);
    ok("extractKeyFromImgUrl はファイル名（拡張子なし）を抽出",
      wbi.extractKeyFromImgUrl("https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png") === "7cd084941338484aae1ad9425b84077c");
    ok("extractKeyFromImgUrl 拡張子なし・null は null",
      wbi.extractKeyFromImgUrl("https://example.com/noext") === null && wbi.extractKeyFromImgUrl(null) === null);

    // --- 純粋関数: 署名 ---
    const MK = "0123456789abcdef0123456789abcdef";
    const signed = wbi.signWbiParams({ host_mid: "1900434152", foo: "a!'()*b" }, MK);
    ok("signWbiParams 値から !'()* を除去", signed.foo === "ab", JSON.stringify(signed.foo));
    ok("signWbiParams wts（現在時刻・秒）を付与",
      /^\d{10}$/.test(signed.wts) && Math.abs(Number(signed.wts) - Math.floor(Date.now() / 1000)) < 5);
    ok("signWbiParams w_rid = md5(キー順ソートの k=v&.. + mixinKey)",
      signed.w_rid === ridOf(signed, MK), `${signed.w_rid} vs ${ridOf(signed, MK)}`);
    ok("signWbiParams w_rid は32桁hex", /^[0-9a-f]{32}$/.test(signed.w_rid));

    // --- wbiSignedGet: 成功時（キーはメモリキャッシュ） ---
    wbi.invalidateWbiKeys();
    const keysA = { img: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", sub: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" };
    const okClient = makeStubClient({
      navBodies: [navBody(keysA)],
      feedHandler: () => ({ code: 0, data: { items: [{ id_str: "1" }] } })
    });
    const r1 = await wbi.wbiSignedGet(okClient, FEED_URL, { host_mid: "1900434152" });
    ok("wbiSignedGet code=0 の items を返す", r1.data.code === 0 && Array.isArray(r1.data.data.items));
    ok("wbiSignedGet 成功時は nav 1 回だけ", okClient.state.navCalls === 1, `nav=${okClient.state.navCalls}`);
    ok("wbiSignedGet 署名は nav の img/sub から導いた mixinKey に一致",
      okClient.state.feedParams[0].w_rid === ridOf(okClient.state.feedParams[0], wbi.getMixinKey(keysA.img, keysA.sub)));
    const r2 = await wbi.wbiSignedGet(okClient, FEED_URL, { host_mid: "1900434152" });
    ok("wbiSignedGet キーはメモリキャッシュ（2 回目も nav を呼ばない）",
      okClient.state.navCalls === 1 && r2.data.code === 0);

    // --- wbiSignedGet: -352 のときキー再取得して 1 回だけリトライ ---
    wbi.invalidateWbiKeys();
    const keysB = { img: "cccccccccccccccccccccccccccccccc", sub: "dddddddddddddddddddddddddddddddd" };
    const retryClient = makeStubClient({
      navBodies: [navBody(keysA), navBody(keysB)],
      feedHandler: (i) => (i === 0 ? { code: -352, message: "風控" } : { code: 0, data: { items: [{ id_str: "9" }] } })
    });
    const r3 = await wbi.wbiSignedGet(retryClient, FEED_URL, { host_mid: "1900434152" });
    ok("wbiSignedGet -352 後のリトライで code=0 を返す", r3.data.code === 0 && r3.data.data.items[0].id_str === "9");
    ok("wbiSignedGet -352 時は nav を呼び直す（計2回）", retryClient.state.navCalls === 2, `nav=${retryClient.state.navCalls}`);
    ok("wbiSignedGet リトライは新しいキーで再署名（1 回目=旧キー / 2 回目=新キー）",
      retryClient.state.feedParams[0].w_rid === ridOf(retryClient.state.feedParams[0], wbi.getMixinKey(keysA.img, keysA.sub))
        && retryClient.state.feedParams[1].w_rid === ridOf(retryClient.state.feedParams[1], wbi.getMixinKey(keysB.img, keysB.sub)));

    // --- wbiSignedGet: -352 が続く場合は 1 回だけ（以降は既存バックオフに任せる） ---
    wbi.invalidateWbiKeys();
    const stuckClient = makeStubClient({
      navBodies: [navBody(keysA), navBody(keysB)],
      feedHandler: () => ({ code: -352, message: "風控" })
    });
    const r4 = await wbi.wbiSignedGet(stuckClient, FEED_URL, { host_mid: "1900434152" });
    ok("wbiSignedGet -352 が続くときもリトライは 1 回だけ（feed 計2回・nav 計2回）",
      stuckClient.state.feedCalls === 2 && stuckClient.state.navCalls === 2 && r4.data.code === -352,
      `feed=${stuckClient.state.feedCalls} nav=${stuckClient.state.navCalls}`);

    // --- wbiSignedGet: -352 以外のエラーコードではリトライしない ---
    wbi.invalidateWbiKeys();
    const otherErrClient = makeStubClient({
      navBodies: [navBody(keysA)],
      feedHandler: () => ({ code: -400, message: "bad request" })
    });
    const r5 = await wbi.wbiSignedGet(otherErrClient, FEED_URL, { host_mid: "1900434152" });
    ok("wbiSignedGet -352 以外のコードではリトライしない",
      r5.data.code === -400 && otherErrClient.state.feedCalls === 1 && otherErrClient.state.navCalls === 1);

    // --- fetchWbiKeys: 未ログイン（code=-101）でも wbi_img があれば取得できる ---
    // 実測（2026-12-01）: nav は未ログインで code=-101 を返すが wbi_img は常に含まれる。
    // 成否は code でなく wbi_img の有無で判定する。
    wbi.invalidateWbiKeys();
    const anonClient = makeStubClient({
      navBodies: [{ code: -101, message: "账号未登录", data: navBody(keysA).data }],
      feedHandler: () => ({ code: 0, data: { items: [{ id_str: "1" }] } })
    });
    const r6 = await wbi.wbiSignedGet(anonClient, FEED_URL, { host_mid: "1900434152" });
    ok("fetchWbiKeys code=-101 でも wbi_img があればキー取得できる",
      r6.data.code === 0 && anonClient.state.navCalls === 1, `code=${r6.data.code}`);
    ok("fetchWbiKeys 未ログインnavのキーで署名している",
      anonClient.state.feedParams[0].w_rid === ridOf(anonClient.state.feedParams[0], wbi.getMixinKey(keysA.img, keysA.sub)));

    // --- fetchWbiKeys: wbi_img が無いときはエラー（バックオフに乗る） ---
    wbi.invalidateWbiKeys();
    const noImgClient = makeStubClient({
      navBodies: [{ code: 0, data: {} }],
      feedHandler: () => ({ code: 0 })
    });
    let navErr = null;
    try { await wbi.wbiSignedGet(noImgClient, FEED_URL, { host_mid: "1900434152" }); } catch (e) { navErr = e; }
    ok("fetchWbiKeys wbi_img 無しはエラー（メッセージに code を含む）",
      !!navErr && /no wbi keys \(code=0\)/.test(navErr.message), navErr && navErr.message);

    // --- getMixinKeyCached: TTL 内は再取得せず、TTL 超過で先行リフレッシュ ---
    wbi.invalidateWbiKeys();
    const ttlClient = makeStubClient({
      navBodies: [navBody(keysA), navBody(keysB)],
      feedHandler: () => ({ code: 0, data: { items: [] } })
    });
    const realNow = Date.now;
    try {
      await wbi.wbiSignedGet(ttlClient, FEED_URL, { host_mid: "1900434152" });
      ok("TTL 初回は nav からキーを取得する", ttlClient.state.navCalls === 1, `nav=${ttlClient.state.navCalls}`);
      Date.now = () => realNow() + wbi.KEY_TTL_MS - 60000;
      await wbi.wbiSignedGet(ttlClient, FEED_URL, { host_mid: "1900434152" });
      ok("TTL 内はキーを再取得しない", ttlClient.state.navCalls === 1, `nav=${ttlClient.state.navCalls}`);
      Date.now = () => realNow() + wbi.KEY_TTL_MS + 60000;
      await wbi.wbiSignedGet(ttlClient, FEED_URL, { host_mid: "1900434152" });
      ok("TTL 超過でキーを先行リフレッシュする", ttlClient.state.navCalls === 2, `nav=${ttlClient.state.navCalls}`);
    } finally {
      Date.now = realNow;
    }

    // --- fetchBuvid3 ---
    const spiClient = makeStubClient({ navBodies: [], feedHandler: () => ({ code: 0 }) });
    const b3 = await wbi.fetchBuvid3(spiClient);
    ok("fetchBuvid3 finger/spi の b_3 を返す", b3 === "stub-buvid3", String(b3));
    const spiErrClient = makeStubClient({ navBodies: [], feedHandler: () => ({ code: 0 }) });
    spiErrClient.get = async () => ({ data: { code: -50, message: "err" } });
    let spiErr = null;
    try { await wbi.fetchBuvid3(spiErrClient); } catch (e) { spiErr = e; }
    ok("fetchBuvid3 code!==0 はエラー", !!spiErr && /code=-50/.test(spiErr.message), spiErr && spiErr.message);

    // --- 後始末（モジュール状態を他セクションに残さない） ---
    wbi.invalidateWbiKeys();
  }
};
