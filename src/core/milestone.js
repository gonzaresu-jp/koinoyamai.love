// milestone-scheduler.js
// 記念日通知を自動送信するスケジューラー

const sqlite3 = require('../../services/sqlite-compat').verbose();
const webpush = require('web-push');
const { publicHttpUrl } = require('../../lib/validate');
const { pushGuard } = require('../../lib/push-endpoint-guard');
const path = require('path');

class MilestoneScheduler {
  constructor(dbPath, vapidConfig) {
    this.db = new sqlite3.Database(dbPath);
    // 書き込みロック競合を待つ（AGENTS.md §11）
    this.db.configure("busyTimeout", 5000);
    // コールバックなしの文のエラーでプロセスを落とさない
    this.db.on("error", (err) => console.error("[db:milestone] error:", err.message));
    if (!vapidConfig?.vapidPublicKey || !vapidConfig?.vapidPrivateKey) {
      throw new Error('VAPID configuration is incomplete');
    }
    webpush.setVapidDetails(
      'mailto:admin@koinoyamai.love',
      vapidConfig.vapidPublicKey,
      vapidConfig.vapidPrivateKey,
    );
    this.vapidConfig = vapidConfig;
    this.checkInterval = 60 * 1000; // 1分ごとにチェック
    this.lastCheckedDate = null;
    
    // 記念日の定義
    this.DEBUT_DATE = new Date(2021, 2, 21); // 2021年3月21日
    this.BIRTHDAY = { month: 0, day: 7 }; // 1月7日（月は0-indexなので11）
    this.ANNIVERSARY = { month: 2, day: 21 }; // 3月21日
    
    // 通知済みマイルストーンを記録（重複防止）
    this.sentMilestones = new Set();
    this.sentMilestonesReady = this.loadSentMilestones();
    this.checkInFlight = false;
  }

  // 既に送信済みのマイルストーンを読み込み
  loadSentMilestones() {
    const today = this.getTodayString();
    return new Promise((resolve) => this.db.all(
      `SELECT title FROM notifications 
       WHERE platform = 'milestone' 
       AND status = 'success'
       AND DATE(created_at, 'localtime') = ?`,
      [today],
      (err, rows) => {
        if (err) {
          console.error('マイルストーン履歴読み込みエラー:', err);
          return resolve();
        }
        rows.forEach(row => {
          this.sentMilestones.add(row.title);
        });
        console.log(`📅 本日送信済みマイルストーン: ${this.sentMilestones.size}件`);
        resolve();
      }
    ));
  }

