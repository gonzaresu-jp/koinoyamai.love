"use strict";
// 回帰テスト [48]（スクレイパー・通知の状態ファイル競合 #287 / PR #301）
// services/atomic-json.js と、それを使う状態更新（twitter seen.json / youtube sent_records.json /
// ytcommunity 状態 / ai-quota）を一時ファイル上で実際に動かして確認する。ネットワーク不要。
const fs = require("fs");
const os = require("os");
const path = require("path");

const tick = () => new Promise((r) => setImmediate(r));

// 計測中に発生した unhandledRejection を集める
async function captureUnhandled(fn) {
  const seen = [];
  const onRej = (reason) => seen.push(reason && reason.message ? reason.message : String(reason));
  process.on("unhandledRejection", onRej);
  try {
    await fn();
    for (let i = 0; i < 5; i++) await tick();
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    process.removeListener("unhandledRejection", onRej);
  }
  return seen;
}

function freshRequire(file) {
  delete require.cache[require.resolve(file)];
  return require(file);
}

module.exports = {
  id: 48,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[48] scraper state races (#287)");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "reg48-"));
    try {
      // ---- atomic-json ----
      const aj = require(path.join(projectDir, "services", "atomic-json.js"));
      const fileA = path.join(tmpDir, "a.json");

      let caught = null;
      const unhandled = await captureUnhandled(async () => {
        await aj.updateJson(fileA, () => { throw new Error("boom"); }).catch((e) => { caught = e.message; });
      });
      ok("updateJson: updater の例外は呼び出し側へ返る", caught === "boom");
      ok("updateJson: 失敗時に unhandledRejection を出さない", unhandled.length === 0, JSON.stringify(unhandled));

      await Promise.all(Array.from({ length: 25 }, () =>
        aj.updateJson(fileA, (cur) => ({ ...cur, n: (cur.n || 0) + 1 }))));
      ok("updateJson: 並行更新が直列化され加算が欠けない", aj.readJson(fileA).n === 25, JSON.stringify(aj.readJson(fileA)));

      aj.updateJson(fileA, (cur) => ({ ...cur, n: 100 })); // 待たずに読む
      ok("readJsonFresh: 先行する書込み完了後の内容を読む", (await aj.readJsonFresh(fileA)).n === 100);

      for (let i = 0; i < 20; i++) aj.writeJsonAtomic(fileA, { i });
      const leftovers = fs.readdirSync(tmpDir).filter((f) => f.endsWith(".tmp"));
      ok("writeJsonAtomic: 連続書込みで一時ファイルが残らない", leftovers.length === 0, leftovers.join(","));
      const ajSrc = fs.readFileSync(path.join(projectDir, "services", "atomic-json.js"), "utf8");
      ok("writeJsonAtomic: 一時ファイル名に連番と乱数を含む", /tmpSeq/.test(ajSrc) && /Math\.random\(\)/.test(ajSrc));

      // ---- twitter seen.json（アカウント単位の更新） ----
      const twitter = require(path.join(projectDir, "src", "scrapers", "twitter.js"))._test;
      const seenFile = path.join(tmpDir, "seen.json");
      fs.writeFileSync(seenFile, JSON.stringify({ accA: { ids: ["a1"], firstRun: false }, accB: { ids: [], firstRun: true } }));
      const staleA = await twitter.loadAccountSeen("accA", seenFile);
      // B が先に初回処理を終える
      await twitter.updateAccountSeen("accB", (cur) => ({ ...cur, ids: twitter.mergeSeenIds(["b2", "b1"], cur.ids), firstRun: false }), seenFile);
      // A は古い読込結果を持ったまま自分の分だけ更新する
      await twitter.updateAccountSeen("accA", (cur) => ({ ...cur, ids: twitter.mergeSeenIds(["a3", "a2"], cur.ids) }), seenFile);
      const seen = JSON.parse(fs.readFileSync(seenFile, "utf8"));
      ok("twitter: 他アカウントの firstRun を巻き戻さない", seen.accB.firstRun === false && seen.accB.ids.join() === "b2,b1", JSON.stringify(seen.accB));
      ok("twitter: ids は新着を先頭に保持する", seen.accA.ids.join() === "a3,a2,a1" && staleA.ids.join() === "a1", JSON.stringify(seen.accA));
      const many = Array.from({ length: 250 }, (_, i) => `n${i}`);
      ok("twitter: ids は新着側 200 件に切り詰める",
        twitter.mergeSeenIds(many, ["old"]).length === 200 && twitter.mergeSeenIds(many, ["old"])[0] === "n0");

      // ---- youtube sent_records.json（videoId 単位の差分更新） ----
      const yt = require(path.join(projectDir, "src", "scrapers", "youtube.js"));
      const sentFile = path.join(tmpDir, "sent_records.json");
      fs.writeFileSync(sentFile, JSON.stringify({ vid00000001: { plannedSent: true, plannedStart: "2026-12-20T10:00:00Z" } }));
      await Promise.all([
        yt.updateSentRecord("vid00000001", { liveSent: true, liveAt: "x" }, sentFile),
        yt.updateSentRecord("vid00000001", { newVideoSent: true }, sentFile),
        yt.updateSentRecord("vid00000002", { notifiedAt: "y" }, sentFile),
      ]);
      const rec1 = await yt.getSentRecord("vid00000001", sentFile);
      ok("youtube: 同一動画への並行更新でフラグが欠けない",
        rec1.plannedSent === true && rec1.liveSent === true && rec1.newVideoSent === true, JSON.stringify(rec1));
      ok("youtube: 差分更新が他経路の日時を古い値で上書きしない", rec1.plannedStart === "2026-12-20T10:00:00Z");
      yt.updateSentRecord("vid00000003", { liveSent: true }, sentFile); // 待たずに読む
      ok("youtube: 書込み直後の読込が更新後の記録を返す", (await yt.getSentRecord("vid00000003", sentFile)).liveSent === true);
      const ytSrc = fs.readFileSync(path.join(projectDir, "src", "scrapers", "youtube.js"), "utf8");
      ok("youtube: スナップショット全体の書き戻し（saveSentRecords）が残っていない", !/saveSentRecords\(/.test(ytSrc));
      ok("youtube: #296 のチャンネル検証ガードが残っている",
        /if \(!isMonitoredVideoItem\(item\)\)/.test(ytSrc) && /isMonitoredTopic\(req\.query\['hub\.topic'\]\)/.test(ytSrc));

      // ---- ytcommunity（状態移行・取得失敗・投稿ID正規化） ----
      const ytcMod = require(path.join(projectDir, "src", "scrapers", "ytcommunity.js"));
      const ytc = ytcMod._test;
      ok("ytcommunity: 投稿 ID からクエリを除く", ytc.normalizePostId("UgkxABC?lc=1#x") === "UgkxABC");
      const migrated = ytc.migrateState({ initialized: true, known: { "p1?lc=1": "t", p2: "t" } });
      ok("ytcommunity: 旧形式 {initialized, known} を legacy へ移行する",
        migrated.legacy && migrated.legacy.initialized === true && migrated.legacy.known.p1 && migrated.legacy.known.p2 &&
        !("known" in migrated) && migrated.handles && Object.keys(migrated.handles).length === 0, JSON.stringify(migrated));

      const stateFile = path.join(tmpDir, "community.json");
      fs.writeFileSync(stateFile, JSON.stringify({ initialized: true, known: { p1: "t", p2: "t" } }));
      const sent = [];
      ytc.configure({ filePath: stateFile, notifyFn: async (p) => { sent.push(p.data.url); } });
      ytc.resetStateCache();
      const posts = (ids) => async () => ids.map((id) => ({ postId: id, postUrl: `https://www.youtube.com/post/${id}`, content: id }));
      await ytcMod.pollAndNotify("@h1", { fetchPostsFn: posts(["p3", "p2?lc=9", "p1"]) });
      ok("ytcommunity: 移行後は旧 known を引き継ぎ新着だけ通知する",
        sent.length === 1 && sent[0].endsWith("/p3"), JSON.stringify(sent));

      sent.length = 0;
      fs.writeFileSync(stateFile, JSON.stringify({ handles: {} }));
      ytc.resetStateCache();
      let threw = false;
      await ytcMod.pollAndNotify("@h2", { fetchPostsFn: async () => { throw new Error("blocked"); } }).catch(() => { threw = true; });
      ok("ytcommunity: 取得失敗は例外として呼び出し側へ伝わる", threw);
      await ytcMod.pollAndNotify("@h2", { fetchPostsFn: posts([]) });
      await ytcMod.pollAndNotify("@h2", { fetchPostsFn: posts(["q2", "q1"]) });
      ok("ytcommunity: 0 件・失敗では初期化せず、初回取得分を通知しない", sent.length === 0, JSON.stringify(sent));
      await ytcMod.pollAndNotify("@h2", { fetchPostsFn: posts(["q3", "q2", "q1"]) });
      ok("ytcommunity: 初期化後は新着だけ通知する", sent.length === 1 && sent[0].endsWith("/q3"), JSON.stringify(sent));
      const ytcSrc = fs.readFileSync(path.join(projectDir, "src", "scrapers", "ytcommunity.js"), "utf8");
      ok("ytcommunity: fetchPosts が失敗時に空配列を返さない",
        !/fetchPosts error[\s\S]{0,80}return \[\];/.test(ytcSrc) && !/Blocked by login screen[\s\S]{0,40}return \[\];/.test(ytcSrc));
      ytc.resetStateCache();

      // ---- ai-quota（差分の加算マージ） ----
      const quotaFile = path.join(tmpDir, "ai_quota_state.json");
      fs.writeFileSync(quotaFile, JSON.stringify({ providers: { groq: { calls: 10, statuses: { 200: 10 } } } }));
      const prevEnv = process.env.AI_QUOTA_STATE_PATH;
      process.env.AI_QUOTA_STATE_PATH = quotaFile;
      const quotaPath = path.join(projectDir, "services", "ai-quota.js");
      let quota;
      try {
        quota = freshRequire(quotaPath);
      } finally {
        if (prevEnv === undefined) delete process.env.AI_QUOTA_STATE_PATH; else process.env.AI_QUOTA_STATE_PATH = prevEnv;
      }
      quota.record("groq", { status: 200 }, null);
      ok("ai-quota: 未保存の記録も read() に反映される", quota.read().providers.groq.calls === 11);
      // 別プロセスが同時に 5 回分を書き足した状況
      fs.writeFileSync(quotaFile, JSON.stringify({ providers: { groq: { calls: 15, statuses: { 200: 15 } } } }));
      const flushing = quota.flush();
      quota.record("groq", { status: 429 }, null); // 保存中の記録
      await flushing;
      await quota.flush();
      const q = JSON.parse(fs.readFileSync(quotaFile, "utf8")).providers.groq;
      ok("ai-quota: calls を巻き戻さず差分を加算する", q.calls === 17, JSON.stringify(q));
      ok("ai-quota: 保存中の記録が消えない", q.statuses["429"] === 1 && q.statuses["200"] === 16, JSON.stringify(q.statuses));
      // 他セクションが参照する通常パスのモジュールに戻す
      delete require.cache[require.resolve(quotaPath)];

      // ---- bilibili-dynamic / schedule-drift-monitor（静的確認） ----
      const bili = fs.readFileSync(path.join(projectDir, "src", "scrapers", "bilibili-dynamic.js"), "utf8");
      ok("bilibili-dynamic: DISABLE_NOTIFICATIONS 時は成功扱い（true）を返す",
        /notify suppressed \(DISABLE_NOTIFICATIONS\)[\s\S]{0,160}return true;/.test(bili));
      ok("bilibili-dynamic: 通知成功ごとに lastId を進めて保存する",
        /lastId = item\.id_str;\s*\n\s*saveState\(\);/.test(bili) && !/lastId = oldLastId/.test(bili));
      const drift = fs.readFileSync(path.join(projectDir, "src", "core", "schedule-drift-monitor.js"), "utf8");
      ok("schedule-drift-monitor: m.youtube.com を YouTube URL として扱う", /'m\.youtube\.com'/.test(drift));
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
  },
};

// 単体実行: node scripts/ops/regression/48-scraper-state-races.js
if (require.main === module) {
  let failed = 0;
  const ok = (name, cond, detail) => {
    if (cond) console.log(`  PASS ${name}`);
    else { failed++; console.error(`  FAIL ${name}${detail ? " — " + detail : ""}`); }
  };
  module.exports.run({ ok, projectDir: path.resolve(__dirname, "..", "..", "..") })
    .then(() => { console.log(failed ? `\n${failed} failed` : "\nall passed"); process.exit(failed ? 1 : 0); })
    .catch((e) => { console.error(e); process.exit(1); });
}
