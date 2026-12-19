// milestone-scheduler.js
// 記念日通知を自動送信するスケジューラー

const sqlite3 = require('../../services/sqlite-compat').verbose();
const webpush = require('web-push');
const { publicHttpUrl } = require('../../lib/validate');
const { pushGuard } = require('../../lib/push-endpoint-guard');
const path = require('path');

class MilestoneScheduler {
  constructor(dbPath, vapidConfig) {
    // VAPID の検証は DB を開く前に行う（不完全な設定で DB ハンドルを残さない）
    if (!vapidConfig?.vapidPublicKey || !vapidConfig?.vapidPrivateKey) {
      throw new Error('VAPID configuration is incomplete');
    }
    webpush.setVapidDetails(
      'mailto:admin@koinoyamai.love',
      vapidConfig.vapidPublicKey,
      vapidConfig.vapidPrivateKey,
    );
    this.db = new sqlite3.Database(dbPath);
    // 書き込みロック競合を待つ（AGENTS.md §11）
    this.db.configure("busyTimeout", 5000);
    // コールバックなしの文のエラーでプロセスを落とさない
    this.db.on("error", (err) => console.error("[db:milestone] error:", err.message));
    this.vapidConfig = vapidConfig;
    this.checkInterval = 60 * 1000; // 1分ごとにチェック
    this.lastCheckedDate = null;
    
    // 記念日の定義
    this.DEBUT_DATE = new Date(2021, 2, 21); // 2021年3月21日
    this.BIRTHDAY = { month: 0, day: 7 }; // 1月7日（月は0-indexなので11）
    this.ANNIVERSARY = { month: 2, day: 21 }; // 3月21日
    
    // 通知済みマイルストーンを記録（重複防止）
    // 初回の読み込みは最初の checkMilestones()（lastCheckedDate が null）で行う
    this.sentMilestones = new Set();
    this.checkInFlight = false;

    // 送信失敗時の再試行制御（title -> { attempts, nextAttemptAt }）。日付が変わるとリセット
    this.failureState = new Map();
    this.retryBaseDelayMs = 5 * 60 * 1000; // 5分, 10分, 20分, ...
    this.retryMaxDelayMs = 60 * 60 * 1000; // 上限 60分
    this.maxAttemptsPerDay = 6;
    // これより古い 'sending' 行はクラッシュ等の残骸とみなして掃除する
    this.staleSendingMinutes = 30;

    // start()/stop() の状態（await 前に同期的に立てる）
    this.started = false;
    this.runToken = 0;
    this.startPromise = null;
    this.intervalId = null;
  }

  // db.run / db.all の Promise 版（コールバックは必ず resolve/reject のどちらかで終わる）
  _dbRun(sql, params = []) {
    return new Promise((resolve, reject) => {
      this.db.run(sql, params, function (err) {
        if (err) return reject(err);
        resolve({ lastID: this.lastID, changes: this.changes });
      });
    });
  }

  _dbAll(sql, params = []) {
    return new Promise((resolve, reject) => {
      this.db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
    });
  }

  // 既に送信済みのマイルストーンを読み込み
  loadSentMilestones() {
    const today = this.getTodayString();
    return this._dbAll(
      `SELECT title FROM notifications 
       WHERE platform = 'milestone' 
       AND status = 'success'
       AND DATE(created_at, 'localtime') = ?`,
      [today],
    ).then((rows) => {
      rows.forEach(row => {
        this.sentMilestones.add(row.title);
      });
      console.log(`📅 本日送信済みマイルストーン: ${this.sentMilestones.size}件`);
    }).catch((err) => {
      console.error('マイルストーン履歴読み込みエラー:', err);
    });
  }

  // 失敗後の再試行が許可されているか（バックオフ中・上限到達なら false）
  _retryAllowed(title, now = Date.now()) {
    const state = this.failureState.get(title);
    if (!state) return true;
    if (state.attempts >= this.maxAttemptsPerDay) return false;
    return now >= state.nextAttemptAt;
  }

