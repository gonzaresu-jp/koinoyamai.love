"use strict";
// 回帰テスト [24] 通知遅延の計測（元時刻 → 送信。docs/EVALUATION-CRITERIA.md 3.1）
const fs = require("fs");
const path = require("path");

module.exports = {
  id: 24,
  async run(ctx) {
    const { ok, request, sleep, projectDir, DB_NAME, TOKEN, HMAC_SECRET } = ctx;
    const sqlite3 = require(path.join(projectDir, "services", "sqlite-compat.js")).verbose();
    const sdb = new sqlite3.Database(path.join(projectDir, DB_NAME));
    const dbAll = (sql, params = []) => ctx.dbAll(sdb, sql, params);
    const nl = require(path.join(projectDir, "services", "notify-latency.js"));
    const sign = require(path.join(projectDir, "src", "core", "notify-sign.js")).signNotifyPayload;
    console.log("[24] 通知遅延の計測");

    // --- 純粋関数 ---
    ok("sourceAt: ISO / epoch ミリ秒 / epoch 秒 / 文字列の数字を読める",
      nl.parseSourceAt("2026-12-01T00:00:00Z") === Date.UTC(2026, 11, 1)
      && nl.parseSourceAt(1796083200000) === 1796083200000
      && nl.parseSourceAt(1796083200) === 1796083200000
      && nl.parseSourceAt("1796083200") === 1796083200000
      && nl.parseSourceAt("abc") === null && nl.parseSourceAt(null) === null && nl.parseSourceAt({}) === null);
    const tMs = Date.UTC(2026, 11, 1, 3, 4, 5, 678);
    const sf = ((BigInt(tMs) - 1288834974657n) << 22n) | 12345n;
    ok("X の snowflake ID から投稿時刻を出す", nl.snowflakeMs(String(sf)) === tMs && nl.snowflakeMs("abc") === null && nl.snowflakeMs("123") === null);
    ok("p95 は nearest-rank", nl.percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20], 95) === 19 && nl.percentile([], 95) === null);
    ok("評価の段階表（X: 1分/2分/3分/6分）",
      nl.scoreOf("twitter:post", 60) === 5 && nl.scoreOf("twitter:post", 61) === 4 && nl.scoreOf("twitter:post", 180) === 3
      && nl.scoreOf("twitter:post", 300) === 2 && nl.scoreOf("twitter:post", 400) === 1 && nl.scoreOf("youtube:video", 10) === null);

    // record の拒否条件（DB には触らない: 拒否されたら db.run は呼ばれない）
    const fakeDb = { run() { throw new Error("呼ばれてはいけない"); } };
    const now = Date.now();
    ok("知らないプラットフォーム・種類は記録しない",
      nl.record(fakeDb, { platform: "bilibili", kind: "post", sourceAt: now - 1000, receivedMs: now, sentMs: now }) === false
      && nl.record(fakeDb, { platform: "twitter", kind: "repost", sourceAt: now - 1000, receivedMs: now, sentMs: now }) === false);
    ok("元時刻が 24 時間より前・大きく未来・不正なら記録しない",
      nl.record(fakeDb, { platform: "twitter", kind: "post", sourceAt: now - 25 * 3600e3, receivedMs: now, sentMs: now }) === false
      && nl.record(fakeDb, { platform: "twitter", kind: "post", sourceAt: now + 10 * 60e3, receivedMs: now, sentMs: now }) === false
      && nl.record(fakeDb, { platform: "twitter", kind: "post", sourceAt: "x", receivedMs: now, sentMs: now }) === false);

    // --- /api/notify 経由（test env は DISABLE_NOTIFICATIONS で送信は抑制されるが計測は記録する） ---
    const post = (payload) => {
      const bodyStr = JSON.stringify(payload);
      const s = sign(HMAC_SECRET, bodyStr);
      return request("POST", "/api/notify", {
        headers: { "x-notify-token": TOKEN, "x-notify-hmac": s.hmac, "x-notify-timestamp": s.timestamp },
        body: bodyStr,
      });
    };
    const before = (await dbAll("SELECT COUNT(*) AS n FROM notify_latency"))[0].n;
    const src = Date.now() - 90 * 1000;
    const r1 = await post({ type: "fanbox", settingKey: "fanbox", sourceAt: new Date(src).toISOString(), sourceKind: "post", data: { title: "遅延テスト", body: "b" } });
    const r2 = await post({ type: "fanbox", settingKey: "fanbox", data: { title: "遅延テスト（元時刻なし）", body: "b" } });
    const r3 = await post({ type: "fanbox", settingKey: "fanbox", sourceAt: "壊れた値", sourceKind: "post", data: { title: "遅延テスト（不正）", body: "b" } });
    ok("sourceAt があってもなくても・壊れていても通知は受理される", r1.status === 200 && r2.status === 200 && r3.status === 200, `${r1.status}/${r2.status}/${r3.status}`);
    await sleep(300);
    const rows = await dbAll("SELECT platform, kind, source_ms, received_ms, sent_ms FROM notify_latency ORDER BY id DESC LIMIT 5");
    const after = (await dbAll("SELECT COUNT(*) AS n FROM notify_latency"))[0].n;
    ok("元時刻つきの 1 件だけが記録される", after - before === 1, `diff=${after - before}`);
    const row = rows[0] || {};
    const lat = (row.sent_ms - row.source_ms) / 1000;
    ok("記録の中身（fanbox / post / 遅延 ≒ 90 秒）", row.platform === "fanbox" && row.kind === "post" && lat >= 89 && lat < 120 && row.received_ms <= row.sent_ms, JSON.stringify(row));
    // 同じ配信・投稿（同じ元時刻）の再送は 2 件目を記録しない（スクレイパー再起動時の外れ値対策）
    const r4 = await post({ type: "fanbox", settingKey: "fanbox", sourceAt: new Date(src).toISOString(), sourceKind: "post", data: { title: "遅延テスト（再送）", body: "b2" } });
    await sleep(300);
    const after2 = (await dbAll("SELECT COUNT(*) AS n FROM notify_latency"))[0].n;
    ok("同じ元時刻の再送は記録しない", r4.status === 200 && after2 === after, `status=${r4.status} diff=${after2 - after}`);

    const stats = await nl.getStats(sdb, { days: 1 });
    const fb = stats.items.find((x) => x.platform === "fanbox" && x.kind === "post");
    ok("集計: fanbox:post の p95 と評価（90 秒 → 5 点）", fb && fb.count >= 1 && fb.p95 >= 89 && fb.score === 5, JSON.stringify(fb));

    // --- 管理 API は認証必須 ---
    const adm = await request("GET", "/api/admin/notify-latency?days=7");
    ok("GET /api/admin/notify-latency は未認証で 401/403", adm.status === 401 || adm.status === 403, `got ${adm.status}`);

    // --- 4 つのスクレイパーが元時刻を送っている ---
    const missing = ["twitcasting", "youtube", "twitter", "fanbox"].filter((n) => {
      const src2 = fs.readFileSync(path.join(projectDir, "src", "scrapers", `${n}.js`), "utf8");
      return !/sourceAt\b/.test(src2) || !/sourceKind\b/.test(src2);
    });
    ok("スクレイパー 4 種が sourceAt / sourceKind を送る", missing.length === 0, missing.join(","));

    // --- 送信失敗率（3.3） ---
    const t = nl.tallyResults([{ result: "sent" }, { result: "sent" }, { result: "failed" }, { result: "gone" }, { result: "disabled" }, { result: "skipped" }, null]);
    ok("宛先ごとの結果を数える（disabled / skipped は数えない）", t.sent === 2 && t.failed === 1 && t.gone === 1, JSON.stringify(t));
    ok("失敗率の段階表（0.5% / 1% / 3% / 10% 未満で 5〜2 点）",
      nl.deliveryScore(0) === 5 && nl.deliveryScore(0.49) === 5 && nl.deliveryScore(0.5) === 4 && nl.deliveryScore(2.99) === 3
      && nl.deliveryScore(9.99) === 2 && nl.deliveryScore(10) === 1 && nl.deliveryScore(null) === null);
    const fake2 = { run() { throw new Error("呼ばれてはいけない"); } };
    ok("宛先が 0 件の通知は記録しない", nl.recordDelivery(fake2, { platform: "twitter", sentMs: Date.now(), web: { sent: 0 }, android: null }) === false);
    // 前後の差で見る（他の検査が先に記録していても結果がぶれないように）
    const dv0 = await nl.getDeliveryStats(sdb, { days: 1 });
    nl.recordDelivery(sdb, { platform: "twitter", sentMs: Date.now(), web: { sent: 97, failed: 1, gone: 5 }, android: { sent: 1, failed: 1, gone: 1 } });
    await sleep(200);
    const dv = await nl.getDeliveryStats(sdb, { days: 1 });
    const dSent = dv.total.sent - dv0.total.sent, dFailed = dv.total.failed - dv0.total.failed, dGone = dv.total.gone - dv0.total.gone;
    ok("送信結果を記録して集計できる（成功 98・失敗 2・無効 6）",
      dv.notifications - dv0.notifications === 1 && dSent === 98 && dFailed === 2 && dGone === 6
      && dv.web.sent - dv0.web.sent === 97 && dv.android.gone - dv0.android.gone === 1, JSON.stringify({ dSent, dFailed, dGone }));
    const only = await nl.getDeliveryStats({ all: (sql, params, cb) => cb(null, [{ notifications: 1, ws: 97, wf: 1, wg: 5, asent: 1, af: 1, ag: 1 }]) }, { days: 1 });
    ok("失敗率は gone を除いて計算する（2 / 100 = 2% → 3 点）", only.total.ratePct === 2 && only.total.score === 3, JSON.stringify(only.total));

    // 送信関数の結果の分類（実送信はしない: http(s) 以外の宛先は送らずに "skipped"）
    const notif = require(path.join(projectDir, "services", "notification.js"));
    const outcome = {};
    const sentFlag = await notif.sendPushNotification({ endpoint: "mai-desktop://regression" }, { title: "t" }, false, outcome);
    ok("送信関数が結果の分類を返す（戻り値は従来どおり）", sentFlag === false && outcome.result === "skipped", JSON.stringify(outcome));
    const notifySrc = fs.readFileSync(path.join(projectDir, "routes", "notify.js"), "utf8");
    ok("/api/notify の実送信経路が送信結果を記録する", /recordDelivery\(db,/.test(notifySrc) && /sendPushNotification\(subscription, transformedData, false, outcome\)/.test(notifySrc));

    sdb.close();
  },
};
