/**
 * auth-settings-bridge.js
 *
 * Googleログイン済みユーザーの通知設定をサーバーと同期するモジュール。
 * main.js / settingsService.js を変更せず、このファイルを追加するだけで動作する。
 *
 * 【動作フロー】
 *
 * ① ページ読み込み時
 *    ログイン済み → GET /api/user/notification-settings
 *                 → localStorage('platformSettings') に書き込み
 *                 → settingsService.applySettingsToUI() でボタンに反映
 *                 → localStorage('platformSettings') がすでに正なので
 *                   main.js の loadPlatformSettingsUIFromServer も正しく動く
 *
 * ② 設定ボタン変更時（main.js の savePlatformSettings() が呼ばれた後）
 *    ログイン済み → 現在のUIから設定を読み取って
 *                   PUT /api/user/notification-settings に同期
 *
 * 【index.php への追記】
 *   <script type="module" src="/js/main.js?v=..."> の直後に追加：
 *   <script src="/js/auth-settings-bridge.js?v=<?= @filemtime(...) ?>"></script>
 */

(function () {
  'use strict';

  // =========================================================
  // プラットフォームキー → ボタンID マッピング
  // settingsService.js の keyMap と完全一致させること
  // =========================================================
  const KEY_MAP = {
    twitcasting:      'toggle-twitcasting',
    youtube:          'toggle-youtube',
    youtubeCommunity: 'toggle-youtube-community',
    fanbox:           'toggle-fanbox',
    twitterMain:      'toggle-twitter-main',
    twitterSub:       'toggle-twitter-sub',
    milestone:        'toggle-milestone',
    schedule:         'toggle-schedule',
    gipt:             'toggle-gipt',
    twitch:           'toggle-twitch',
    bilibili:         'toggle-bilibili',
  };
  const OSHI_DATE_STORAGE_KEY = 'maistart_date';
  let initialSettingsSyncComplete = false;
  let isApplyingRemoteState = false;
  let settingsSyncHookInstalled = false;
  let syncQueue = Promise.resolve();
  let latestSyncSeq = 0;

  // =========================================================
  // UIから現在の設定を読み取る（settingsService.getPlatformSettings と同等）
  // =========================================================
  function readSettingsFromUI() {
    const result = {};
    for (const [key, btnId] of Object.entries(KEY_MAP)) {
      const btn = document.getElementById(btnId);
      result[key] = btn ? btn.classList.contains('is-on') : false;
    }
    return result;
  }

  function pickPlatformSettings(raw) {
    const src = raw && typeof raw === 'object' ? raw : readSettingsFromUI();
    const result = {};
    for (const key of Object.keys(KEY_MAP)) {
      result[key] = !!src[key];
    }
    return result;
  }

  function syncFilterUI() {
    try {
      if (typeof window.syncFilterWithNotificationSettings === 'function' &&
          typeof window.applyFilterSettingsToUI === 'function') {
        const synced = window.syncFilterWithNotificationSettings();
        window.applyFilterSettingsToUI(synced);
        if (typeof window.saveFilterSettings === 'function') {
          window.saveFilterSettings(synced);
        }
      }
      if (typeof window.applyLogFiltering === 'function') {
        window.applyLogFiltering();
      }
    } catch (e) {
      console.warn('[auth-bridge] filter sync failed:', e);
    }
  }

  // =========================================================
  // 設定をUIボタンに反映（settingsService.applySettingsToUI と同等）
  // =========================================================
  function applySettingsToUI(settings) {
    for (const [key, btnId] of Object.entries(KEY_MAP)) {
      if (!(key in settings)) continue;
      const btn = document.getElementById(btnId);
      if (!btn) continue;
      const isOn = !!settings[key];
      btn.classList.toggle('is-on', isOn);
      const label = (btn.textContent || '').split(':')[0].trim();
      btn.textContent = `${label}: ${isOn ? 'ON' : 'OFF'}`;
    }
  }

  // =========================================================
  // ログイン状態の確認
  // header.html の initHeaderAuth() が window.__authUser をセットするまで待つ
  // =========================================================
  function waitForAuthUser(timeoutMs = 6000) {
    return new Promise(resolve => {
      if (typeof window.__authUser !== 'undefined') {
        return resolve(window.__authUser);
      }
      const deadline = Date.now() + timeoutMs;
      const timer = setInterval(() => {
        if (typeof window.__authUser !== 'undefined') {
          clearInterval(timer);
          resolve(window.__authUser);
        } else if (Date.now() >= deadline) {
          clearInterval(timer);
          resolve(null);
        }
      }, 50);
    });
  }

  // =========================================================
  // ① ページ読み込み時：サーバー設定をUIに反映
  // =========================================================
  async function loadAndApplyUserSettings() {
    try {
      // clientId を渡すことで、user_subscriptions 未作成でも
      // 匿名 subscriptions テーブルから設定を取得できる
      const clientId = localStorage.getItem('clientId') || '';
      const url = clientId
        ? `/api/user/notification-settings?clientId=${encodeURIComponent(clientId)}`
        : '/api/user/notification-settings';
      const res = await fetch(url, {
        credentials: 'include',
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return;

      const settings = await res.json();

      isApplyingRemoteState = true;
      try {
        // localStorage に書き込む（main.js が参照する場所）
        try {
          localStorage.setItem('platformSettings', JSON.stringify(settings));
        } catch {}

        // UIボタンに反映
        applySettingsToUI(settings);

        // フィルター設定も同期（filterService.js が window に公開しているグローバル関数を利用）
        if (typeof window.syncFilterWithNotificationSettings === 'function' &&
            typeof window.applyFilterSettingsToUI === 'function') {
          const synced = window.syncFilterWithNotificationSettings();
          window.applyFilterSettingsToUI(synced);
          if (typeof window.saveFilterSettings === 'function') {
            window.saveFilterSettings(synced);
          }
        }
        if (typeof window.applyLogFiltering === 'function') {
          window.applyLogFiltering();
        }
      } finally {
        isApplyingRemoteState = false;
      }

      window.__userNotificationSettings = settings;
      console.log('[auth-bridge] サーバー設定をUIに反映:', settings);

    } catch (e) {
      console.warn('[auth-bridge] loadAndApplyUserSettings failed:', e);
    }
  }

  // =========================================================
  // ② 設定変更時：端末側保存成功後に発火するイベントを受けてアカウント同期
  // =========================================================
  function showSyncError(message) {
    const statusEl = document.getElementById('platform-settings-status');
    if (!statusEl) return;
    statusEl.textContent = message;
    statusEl.dataset.authSyncError = '1';
    if (typeof statusEl.scrollIntoView === 'function') {
      statusEl.scrollIntoView({ block: 'nearest' });
    }
  }

  function clearSyncError() {
    const statusEl = document.getElementById('platform-settings-status');
    if (!statusEl || statusEl.dataset.authSyncError !== '1') return;
    statusEl.textContent = '';
    delete statusEl.dataset.authSyncError;
  }

  function revertSingleButton(buttonId, previousOn) {
    const btn = document.getElementById(buttonId);
    if (!btn) return;
    isApplyingRemoteState = true;
    try {
      const isOn = !!previousOn;
      btn.classList.toggle('is-on', isOn);
      const label = (btn.textContent || '').split(':')[0].trim();
      btn.textContent = `${label}: ${isOn ? 'ON' : 'OFF'}`;
      syncFilterUI();
    } finally {
      isApplyingRemoteState = false;
    }
  }

  function handlePlatformSettingsSaved(event) {
    if (!window.__authUser || !initialSettingsSyncComplete || isApplyingRemoteState) return;
    const detail = (event && event.detail && typeof event.detail === 'object') ? event.detail : {};
    const settings = pickPlatformSettings(detail.settings);
    const seq = ++latestSyncSeq;

    // PUT を直列化し、先発リクエストの遅延による後発値の上書きを防ぐ
    const task = syncQueue
      .catch(() => {})
      .then(() => syncSettingsToServer({ settings, detail, seq }));
    syncQueue = task;

    if (typeof detail.registerSync === 'function') {
      detail.registerSync(task);
    }
  }

  function installSettingsSyncHook() {
    if (settingsSyncHookInstalled) return;
    settingsSyncHookInstalled = true;

    // 端末側の保存成功後（または通知OFF時の排他経路）に uiController.js が発火する単一経路で同期する
    window.addEventListener('platform-settings:saved', handlePlatformSettingsSaved);

    console.log('[auth-bridge] 設定変更フックをインストールしました');
  }

  async function syncSettingsToServer({ settings, detail, seq }) {
    if (!window.__authUser || !initialSettingsSyncComplete || isApplyingRemoteState) return false;

    const clientId = localStorage.getItem('clientId') || '';
    // clientId はクエリパラメータで渡す（PUT body は settings のみ）
    const url = clientId
      ? `/api/user/notification-settings?clientId=${encodeURIComponent(clientId)}`
      : '/api/user/notification-settings';

    let ok = false;
    try {
      const res = await fetch(url, {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      });
      ok = !!res.ok;
      if (!ok) {
        console.warn('[auth-bridge] syncSettingsToServer HTTP error:', res.status);
      }
    } catch (e) {
      console.warn('[auth-bridge] syncSettingsToServer failed:', e);
      ok = false;
    }

    if (ok) {
      window.__userNotificationSettings = settings;
      if (seq === latestSyncSeq) clearSyncError();
      console.log('[auth-bridge] 設定をサーバーに同期しました:', settings);
      return true;
    }

    // 失敗を握りつぶさず、最新操作が失敗したときのみ画面へ通知（通知OFFの単独経路では巻き戻しも行う）
    if (seq === latestSyncSeq) {
      if (detail.deviceSaved === false && detail.buttonId && typeof detail.previousOn === 'boolean') {
        revertSingleButton(detail.buttonId, detail.previousOn);
        showSyncError('アカウントへの通知設定の同期に失敗しました。元に戻したので、時間をおいてもう一度お試しください。');
      } else {
        showSyncError('この端末の設定は保存しましたが、ログイン中のアカウントへの同期に失敗しました。時間をおいてもう一度お試しください。');
      }
    }
    return false;
  }


  // =========================================================
  // 推し日数 同期
  // =========================================================

  /**
   * サーバーから推し始め日付を取得して input#start に反映
   * count-days.js が input の change イベントを監視していれば自動で再計算される
   */
  async function loadAndApplyOshiDate() {
    try {
      const res = await fetch('/api/user/oshi', {
        credentials: 'include',
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return;

      const { oshi_since } = await res.json();
      if (!oshi_since) return;
      if (typeof oshi_since !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(oshi_since)) {
        console.warn('[auth-bridge] 推し始め日付の形式が不正なため無視:', oshi_since);
        return;
      }

      const input = document.getElementById('start');
      if (!input) return;

      // すでに同じ値なら何もしない
      if (input.value === oshi_since) return;

      input.value = oshi_since;

      // count-days.js と同じキー・ローカル日付基準を使う
      try { localStorage.setItem(OSHI_DATE_STORAGE_KEY, oshi_since); } catch {}

      // count-days.js が change イベントを監視していれば自動再計算される
      // 監視していない場合のため dispatchEvent で強制トリガー
      isApplyingRemoteState = true;
      try {
        input.dispatchEvent(new Event('change', { bubbles: true }));
        input.dispatchEvent(new Event('input',  { bubbles: true }));
      } finally {
        isApplyingRemoteState = false;
      }

      // count-days.js が window.updateOshiDays() を公開していれば直接呼ぶ
      if (typeof window.updateOshiDays === 'function') {
        window.updateOshiDays(oshi_since);
      }

      // 日数の表示は count-days.js（uiController.js）が change を受けて「N日(X年Yヶ月)」の形で行う

      console.log('[auth-bridge] 推し始め日付を反映:', oshi_since);
    } catch (e) {
      console.warn('[auth-bridge] loadAndApplyOshiDate failed:', e);
    }
  }

  /**
   * input#start の変更を監視してサーバーに保存
   * count-days.js の処理が終わった後に動作する（バブリングで受け取る）
   */
  function installOshiDateSyncHook() {
    const input = document.getElementById('start');
    if (!input) return;

    let saveTimer = null;

    input.addEventListener('change', async () => {
      if (!window.__authUser || isApplyingRemoteState) return;

      const date = input.value; // YYYY-MM-DD
      if (!date) return;

      // 連続変更に備えてデバウンス（500ms）
      clearTimeout(saveTimer);
      saveTimer = setTimeout(async () => {
        try {
          const res = await fetch('/api/user/oshi', {
            method: 'PUT',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ oshi_since: date }),
          });
          if (res.ok) {
            console.log('[auth-bridge] 推し始め日付をサーバーに保存:', date);
          } else {
            console.warn('[auth-bridge] 推し始め保存失敗:', res.status);
          }
        } catch (e) {
          console.warn('[auth-bridge] installOshiDateSyncHook failed:', e);
        }
      }, 500);
    });

    console.log('[auth-bridge] 推し日数フックをインストールしました');
  }

  // =========================================================
  // メイン処理
  // =========================================================
  async function main() {
    // 設定変更フックは早期インストール（ログイン状態に関わらず登録しておく）
    installSettingsSyncHook();
    installOshiDateSyncHook();

    // main.js の DOMContentLoaded 処理（特に loadPlatformSettingsUIFromServer）が
    // 完了した後に実行するため少し待つ
    await new Promise(r => setTimeout(r, 400));

    const user = await waitForAuthUser();

    if (!user) {
      // 未ログイン：何もしない（既存フローそのまま）
      initialSettingsSyncComplete = true;
      window.__authSettingsSyncComplete = true;
      console.log('[auth-bridge] 未ログイン - 既存フローを使用');
      return;
    }

    console.log('[auth-bridge] ログイン確認:', user.display_name || user.email);

    // ログイン済み：サーバー設定でUIを上書き（サーバーを正とする）
    try {
      await loadAndApplyUserSettings();

      // 推し始め日付をサーバーから取得して反映
      await loadAndApplyOshiDate();
    } finally {
      initialSettingsSyncComplete = true;
      window.__authSettingsSyncComplete = true;
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', main);
  } else {
    main();
  }

})();
