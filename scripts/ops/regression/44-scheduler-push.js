"use strict";
// 回帰テスト [44]（スケジューラ・GIPT通知）
const fs = require("fs");
const path = require("path");

module.exports = {
  id: 44,
  async run(ctx) {
    const milestone = fs.readFileSync(path.join(ctx.projectDir, "src", "core", "milestone.js"), "utf8");
    const server = fs.readFileSync(path.join(ctx.projectDir, "server.js"), "utf8");
    const worker = fs.readFileSync(path.join(ctx.projectDir, "main.js"), "utf8");

    console.log("\n[44] scheduler / push regression");
    ctx.ok("MilestoneScheduler が VAPID 秘密鍵を検証して適用する",
      /vapidConfig\?\.vapidPrivateKey/.test(milestone) && /webpush\.setVapidDetails/.test(milestone));
    ctx.ok("初期の送信済み履歴を await してから起動する",
      /this\.sentMilestonesReady = this\.loadSentMilestones\(\)/.test(milestone) &&
      /await this\.sentMilestonesReady/.test(milestone));
    ctx.ok("intervalId を保持して重複タイマーを防ぐ",
      /this\.intervalId = setInterval/.test(milestone) && /if \(this\.intervalId\) return/.test(milestone));
    ctx.ok("履歴を送信前に success として記録しない",
      /'milestone', 'sending'/.test(milestone) && /UPDATE notifications SET status/.test(milestone) &&
      /status = 'success'/.test(milestone));
    ctx.ok("マイルストーン起動は server.js に一本化されている",
      /new MilestoneScheduler\(dbPath, ctx\.vapidConfig\)/.test(server) &&
      !/MilestoneScheduler/.test(worker));
    ctx.ok("GIPT 通知が共通の署名済み送信経路を使う",
      /const sent = await sendNotifyApi\(payload\)/.test(worker) &&
      !/gipt\.init\([\s\S]*?fetch\(notifyConfig\.apiUrl/.test(worker));
  },
};
