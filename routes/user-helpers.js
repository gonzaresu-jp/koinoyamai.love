'use strict';

const dbGet = (db, sql, params) => new Promise((resolve, reject) =>
  db.get(sql, params, (err, row) => err ? reject(err) : resolve(row))
);
const dbRun = (db, sql, params) => new Promise((resolve, reject) =>
  db.run(sql, params, function(err) {
    err ? reject(err) : resolve({ lastID: this.lastID, changes: this.changes });
  })
);
const dbAll = (db, sql, params) => new Promise((resolve, reject) =>
  db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows))
);

const MAX_SCHEDULE_TITLE_LEN = 120;
const MAX_SCHEDULE_TEXT_LEN = 200;
const MAX_SCHEDULE_URL_LEN = 500;
const ALLOWED_REMINDER_MINUTES = new Set([60, 30, 10, 5, 3, 0]);

const DEFAULT_PLATFORM_SETTINGS = Object.freeze({
  twitcasting: true, youtube: true, youtubeCommunity: true,
  fanbox: true, twitterMain: true, twitterSub: true,
  milestone: true, schedule: true, gipt: true,
  twitch: true, bilibili: false,
});

function mergeSettings(json) {
  let parsed = {};
  try { parsed = JSON.parse(json || '{}'); } catch {}
  return { ...DEFAULT_PLATFORM_SETTINGS, ...parsed };
}

function normalizeOptionalText(value, maxLen) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const normalized = String(value).trim();
  if (!normalized) return null;
  return normalized.slice(0, maxLen);
}

function normalizeRequiredTitle(value) {
  const normalized = normalizeOptionalText(value, MAX_SCHEDULE_TITLE_LEN);
  return normalized || null;
}

function normalizeOptionalHttpUrl(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (raw.length > MAX_SCHEDULE_URL_LEN) throw new Error('URL_TOO_LONG');
  let parsed;
  try { parsed = new URL(raw); } catch { throw new Error('URL_INVALID'); }
  const protocol = String(parsed.protocol || '').toLowerCase();
  if (protocol !== 'https:' && protocol !== 'http:') throw new Error('URL_SCHEME_INVALID');
  return parsed.toString();
}

function normalizeReminderMinutes(value, fallback = 30) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || !ALLOWED_REMINDER_MINUTES.has(n)) throw new Error('REMINDER_INVALID');
  return n;
}

/**
 * 匿名購読（subscriptions）をログインユーザーへ紐付ける。
 * 🔒 #282 SEC-04: 既に**別ユーザー**へ紐付いている端末は上書きしない（client_id を知っているだけで
 *   他人の端末の通知先・設定を自分のアカウントへ付け替えられたため）。戻り値で結果を返す。
 * @returns {Promise<'linked'|'not_found'|'owned_by_other'|'noop'>}
 */
async function migrateSubscription(db, clientId, userId) {
  if (!clientId || !userId) return 'noop';
  const anon = await dbGet(db, 'SELECT * FROM subscriptions WHERE client_id = ?', [clientId]);
  if (!anon) return 'not_found';
  const existing = await dbGet(db, 'SELECT id, user_id FROM user_subscriptions WHERE client_id = ?', [clientId]);
  if (existing && Number(existing.user_id) !== Number(userId)) return 'owned_by_other';
  if (existing) {
    await dbRun(db,
      `UPDATE user_subscriptions SET user_id = ?, endpoint = ?, subscription_json = ?, settings_json = COALESCE(?, settings_json) WHERE client_id = ?`,
      [userId, anon.endpoint, anon.subscription_json, anon.settings_json || null, clientId]
    );
  } else {
    await dbRun(db,
      `INSERT INTO user_subscriptions (user_id, client_id, endpoint, subscription_json, settings_json) VALUES (?, ?, ?, ?, ?)`,
      [userId, anon.client_id, anon.endpoint, anon.subscription_json, anon.settings_json || '{}']
    );
  }
  return 'linked';
}

/**
 * client_id が他ユーザーのアカウントへ紐付いているか（#282 SEC-04）
 */
async function isClientOwnedByOtherUser(db, clientId, userId) {
  if (!clientId) return false;
  const row = await dbGet(db, 'SELECT user_id FROM user_subscriptions WHERE client_id = ?', [String(clientId)]);
  return !!row && Number(row.user_id) !== Number(userId);
}

