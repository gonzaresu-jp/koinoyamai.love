'use strict';

const auth = require('../src/core/auth');
const { dbGet, dbRun, dbAll, mergeSettings, DEFAULT_PLATFORM_SETTINGS, migrateSubscription, isClientOwnedByOtherUser } = require('./user-helpers');

// 🔒 #282 SEC-04: client_id / fcm_token を知っているだけで、**別ユーザーに紐付いた**端末を
//  自分のアカウントへ付け替えたり、その設定を読み書きしたりできないようにする。
//  （未紐付けの匿名購読は従来どおり client_id が持ち主の証明＝匿名 API と同じ扱い）

/** ログイン中のユーザーに紐付いた端末について、通知の送信に使われる設定行を返す（Web / Android アプリ） */
async function getOwnDeviceSettings(db, clientId, userId) {
  if (typeof clientId !== 'string' || !clientId) return null;
  const web = await dbGet(db,
    'SELECT s.settings_json FROM subscriptions s JOIN user_subscriptions us ON us.client_id = s.client_id WHERE s.client_id = ? AND us.user_id = ?',
    [clientId, userId]);
  if (web) return web;
  return dbGet(db, 'SELECT settings_json FROM android_devices WHERE client_id = ? AND user_id = ?', [clientId, userId]).catch(() => null);
}

/** クエリの clientId（配列などの想定外の形は無いものとして扱う） */
function toClientId(value) {
  return typeof value === 'string' ? value : '';
}