  getTodayString() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  }

  // 日付を0時0分0秒にリセット
  stripTime(date) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0);
  }

  // デビューからの日数を計算
  getDaysSinceDebut() {
    const now = this.stripTime(new Date());
    const debut = this.stripTime(this.DEBUT_DATE);
    return Math.floor((now.getTime() - debut.getTime()) / (24 * 60 * 60 * 1000));
  }

  // 今日が誕生日かチェック
  isBirthday() {
    const now = new Date();
    return now.getMonth() === this.BIRTHDAY.month && now.getDate() === this.BIRTHDAY.day;
  }

  // 今日が周年記念日かチェック
  isAnniversary() {
    const now = new Date();
    return now.getMonth() === this.ANNIVERSARY.month && now.getDate() === this.ANNIVERSARY.day;
  }

  // 周年数を計算
  getAnniversaryYear() {
    const now = new Date();
    const debutYear = this.DEBUT_DATE.getFullYear();
    return now.getFullYear() - debutYear;
  }

  // 特別な日数のマイルストーン（100日ごと、1000日、2000日など）
  getDebutMilestones(days) {
    const milestones = [];
    
    // 1000日ごと
    if (days > 0 && (days % 1000 === 0 || days === 1717)) {
      milestones.push({
        type: 'debut_days',
        days: days,
        title: `🎉 デビュー${days}日記念！`,
        body: `まいちゃんがデビューしてから${days}日が経ちました！`
      });
    }

    return milestones;
  }

  // 通知を送信
  sendMilestoneNotification(milestone) {
    return new Promise((resolve) => {
      // メモリ上での早期重複チェック
      if (this.sentMilestones.has(milestone.title)) {
        console.log(`⏭️  スキップ（メモリ上送信済み）: ${milestone.title}`);
        return resolve();
      }

      const payload = {
        title: milestone.title,
        body: milestone.body,
        url: './',
        icon: '/icon.webp'
      };
      
      const today = this.getTodayString();
      const self = this;

      // 送信中の予約を作り、送信成功後に success へ更新する。
      // 送信前に success を記録すると、Push 障害時に再送できなくなる。
      this.db.run(
        `INSERT INTO notifications (title, body, url, icon, platform, status)
         SELECT ?, ?, ?, ?, ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM notifications 
           WHERE platform = 'milestone' 
             AND title = ? 
             AND DATE(created_at, 'localtime') = ?
             AND (status = 'success' OR
                  (status = 'sending' AND created_at > datetime('now', '-5 minutes')))
         )`,
        [payload.title, payload.body, payload.url, payload.icon, 'milestone', 'sending', payload.title, today],
        function (err) {
          if (err) {
            console.error('マイルストーン履歴保存エラー:', err);
            return resolve();
          }

          const notificationId = this.lastID;
          // this.changes が 0 の場合、別プロセスの送信成功または送信中なのでスキップ
          if (this.changes === 0) {
            console.log(`⏭️  スキップ（DB挿入済み、他プロセスで処理）: ${milestone.title}`);
            return resolve();
          }

          // 挿入に成功したプロセスのみ、全購読者に送信
          self.db.all(
            'SELECT client_id, subscription_json, settings_json FROM subscriptions',
            [],
            async (err, rows) => {
              if (err) {
                console.error('購読者取得エラー:', err);
                return resolve();
              }

              let sentCount = 0;
              let eligibleCount = 0;
              for (const row of rows) {
                try {
                  const subscription = JSON.parse(row.subscription_json);
                  const settings = row.settings_json ? JSON.parse(row.settings_json) : {};

                  // milestone 通知の設定（デフォルトはON）
                  if (settings.milestone === false) {
                    continue;
                  }
                  eligibleCount++;

                  const sent = await self.sendPushNotification(subscription, payload);
                  if (sent) sentCount++;
                } catch (e) {
                  console.error(`送信エラー (client: ${row.client_id}):`, e.message);
                }
              }

              console.log(`✅ ${milestone.title}: ${sentCount}/${rows.length}人に送信完了`);
              const finalStatus = eligibleCount === 0 || sentCount > 0 ? 'success' : 'failed';
              self.db.run(
                "UPDATE notifications SET status = ? WHERE id = ? AND status = 'sending'",
                [finalStatus, notificationId],
                (updateErr) => {
                  if (updateErr) console.error('マイルストーン履歴更新エラー:', updateErr);
                  if (finalStatus === 'success') self.sentMilestones.add(milestone.title);
                  resolve();
                },
              );
            }
          );
        }
      );
    });
  }

  // Push通知を送信
  async sendPushNotification(subscription, payload) {
    // 🔒 services/notification.js と同じ SSRF ガード（2026-10-23）。
    //  このクラスは webpush を直接呼ぶため、二段検証を通らない実装のままだと
    //  登録済みの危険な endpoint に届く経路が残る。内部宛に見える送信はしない。
    try {
      publicHttpUrl(subscription && subscription.endpoint, { field: 'endpoint' });
    } catch (e) {
      console.log('[milestone] Skip non-public endpoint (SSRF guard)');
      return false;
    }
    // 🔒 送信直前の DNS 解決検証（2026-10-24・issue #76 / option A）。
    //  ホスト名の文字列検証だけでは「内部 IP に解決されるドメイン」を塞げない（DNS rebinding）。
    {
      const verdict = await pushGuard.check(subscription && subscription.endpoint);
      if (!verdict.ok) {
        console.warn('[milestone] [push-guard] 送信を拒否', JSON.stringify({ reason: verdict.reason, host: verdict.hostname, addresses: verdict.addresses }));
        return false; // 登録行は残す
      }
    }
    try {
      await webpush.sendNotification(subscription, JSON.stringify(payload));
      return true;
    } catch (err) {
      if (err && (err.statusCode === 410 || err.statusCode === 404)) {
        // 無効な購読を削除
        this.db.run('DELETE FROM subscriptions WHERE endpoint = ?', [subscription.endpoint]);
      }
      return false;
    }
  }

  // 定期チェック実行
  async checkMilestones() {
    if (this.checkInFlight) {
      console.log('⏭️  マイルストーンチェック中のためスキップ');
      return;
    }
    this.checkInFlight = true;
    try {
      await this._checkMilestones();
    } finally {
      this.checkInFlight = false;
    }
  }

  async _checkMilestones() {
    const today = this.getTodayString();
    
    // 日付が変わったらリセット
    if (this.lastCheckedDate !== today) {
      console.log(`📅 日付変更: ${this.lastCheckedDate} → ${today}`);
      this.sentMilestones.clear();
      await this.loadSentMilestones();
      this.lastCheckedDate = today;
    }

    const milestones = [];

    // 1. 誕生日チェック
    if (this.isBirthday()) {
      const now = new Date();
      milestones.push({
        type: 'birthday',
        title: '🎂 お誕生日おめでとう！',
        body: `まいちゃんにお祝いしてあげましょう！🎉`
      });
    }

    // 2. 周年記念チェック
    if (this.isAnniversary()) {
      const year = this.getAnniversaryYear();
      milestones.push({
        type: 'anniversary',
        title: `🎊 ${year}周年おめでとう！`,
        body: `まいちゃんデビュー${year}周年記念日です！いつもありがとう！`
      });
    }

    // 3. デビューからの日数マイルストーン
    const daysSinceDebut = this.getDaysSinceDebut();
    const debutMilestones = this.getDebutMilestones(daysSinceDebut);
    milestones.push(...debutMilestones);

    // 通知送信
    for (const milestone of milestones) {
      await this.sendMilestoneNotification(milestone);
    }
  }

  // スケジューラー開始
  async start() {
    if (this.intervalId) return;
    console.log('🚀 マイルストーン通知スケジューラー起動');
    await this.sentMilestonesReady;
    // 起動時に即座にチェック
    await this.checkMilestones();
    
    // 定期実行
    this.intervalId = setInterval(() => {
      this.checkMilestones().catch((err) => {
        console.error('マイルストーン定期チェックエラー:', err);
      });
    }, this.checkInterval);
  }

  // スケジューラー停止
  stop() {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      console.log('⏹️  マイルストーン通知スケジューラー停止');
    }
  }
}

module.exports = MilestoneScheduler;