async function unlinkUserDevices(db, userId, { clientId, fcmToken } = {}) {
  if (!userId) return;
  const cid = clientId ? String(clientId).trim() : '';
  const fcm = fcmToken ? String(fcmToken).trim() : '';
  if (cid) {
    await dbRun(db, 'DELETE FROM user_subscriptions WHERE client_id = ? AND user_id = ?', [cid, userId]).catch(() => {});
    await dbRun(db, 'UPDATE android_devices SET user_id = NULL WHERE client_id = ? AND user_id = ?', [cid, userId]).catch(() => {});
  }
  if (fcm) {
    await dbRun(db, 'UPDATE android_devices SET user_id = NULL WHERE fcm_token = ? AND user_id = ?', [fcm, userId]).catch(() => {});
  }
}

/**
 * OAuth ログイン時のユーザー作成・更新（Google / Discord 共通）。
 *
 * 🔒 メールアドレスでの既存アカウント名寄せ（#282 SEC-03）:
 *   以前は provider ID が未登録なら、メールが一致する既存ユーザーへ無条件に紐付けていた。
 *   未確認メール（Discord の verified=false、Google の email_verified=false）を名乗るだけで
 *   他人のアカウントへログインでき、逆に「被害者のメールを名乗る未確認アカウント」を先に作っておけば
 *   後から来た本人のログインを攻撃者側の行へ吸い寄せることもできた。
 *   そこで次の両方を満たすときだけ名寄せする:
 *     1. 今回のログインのメールが provider で確認済み（emailVerified === true）
 *     2. 紐付け先の行のメールも確認済みとして記録されている（users.email_verified = 1）
 *   email_verified 列は今回追加した列で、既存行は NULL（不明）。NULL の行は名寄せ対象にしないが、
 *   その行の持ち主が自分の provider で一度ログインすれば値が入り、以後は名寄せできる。
 */
