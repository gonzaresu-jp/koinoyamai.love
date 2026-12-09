/*****************************************************************
  bilibili WBI 署名モジュール（風控 -352 対策, 2026-12-01）
  - nav API から img_key / sub_key を取得して mixin_key を生成（メモリキャッシュ・TTL 1時間で先行リフレッシュ）
  - params に wts / w_rid を付与した署名済みリクエスト
  - レスポンス code=-352 のときはキーを再取得して 1 回だけリトライ
  - buvid3 取得ヘルパ（補完の要否判断・メモリ保持は呼び出し側）
  ※ Cookie の値は絶対にログへ出さないこと（AGENTS.md §3・§11）
*****************************************************************/

const crypto = require('crypto');

/* =========================================================
   mixin_key 生成用の文字位置対応表
========================================================= */

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27,
  43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37,
  48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25,
  54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52
];

/* =========================================================
   状態（署名キーのメモリキャッシュ・プロセス単位）
========================================================= */

const keyCache = {
  imgKey: null,
  subKey: null,
  mixinKey: null,
  fetchedAt: 0
};

// bilibili の WBI キーはローテーションされる。古いキーで署名したリクエストは
// 風控（-352）で弾かれやすい（2026-12-08〜09 に再発して実測）。取得から1時間
// 経ったキーは、-352 を待たずに先行して取り直す。
const KEY_TTL_MS = 60 * 60 * 1000;

/* =========================================================
   キー取得・mixin_key 生成
========================================================= */

// 例: https://i0.hdslb.com/bfs/wbi/<key>.png → <key>
function extractKeyFromImgUrl(url) {
  if (!url) return null;
  const m = String(url).match(/([^/?#]+)\.\w+$/);
  return m ? m[1] : null;
}

function getMixinKey(imgKey, subKey) {
  const raw = String(imgKey) + String(subKey);
  return MIXIN_KEY_ENC_TAB
    .map((i) => raw[i])
    .join('')
    .slice(0, 32);
}

async function fetchWbiKeys(client) {
  const res = await client.get('https://api.bilibili.com/x/web-interface/nav');
  const body = res.data || {};
  // nav は未ログインでも code=-101 を返すが wbi_img は常に含まれる（2026-12-01 実測）。
  // そのためキーの取得成否は code ではなく wbi_img の有無で判定する。
  const imgKey = extractKeyFromImgUrl(body.data?.wbi_img?.img_url);
  const subKey = extractKeyFromImgUrl(body.data?.wbi_img?.sub_url);
  if (!imgKey || !subKey) {
    throw new Error(`nav api gave no wbi keys (code=${body.code})`);
  }
  keyCache.imgKey = imgKey;
  keyCache.subKey = subKey;
  keyCache.mixinKey = getMixinKey(imgKey, subKey);
  keyCache.fetchedAt = Date.now();
  console.log('[bilibili-wbi] wbi keys refreshed (img/sub ファイル名から導出)');
  return keyCache.mixinKey;
}

async function getMixinKeyCached(client) {
  if (keyCache.mixinKey && Date.now() - keyCache.fetchedAt < KEY_TTL_MS) {
    return keyCache.mixinKey;
  }
  return fetchWbiKeys(client);
}

function invalidateWbiKeys() {
  keyCache.imgKey = null;
  keyCache.subKey = null;
  keyCache.mixinKey = null;
  keyCache.fetchedAt = 0;
}

/* =========================================================
   署名
========================================================= */

// params に wts を足し、キー順ソート・各値から !'()* を除去して
// k=v&... を作り、w_rid = md5(連結 + mixin_key) を付与して返す
function signWbiParams(params, mixinKey) {
  const merged = { ...params, wts: Math.floor(Date.now() / 1000) };
  const filtered = {};
  const query = Object.keys(merged)
    .sort()
    .map((k) => {
      const v = String(merged[k]).replace(/[!'()*]/g, '');
      filtered[k] = v;
      return `${encodeURIComponent(k)}=${encodeURIComponent(v)}`;
    })
    .join('&');
  filtered.w_rid = crypto
    .createHash('md5')
    .update(query + mixinKey)
    .digest('hex');
  return filtered;
}

/* =========================================================
   署名済み GET（-352 時にキー再取得して 1 回だけリトライ）
========================================================= */

async function wbiSignedGet(client, url, params) {
  let mixinKey = await getMixinKeyCached(client);
  let res = await client.get(url, { params: signWbiParams(params, mixinKey) });

  if (res.data?.code === -352) {
    console.log('[bilibili-wbi] code=-352. wbi keys を再取得して 1 回だけリトライします');
    invalidateWbiKeys();
    mixinKey = await fetchWbiKeys(client);
    res = await client.get(url, { params: signWbiParams(params, mixinKey) });
  }

  return res;
}

/* =========================================================
   buvid3 取得ヘルパ（finger/spi）
========================================================= */

async function fetchBuvid3(client) {
  const res = await client.get('https://api.bilibili.com/x/frontend/finger/spi');
  const body = res.data || {};
  if (body.code !== 0) {
    throw new Error(`finger/spi rejected code=${body.code}`);
  }
  const b3 = body.data?.b_3;
  return b3 ? String(b3) : null;
}

module.exports = {
  getMixinKey,
  signWbiParams,
  extractKeyFromImgUrl,
  fetchWbiKeys,
  getMixinKeyCached,
  invalidateWbiKeys,
  wbiSignedGet,
  fetchBuvid3,
  KEY_TTL_MS
};
