"use strict";

/**
 * まいちゃんのお部屋（/mai-room/）の3Dデータの金庫
 *
 * - まいちゃんのデータは webui/ に置かない。開いた人ごとに、短い間だけ有効な鍵（部屋の鍵 = ticket）を作り、
 *   その鍵で暗号化し直して渡す。同じデータでも毎回ちがう中身になるので、保存した通信だけでは開けない。
 * - 部屋のデータ（webui/mai-room/models/*.bin）は静的配信のまま。戻す鍵だけをここから渡す。
 * - 置き場所（MAI_ROOM_VAULT、既定は <リポジトリ>/private/mai-room/）には、koinoyamai-web の
 *   `npm run build:site` が作る dist-vault/ の中身をそのまま置く。Git には入れない。
 * - ブラウザで見せる以上、見ている本人の端末では必ず元に戻る。取り出しを難しくする物で、完全には防げない。
 */

const fs = require("fs");
const path = require("path");
const { createCipheriv, createDecipheriv, randomBytes } = require("crypto");

const LIFE_MS = 3 * 60 * 1000; // 鍵の寿命
const MAX_READS = 2; // 1つの鍵で同じデータを受け取れる回数（通信のやり直しを1回だけ許す）
const MAX_TICKETS = 2000;

// AES-256-GCM。並びは [nonce 12][認証タグ 16][本体]。名前も認証に含めるので、壊れた物・入れ替わった物は開けずに例外になる
function seal(key, name, data) {
  const nonce = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, nonce).setAAD(Buffer.from(name));
  const body = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([nonce, c.getAuthTag(), body]);
}
function open(key, name, data) {
  const d = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(name)).setAuthTag(data.subarray(12, 28));
  return Buffer.concat([d.update(data.subarray(28)), d.final()]);
}

function createVault(dir, { now = Date.now, maxTickets = MAX_TICKETS } = {}) {
  const tickets = new Map();
  let shelf = null;
  let mark = "";
  let warned = "";

  // 置いてあるデータを読む。入れ替えられたら読み直す。無ければ null
  function load() {
    const file = path.join(dir, "vault.json");
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      shelf = null;
      mark = "";
      return null;
    }
    const seen = `${stat.mtimeMs}:${stat.size}`;
    if (shelf && seen === mark) return shelf;
    try {
      const v = JSON.parse(fs.readFileSync(file, "utf8"));
      const key = Buffer.from(v.key, "hex");
      const data = new Map(Object.entries(v.private).map(([name, f]) => [name, open(key, name, fs.readFileSync(path.join(dir, path.basename(f))))]));
      shelf = { data, room: { key: v.roomKey, files: v.room } };
      mark = seen;
    } catch (err) {
      // 差し替えの途中など。前のデータがあればそれを渡し続け、無ければ「準備中」にする。次の呼び出しで読み直す
      if (warned !== seen) console.error("[mai-room] データを読めません:", err.message);
      warned = seen;
    }
    return shelf;
  }

  function sweep() {
    const t = now();
    for (const [id, k] of tickets) if (k.until <= t) tickets.delete(id);
  }

  return {
    /** 入室。鍵と、データの呼び名を返す。データが無い時と、満員の時は null（入室中の人の鍵は消さない） */
    enter() {
      const s = load();
      if (!s) return null;
      sweep();
      if (tickets.size >= maxTickets) return null;
      const id = randomBytes(18).toString("base64url");
      const key = randomBytes(32);
      const names = Object.fromEntries([...s.data.keys()].map((n) => [n, randomBytes(9).toString("base64url")]));
      tickets.set(id, { key, until: now() + LIFE_MS, reads: new Map(), files: new Map(Object.entries(names).map(([n, a]) => [a, n])) });
      return { t: id, k: key.toString("hex"), p: names, r: s.room.key, f: s.room.files };
    },
    /** データを1つ、その鍵で暗号化して返す。期限切れ・回数超過・知らない名前は null */
    take(id, alias) {
      const k = typeof id === "string" ? tickets.get(id) : undefined;
      if (!k || k.until <= now()) return null;
      const name = k.files.get(alias);
      const reads = (k.reads.get(alias) || 0) + 1;
      const s = load();
      if (!name || reads > MAX_READS || !s || !s.data.has(name)) return null;
      k.reads.set(alias, reads);
      return seal(k.key, alias, s.data.get(name));
    },
  };
}

module.exports = { createVault, seal, open };