async function upsertOAuthUser(db, idColumn, providerId, profile) {
  const verified = profile.emailVerified === true ? 1 : 0;
  let existing = await dbGet(db, `SELECT * FROM users WHERE ${idColumn} = ?`, [providerId]);
  if (!existing && profile.email && verified) {
    existing = await dbGet(db,
      `SELECT * FROM users WHERE email = ? AND email_verified = 1 AND ${idColumn} IS NULL ORDER BY id LIMIT 1`,
      [profile.email]);
  }
  if (existing) {
    // 自分の provider ID で見つかった行: その provider の最新プロフィールで更新する。
    // メールで名寄せした行: 確認済み同士なので同じ値。email_verified も最新に揃える。
    await dbRun(db,
      `UPDATE users SET ${idColumn} = COALESCE(${idColumn}, ?), email = ?, email_verified = ?, display_name = ?, avatar_url = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [providerId, profile.email, verified, profile.displayName, profile.avatarUrl, existing.id]
    );
    return { ...existing, [idColumn]: existing[idColumn] || providerId, email: profile.email, email_verified: verified, display_name: profile.displayName, avatar_url: profile.avatarUrl };
  }
  const result = await dbRun(db,
    `INSERT INTO users (${idColumn}, email, email_verified, display_name, avatar_url) VALUES (?, ?, ?, ?, ?)`,
    [providerId, profile.email, verified, profile.displayName, profile.avatarUrl]
  );
  return { id: result.lastID, [idColumn]: providerId, email_verified: verified, ...profile };
}

async function upsertUser(db, googleUser) {
  return upsertOAuthUser(db, 'google_id', googleUser.googleId, googleUser);
}

async function upsertDiscordUser(db, discordUser) {
  return upsertOAuthUser(db, 'discord_id', discordUser.discordId, discordUser);
}

/**
 * 自サイト内の相対パスだけを返す（それ以外は '/'）。#282 SEC-12
 * 以前は「'/' で始まり '//' で始まらない」だけを見ており、バックスラッシュ始まりや
 * 制御文字（タブ・改行。ブラウザは除去してから解釈する）を挟んだ値で外部へ飛ばせた。
 * 制御文字・バックスラッシュを拒否したうえで URL として解決し、オリジンが変わらないことを確認する。
 */
const SAFE_REDIRECT_BASE = 'https://redirect-check.invalid';
function sanitizeRedirectPath(url) {
  if (typeof url !== 'string' || url.length === 0 || url.length > 2048) return '/';
  if (!url.startsWith('/') || url.startsWith('//')) return '/';
  if (/[\u0000-\u001f\u007f\\]/.test(url)) return '/';
  let resolved;
  try { resolved = new URL(url, SAFE_REDIRECT_BASE); } catch { return '/'; }
  if (resolved.origin !== SAFE_REDIRECT_BASE) return '/';
  const out = resolved.pathname + resolved.search + resolved.hash;
  // '/..//x' のようにドットセグメント解決後に '//' 始まり（＝プロトコル相対 URL）になるものも拒否する
  if (!out.startsWith('/') || out.startsWith('//')) return '/';
  return out;
}

function safeRedirect(res, url) {
  res.redirect(sanitizeRedirectPath(url));
}

function initUserTables(db) {
  db.serialize(() => {
    db.run(`CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT, google_id TEXT UNIQUE, discord_id TEXT UNIQUE,
      email TEXT NOT NULL, email_verified INTEGER, display_name TEXT, avatar_url TEXT,
      oshi_since DATE, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`, err => { if (err) console.error('[users] create err:', err.message); else console.log('[users] table ensured'); });

    db.all("PRAGMA table_info(users)", [], (err, columns) => {
      if (err) return;
      const names = new Set((columns || []).map(c => c.name));
      // メール確認状態（OAuth のメール名寄せ判定用 #282 SEC-03）。既存行は NULL（不明＝名寄せしない）
      if (!names.has('email_verified')) {
        db.run("ALTER TABLE users ADD COLUMN email_verified INTEGER", (alterErr) => {
          if (alterErr) console.error('[users] email_verified add err:', alterErr.message);
          else console.log('[users] email_verified column added');
        });
      }
      if (!names.has('discord_id')) {
        db.serialize(() => {
          db.run("ALTER TABLE users ADD COLUMN discord_id TEXT", (alterErr) => {
            if (alterErr) console.error('[users] discord_id add err:', alterErr.message);
            else { console.log('[users] discord_id column added'); db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_discord_id ON users(discord_id)"); }
          });
        });
      }
    });

    db.run(`CREATE TABLE IF NOT EXISTS user_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      client_id TEXT NOT NULL UNIQUE, endpoint TEXT NOT NULL UNIQUE, subscription_json TEXT,
      settings_json TEXT DEFAULT '{}', device_name TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`, err => { if (err) console.error('[user_subscriptions] create err:', err.message); else console.log('[user_subscriptions] table ensured'); });
    db.run(`CREATE INDEX IF NOT EXISTS idx_user_subscriptions_user_id ON user_subscriptions (user_id)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_user_subscriptions_client_id ON user_subscriptions (client_id)`);

    db.run(`CREATE TABLE IF NOT EXISTS user_schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      event_id INTEGER REFERENCES events(id) ON DELETE SET NULL, source TEXT DEFAULT 'user',
      title TEXT, note TEXT, url TEXT, thumbnail_url TEXT, scheduled_at DATETIME,
      reminder_minutes INTEGER DEFAULT 30, reminder_sent_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`, err => { if (err) console.error('[user_schedules] create err:', err.message); else console.log('[user_schedules] table ensured'); });
    db.run(`CREATE INDEX IF NOT EXISTS idx_user_schedules_user_id ON user_schedules (user_id)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_user_schedules_event_id ON user_schedules (event_id)`);

    db.all("PRAGMA table_info(user_schedules)", [], (err, columns) => {
      if (err) { console.error('[user_schedules] PRAGMA err:', err.message); return; }
      const names = new Set((columns || []).map(c => c.name));
      for (const col of ['source', 'reminder_sent_at', 'url', 'thumbnail_url']) {
        if (!names.has(col)) {
          db.run(`ALTER TABLE user_schedules ADD COLUMN ${col} TEXT${col === 'reminder_sent_at' ? '' : " DEFAULT 'user'"}`.replace(" DEFAULT 'user'", col === 'source' ? " DEFAULT 'user'" : ''), (alterErr) => {
            if (alterErr) console.error(`[user_schedules] ${col} add err:`, alterErr.message);
            else console.log(`[user_schedules] ${col} column added`);
          });
        }
      }
    });
  });
}

module.exports = {
  dbGet, dbRun, dbAll,
  MAX_SCHEDULE_TITLE_LEN, MAX_SCHEDULE_TEXT_LEN, MAX_SCHEDULE_URL_LEN,
  DEFAULT_PLATFORM_SETTINGS, mergeSettings,
  normalizeOptionalText, normalizeRequiredTitle, normalizeOptionalHttpUrl, normalizeReminderMinutes,
  migrateSubscription, isClientOwnedByOtherUser, unlinkUserDevices, upsertUser, upsertDiscordUser,
  safeRedirect, sanitizeRedirectPath, initUserTables,
};