function register(app, db) {
  app.get('/api/user/me', auth.requireAuth, async (req, res) => {
    try {
      const user = await dbGet(db, 'SELECT id, email, display_name, avatar_url, oshi_since, created_at FROM users WHERE id = ?', [req.userId]);
      if (!user) return res.status(404).json({ error: 'User not found' });
      const oshiDays = user.oshi_since ? Math.floor((Date.now() - new Date(user.oshi_since).getTime()) / 86400000) : null;
      res.json({ ...user, oshi_days: oshiDays });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.get('/api/user/oshi', auth.requireAuth, async (req, res) => {
    try {
      const user = await dbGet(db, 'SELECT oshi_since FROM users WHERE id = ?', [req.userId]);
      if (!user) return res.status(404).json({ error: 'User not found' });
      const days = user.oshi_since ? Math.floor((Date.now() - new Date(user.oshi_since).getTime()) / 86400000) : null;
      res.json({ oshi_since: user.oshi_since, days });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.put('/api/user/oshi', auth.requireAuth, async (req, res) => {
    const { oshi_since } = req.body;
    if (!oshi_since || isNaN(new Date(oshi_since).getTime())) return res.status(400).json({ error: 'Valid date required (YYYY-MM-DD)' });
    if (new Date(oshi_since) > new Date()) return res.status(400).json({ error: 'Date cannot be in the future' });
    try {
      await dbRun(db, 'UPDATE users SET oshi_since = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [oshi_since, req.userId]);
      res.json({ success: true, oshi_since, days: Math.floor((Date.now() - new Date(oshi_since).getTime()) / 86400000) });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.get('/api/user/notification-settings', auth.requireAuth, async (req, res) => {
    try {
      const clientId = toClientId(req.query.clientId);
      // この端末の行があれば、それを返す。別の端末の行を返すと「画面は OFF なのに通知が届く」表示になる（#341）
      const own = await getOwnDeviceSettings(db, clientId, req.userId);
      if (own) return res.json(mergeSettings(own.settings_json));
      const row = await dbGet(db, 'SELECT settings_json FROM user_subscriptions WHERE user_id = ? ORDER BY id LIMIT 1', [req.userId]);
      if (row) return res.json(mergeSettings(row.settings_json));
      if (clientId && !(await isClientOwnedByOtherUser(db, clientId, req.userId))) {
        const anonRow = await dbGet(db, 'SELECT settings_json FROM subscriptions WHERE client_id = ?', [clientId]);
        if (anonRow) return res.json(mergeSettings(anonRow.settings_json));
      }
      res.json({ ...DEFAULT_PLATFORM_SETTINGS });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.put('/api/user/notification-settings', auth.requireAuth, async (req, res) => {
    const updates = req.body;
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) return res.status(400).json({ error: 'Request body must be a plain object' });
    const allowedKeys = Object.keys(DEFAULT_PLATFORM_SETTINGS);
    const filtered = {};
    for (const key of allowedKeys) { if (key in updates) filtered[key] = Boolean(updates[key]); }
    if (Object.keys(filtered).length === 0) return res.status(400).json({ error: 'No valid settings keys provided' });
    try {
      const rows = await dbAll(db, 'SELECT id, client_id, settings_json FROM user_subscriptions WHERE user_id = ?', [req.userId]);
      if (rows.length > 0) {
        let firstMerged = null;
        for (const row of rows) {
          // 土台は送信に使われる端末行。user_subscriptions 側は端末での保存に追従しておらず、古いことがある
          const device = await dbGet(db, 'SELECT settings_json FROM subscriptions WHERE client_id = ?', [row.client_id]);
          const current = mergeSettings(device?.settings_json || row.settings_json);
          const settings = { ...current, ...filtered };
          firstMerged = firstMerged || settings;
          const merged = JSON.stringify(settings);
          await dbRun(db, 'UPDATE user_subscriptions SET settings_json = ? WHERE id = ?', [merged, row.id]);
          await dbRun(db, 'UPDATE subscriptions SET settings_json = ? WHERE client_id = ?', [merged, row.client_id]).catch(() => {});
        }
        return res.json({ success: true, settings: firstMerged, updated_devices: rows.length });
      } else {
        const clientId = toClientId(req.query.clientId) || toClientId(req.body.clientId);
        if (clientId && await isClientOwnedByOtherUser(db, clientId, req.userId)) {
          return res.status(409).json({ error: 'This device is linked to another account' });
        }
        // 変えた項目だけが送られてくるので、ほかの項目は端末の今の値を残す
        const device = clientId ? await dbGet(db, 'SELECT settings_json FROM subscriptions WHERE client_id = ?', [clientId]) : null;
        const merged = { ...mergeSettings(device?.settings_json), ...filtered };
        if (device) await dbRun(db, 'UPDATE subscriptions SET settings_json = ? WHERE client_id = ?', [JSON.stringify(merged), clientId]).catch(() => {});
        return res.json({ success: true, settings: merged, updated_devices: 0, note: 'Saved to anonymous subscription. Will sync on next migration.' });
      }
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.get('/api/user/devices', auth.requireAuth, async (req, res) => {
    try {
      const rows = await dbAll(db, 'SELECT id, client_id, device_name, settings_json, created_at FROM user_subscriptions WHERE user_id = ? ORDER BY created_at DESC', [req.userId]);
      res.json(rows.map(r => ({ ...r, settings: mergeSettings(r.settings_json) })));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.patch('/api/user/devices/:id', auth.requireAuth, async (req, res) => {
    const { device_name } = req.body;
    if (!device_name || typeof device_name !== 'string') return res.status(400).json({ error: 'device_name required' });
    try {
      const result = await dbRun(db, 'UPDATE user_subscriptions SET device_name = ? WHERE id = ? AND user_id = ?', [device_name.slice(0, 100), req.params.id, req.userId]);
      if (result.changes === 0) return res.status(404).json({ error: 'Device not found' });
      res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.delete('/api/user/devices/:id', auth.requireAuth, async (req, res) => {
    try {
      const device = await dbGet(db, 'SELECT client_id FROM user_subscriptions WHERE id = ? AND user_id = ?', [req.params.id, req.userId]);
      if (!device) return res.status(404).json({ error: 'Device not found' });
      await dbRun(db, 'DELETE FROM user_subscriptions WHERE id = ?', [req.params.id]);
      await dbRun(db, 'DELETE FROM subscriptions WHERE client_id = ?', [device.client_id]).catch(() => {});
      res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.post('/api/user/link-subscription', auth.requireAuth, async (req, res) => {
    const { client_id, device_name } = req.body;
    if (!client_id) return res.status(400).json({ error: 'client_id required' });
    try {
      const result = await migrateSubscription(db, client_id, req.userId);
      if (result === 'owned_by_other') return res.status(409).json({ error: 'This device is linked to another account' });
      if (device_name) await dbRun(db, 'UPDATE user_subscriptions SET device_name = ? WHERE client_id = ? AND user_id = ?', [device_name.slice(0, 100), client_id, req.userId]).catch(() => {});
      res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.post('/api/android/link-user', auth.requireAuth, async (req, res) => {
    try {
      const { clientId, fcmToken } = req.body || {};
      const trimmedClientId = typeof clientId === 'string' ? clientId.trim() : clientId;
      const trimmedFcmToken = typeof fcmToken === 'string' ? fcmToken.trim() : fcmToken;
      if (!trimmedClientId && !trimmedFcmToken) return res.status(400).json({ error: 'clientId or fcmToken required' });
      const col = trimmedFcmToken ? 'fcm_token' : 'client_id';
      const param = trimmedFcmToken ? String(trimmedFcmToken) : String(trimmedClientId);
      // 未紐付け（user_id IS NULL）か自分の端末だけを更新する。別ユーザーの端末は付け替えない
      const result = await dbRun(db,
        `UPDATE android_devices SET user_id = ?, updated_at = CURRENT_TIMESTAMP, last_seen_at = CURRENT_TIMESTAMP WHERE ${col} = ? AND (user_id IS NULL OR user_id = ?)`,
        [req.userId, param, req.userId]);
      if (result.changes === 0) {
        const other = await dbGet(db, `SELECT 1 AS x FROM android_devices WHERE ${col} = ? AND user_id IS NOT NULL AND user_id != ? LIMIT 1`, [param, req.userId]);
        if (other) return res.status(409).json({ error: 'This device is linked to another account' });
        return res.json({ success: true, updated: false, message: 'No android device found' });
      }
      res.json({ success: true, updated: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
}

module.exports = { register };