  _recordFailure(title, now = Date.now()) {
    const prev = this.failureState.get(title);
    const attempts = (prev ? prev.attempts : 0) + 1;
    const delay = Math.min(this.retryMaxDelayMs, this.retryBaseDelayMs * 2 ** (attempts - 1));
    this.failureState.set(title, { attempts, nextAttemptAt: now + delay });
    if (attempts >= this.maxAttemptsPerDay) {
      console.error(`⛔ ${title}: 送信失敗が ${attempts} 回に達したため本日の再試行を停止します`);
    } else {
      console.warn(`🔁 ${title}: 送信失敗（${attempts}回目）。${Math.round(delay / 60000)}分後に再試行します`);
    }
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
  // 戻り値の Promise は必ず resolve する（例外は内部でログに残す）。
  async sendMilestoneNotification(milestone) {
    // メモリ上での早期重複チェック
    if (this.sentMilestones.has(milestone.title)) {
      console.log(`⏭️  スキップ（メモリ上送信済み）: ${milestone.title}`);
      return;
    }
    if (!this._retryAllowed(milestone.title)) {
      return; // バックオフ中または本日の試行上限
    }

    const payload = {
      title: milestone.title,
      body: milestone.body,
      url: './',
      icon: '/icon.webp'
    };
    
    const today = this.getTodayString();
    let notificationId = null;
    let delivered = false;

    try {
      // クラッシュ等で残った古い送信中予約を掃除（履歴に残し続けない）
      await this._dbRun(
        `DELETE FROM notifications
         WHERE platform = 'milestone' AND title = ? AND status = 'sending'
           AND created_at <= datetime('now', ?)`,
        [payload.title, `-${this.staleSendingMinutes} minutes`],
      );

      // 送信中の予約を作り、送信成功後に success へ更新する。
      // 送信前に success を記録すると、Push 障害時に再送できなくなる。
      const inserted = await this._dbRun(
        `INSERT INTO notifications (title, body, url, icon, platform, status)
         SELECT ?, ?, ?, ?, ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM notifications 
           WHERE platform = 'milestone' 
             AND title = ? 
             AND DATE(created_at, 'localtime') = ?
             AND status IN ('success', 'sending')
         )`,
        [payload.title, payload.body, payload.url, payload.icon, 'milestone', 'sending', payload.title, today],
      );

      // changes が 0 の場合、別プロセスの送信成功または送信中なのでスキップ
      if (inserted.changes === 0) {
        console.log(`⏭️  スキップ（DB挿入済み、他プロセスで処理）: ${milestone.title}`);
        return;
      }
      notificationId = inserted.lastID;

      // 挿入に成功したプロセスのみ、全購読者に送信
      const rows = await this._dbAll(
        'SELECT client_id, subscription_json, settings_json FROM subscriptions',
      );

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

          const sent = await this.sendPushNotification(subscription, payload);
          if (sent) sentCount++;
        } catch (e) {
          console.error(`送信エラー (client: ${row.client_id}):`, e && e.message ? e.message : e);
        }
      }

      console.log(`✅ ${milestone.title}: ${sentCount}/${rows.length}人に送信完了`);
      if (eligibleCount > 0 && sentCount === 0) {
        throw new Error('push delivery failed for all eligible subscribers');
      }

      // 1件以上届いた（または対象者なし）時点で再送はしない
      delivered = true;
      this.sentMilestones.add(milestone.title);
      this.failureState.delete(milestone.title);
      await this._dbRun(
        "UPDATE notifications SET status = 'success' WHERE id = ? AND status = 'sending'",
        [notificationId],
      );
    } catch (err) {
      if (delivered) {
        // Push は届いているので予約行は消さない（再送による重複通知を避ける）
        console.error('マイルストーン履歴更新エラー:', err);
      } else {
        console.error(`マイルストーン送信エラー (${milestone.title}):`, err && err.message ? err.message : err);
        this._recordFailure(milestone.title);
      }
    } finally {
      // 送信できなかった予約行は削除する（failed/sending 行を履歴・RSS に残さない）
      if (notificationId !== null && !delivered) {
        try {
          await this._dbRun(
            "DELETE FROM notifications WHERE id = ? AND status = 'sending'",
            [notificationId],
          );
        } catch (delErr) {
          console.error('マイルストーン予約削除エラー:', delErr);
        }
      }
    }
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
      if (this.lastCheckedDate !== null) {
        console.log(`📅 日付変更: ${this.lastCheckedDate} → ${today}`);
      }
      this.sentMilestones.clear();
      this.failureState.clear();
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
  // 二重起動防止フラグは await より前に同期的に立てる。
  // 初回チェックが失敗しても定期実行は登録する。start() 中に stop() されたら登録しない。
  start() {
    if (this.started) return this.startPromise || Promise.resolve();
    this.started = true;
    const token = ++this.runToken;
    console.log('🚀 マイルストーン通知スケジューラー起動');

    this.startPromise = (async () => {
      // 起動時に即座にチェック
      try {
        await this.checkMilestones();
      } catch (err) {
        console.error('マイルストーン初回チェックエラー:', err);
      }

      // 待っている間に stop()（または stop() → start()）された場合は何もしない
      if (!this.started || token !== this.runToken || this.intervalId) return;

      // 定期実行
      this.intervalId = setInterval(() => {
        this.checkMilestones().catch((err) => {
          console.error('マイルストーン定期チェックエラー:', err);
        });
      }, this.checkInterval);
    })();
    return this.startPromise;
  }

  // スケジューラー停止（start() の初回チェック中に呼ばれても以後のタイマー登録を止める）
  stop() {
    const wasRunning = this.started || this.intervalId;
    this.started = false;
    this.runToken++;
    this.startPromise = null;
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    if (wasRunning) {
      console.log('⏹️  マイルストーン通知スケジューラー停止');
    }
  }
}

module.exports = MilestoneScheduler;
