/**
 * auth-settings-bridge.js
 *
 * Google ログイン済みユーザーの通知設定をサーバーと同期するモジュール。
 * main.js から import するので、ヘッダーのあるすべてのページで動く
 * （以前はトップだけで読み込んでいたため、ほかのページでの変更がアカウントに届かなかった。#341）。
 *
 * 【動作フロー】
 *
 * ① ページ読み込み時（ログイン済み）
 *    GET /api/user/notification-settings → まだ届けていない変更（pending）を重ねて
 *    localStorage('platformSettings') とボタンに反映 → pending があれば PUT で送り直す
 *
 * ② 設定ボタン変更時（uiController.js が端末への保存後に platform-settings:saved を発火）
 *    変えた項目だけを PUT /api/user/notification-settings に送る。
 *    設定一式を送ると、古い表示のままのタブや端末がほかの項目まで戻してしまうため。
 *    届かなかった変更は pending に残し、次の変更時か次のページ読み込み時に送り直す。
 *    pending はログインを確認できたアカウントに結び付け、ログアウトやアカウント切り替えで捨てる。
 *
 * 設定の読み書きはすべて withSettingsLock の中で行う（②は uiController.js 側が取得済み）。
 */
import { withSettingsLock, waitForDeviceSettings } from './settingsService.js?v=20261231a';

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

  // =========================================================
  // アカウントにまだ届いていない変更（ページを移っても送り直せるよう localStorage に置く）
  // =========================================================
  const PENDING_KEY = 'accountSettingsPending';
  const PENDING_TTL_MS = 24 * 60 * 60 * 1000; // これより古い変更は、ほかの端末での変更を戻しかねないので捨てる

  function currentUserId() {
    const id = window.__authUser && window.__authUser.id;
    return id === undefined || id === null ? '' : String(id);
  }

  // ログインを確認する前にこのページで変えた分。誰の変更か決まるまでは、ここで預かる
  let earlyChanges = {};

  /** { owner, changes: { 項目: { on, at } } }。ログイン中は変更が無くても owner を残す */
  function readRecord() {
    try {
      const saved = JSON.parse(localStorage.getItem(PENDING_KEY) || 'null');
      if (!saved || typeof saved.owner !== 'string' || !saved.changes || typeof saved.changes !== 'object') return null;
      const changes = {};
      for (const key of Object.keys(KEY_MAP)) {
        const entry = saved.changes[key];
        const age = entry ? Date.now() - Number(entry.at) : NaN;
        if (age >= 0 && age < PENDING_TTL_MS) changes[key] = { on: !!entry.on, at: Number(entry.at) };
      }
      return { owner: saved.owner, changes };
    } catch {
      return null;
    }
  }

  function writeRecord(record) {
    try { localStorage.setItem(PENDING_KEY, JSON.stringify(record)); } catch {}
  }

  function stamp(changes) {
    const at = Date.now();
    return Object.fromEntries(Object.entries(changes).map(([key, on]) => [key, { on, at }]));
  }

  function valuesOf(entries) {
    return Object.fromEntries(Object.entries(entries).map(([key, entry]) => [key, entry.on]));
  }

  /** ログイン確認前の変更を預かる。前回のアカウントが分かっていれば、ページを移っても残るようにする */
  function rememberEarly(changes) {
    const entries = stamp(changes);
    earlyChanges = { ...earlyChanges, ...entries };
    const record = readRecord();
    if (record) writeRecord({ owner: record.owner, changes: { ...record.changes, ...entries } });
  }

  /** ログイン中のアカウントの未送信の変更を返す。別のアカウントの分はここで捨てる */
  function claimPending() {
    const owner = currentUserId();
    const record = readRecord();
    const changes = { ...(record && record.owner === owner ? record.changes : {}), ...earlyChanges };
    earlyChanges = {};
    writeRecord({ owner, changes });
    return changes;
  }

  /** 指定した変更だけを消す（その間にほかのタブが残した変更は消さない） */
  function forgetPending(entries) {
    const record = readRecord();
    if (!record || record.owner !== currentUserId()) return;
    for (const [key, entry] of Object.entries(entries)) {
      const now = record.changes[key];
      if (now && now.on === entry.on && now.at === entry.at) delete record.changes[key];
    }
    writeRecord(record);
  }

  /** 未ログインと確定しているか（null は未ログイン。undefined は確認中、__authCheckFailed は通信エラーなど） */
  function isLoggedOut() {
    return window.__authUser === null && !window.__authCheckFailed;
  }

  function discardPending() {
    earlyChanges = {};
    try { localStorage.removeItem(PENDING_KEY); } catch {}
  }

  function pickKnownKeys(raw) {
    const result = {};
    for (const key of Object.keys(KEY_MAP)) {
      if (raw && key in raw) result[key] = !!raw[key];
    }
    return result;
  }

  /** 保存イベントから、変わった項目だけを取り出す（どのボタンか分からなければ一式） */
  function changesFromDetail(detail) {
    const key = Object.keys(KEY_MAP).find((k) => KEY_MAP[k] === detail.buttonId);
    if (key && typeof detail.nextOn === 'boolean') return { [key]: detail.nextOn };
    return pickPlatformSettings(detail.settings);
  }

  function getClientIdForSync() {
    try {
      const androidId = window.MaiApp && window.MaiApp.getAndroidClientId && window.MaiApp.getAndroidClientId();
      if (androidId) return androidId;
    } catch {}
    return localStorage.getItem('clientId') || '';
  }

  function settingsUrl() {
    // clientId を渡すと、この端末に実際に届く設定を返してもらえる
    const clientId = getClientIdForSync();
    return clientId
      ? `/api/user/notification-settings?clientId=${encodeURIComponent(clientId)}`
      : '/api/user/notification-settings';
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
      const res = await fetch(settingsUrl(), {
        credentials: 'include',
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return;

      // まだ届いていない変更は、サーバーの値より新しい
      const settings = { ...pickKnownKeys(await res.json()), ...valuesOf(claimPending()) };

      isApplyingRemoteState = true;
      try {
        // localStorage に書き込む（main.js が参照する場所）
        try {
          // リンク設定（customLinks）は端末ごとの値なので残す
          let stored = null;
          try { stored = JSON.parse(localStorage.getItem('platformSettings') || 'null'); } catch {}
          localStorage.setItem('platformSettings', JSON.stringify({ ...stored, ...settings }));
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
    // 確認中・確認に失敗した場合は、変更を残しておいて後で送る
    if (isLoggedOut() || isApplyingRemoteState) return;
    const detail = (event && event.detail && typeof event.detail === 'object') ? event.detail : {};
    const changes = changesFromDetail(detail);
    if (!window.__authUser || !initialSettingsSyncComplete) {
      rememberEarly(changes);
      return;
    }
    const seq = ++latestSyncSeq;

    // PUT を直列化し、先発リクエストの遅延による後発値の上書きを防ぐ
    const task = syncQueue
      .catch(() => {})
      .then(() => syncSettingsToServer({ changes, detail, seq }));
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

  async function syncSettingsToServer({ changes, detail, seq }) {
    if (!window.__authUser || isApplyingRemoteState) return false;

    const before = claimPending();
    const added = stamp(changes);
    const sending = { ...before, ...added };
    const body = valuesOf(sending);
    if (Object.keys(body).length === 0) return true;
    // 応答を待たずにページを移っても送り直せるよう、先に残しておく
    writeRecord({ owner: currentUserId(), changes: sending });

    let ok = false;
    try {
      const res = await fetch(settingsUrl(), {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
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
      forgetPending(sending);
      window.__userNotificationSettings = { ...window.__userNotificationSettings, ...body };
      if (seq === latestSyncSeq) clearSyncError();
      console.log('[auth-bridge] 設定をサーバーに同期しました:', body);
      return true;
    }

    // 画面を元に戻す操作は、あとから送り直さない
    if (detail.deviceSaved === false) writeRecord({ owner: currentUserId(), changes: before });

    // 失敗を握りつぶさず、最新操作が失敗したときのみ画面へ通知（通知OFFの単独経路では巻き戻しも行う）
    if (seq === latestSyncSeq) {
      if (detail.deviceSaved === false && detail.buttonId && typeof detail.previousOn === 'boolean') {
        revertSingleButton(detail.buttonId, detail.previousOn);
        showSyncError('アカウントへの通知設定の同期に失敗しました。元に戻したので、時間をおいてもう一度お試しください。');
      } else {
        showSyncError('この端末の設定は保存しましたが、ログイン中のアカウントへの同期に失敗しました。次にページを開いた時に自動でやり直します。');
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

    // main.js が端末の設定を画面に出し終えてから重ねる（先に走ると、後から古い端末の値で上書きされる）
    await waitForDeviceSettings();

    const user = await waitForAuthUser();

    if (!user) {
      // 未ログイン：何もしない（既存フローそのまま）
      initialSettingsSyncComplete = true;
      window.__authSettingsSyncComplete = true;
      // 未ログインと確定したら、確認中に残した変更は送り先が無いので捨てる（確認が遅れているだけなら残す）
      if (isLoggedOut()) discardPending();
      console.log('[auth-bridge] 未ログイン - 既存フローを使用');
      return;
    }

    console.log('[auth-bridge] ログイン確認:', user.display_name || user.email);

    // ログイン済み：サーバー設定を反映し、届いていない変更があれば送る。
    // 途中でボタンを押されても、終わるまで順番を待ってから保存される
    try {
      await withSettingsLock(async () => {
        await loadAndApplyUserSettings();
        initialSettingsSyncComplete = true;
        await syncSettingsToServer({ changes: {}, detail: {}, seq: latestSyncSeq });
      });
    } finally {
      initialSettingsSyncComplete = true;
      window.__authSettingsSyncComplete = true;
    }

    // 推し始め日付をサーバーから取得して反映
    await loadAndApplyOshiDate();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', main);
  } else {
    main();
  }

})();
