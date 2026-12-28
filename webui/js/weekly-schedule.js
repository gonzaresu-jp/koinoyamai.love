// ============================================
// フロントエンド用: 週間予定表表示スクリプト
// 管理者予定 + ユーザー予定(編集可)を混在表示
// ============================================

const USM_THUMBNAILS = [
  '/user-thumb/1.webp',
  '/user-thumb/2.webp',
  '/user-thumb/3.webp',
  '/user-thumb/4.webp',
  '/user-thumb/5.webp',
  '/user-thumb/6.webp',
  '/user-thumb/7.webp',
];

// 時間帯（time_period）→ 日本語ラベル。具体時刻が無い配信予告で使う。
const TIME_PERIOD_LABELS = {
  MORNING: '朝',
  NOON: '昼',
  EVENING: '夕方',
  NIGHT: '夜',
  LATE_NIGHT: '深夜',
};
function timePeriodLabel(period) {
  if (!period) return null;
  return TIME_PERIOD_LABELS[String(period).toUpperCase()] || null;
}

let currentWeekOffset = 0;
let currentWeekData = [];
let currentUserSchedules = [];
let currentViewMode = 'week'; // 'week' | 'month'
let currentMonthOffset = 0;

function formatLocalDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// YYYY-MM-DD は Date.parse で UTC 扱いになるため、予定表の日付はローカル00:00で生成する。
function parseLocalDate(dateStr) {
  const m = String(dateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0) : new Date(NaN);
}

function escapeHtml(text) {
  return String(text == null ? '' : text)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function formatDate(dateStr) {
  const date = parseLocalDate(dateStr);
  const month = date.getMonth() + 1;
  const day = date.getDate();
  return `${month}/${day}`;
}

function toLocalDatetimeValue(value) {
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${day}T${hh}:${mm}`;
}

function toSafeHttpUrl(raw) {
  if (!raw) return '';
  try {
    const parsed = new URL(String(raw).trim(), window.location.origin);
    const protocol = String(parsed.protocol || '').toLowerCase();
    if (protocol !== 'http:' && protocol !== 'https:') return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

function waitAuthResolved() {
  return new Promise((resolve) => {
    let count = 0;
    const timer = setInterval(() => {
      if (typeof window.__authUser !== 'undefined' || count > 20) {
        clearInterval(timer);
        resolve(window.__authUser || null);
      }
      count += 1;
    }, 200);
  });
}

const EVENTS_SNAPSHOT_TTL_MS = 60 * 1000;
let _eventsSnapshotPromise = null;
let _eventsSnapshotFetchedAt = 0;
function invalidateEventsSnapshot() {
  _eventsSnapshotPromise = null;
  _eventsSnapshotFetchedAt = 0;
}
function getEventsSnapshot() {
  const now = Date.now();
  if (!_eventsSnapshotPromise || (now - _eventsSnapshotFetchedAt) >= EVENTS_SNAPSHOT_TTL_MS) {
    _eventsSnapshotFetchedAt = now;
    _eventsSnapshotPromise = fetch('/events-snapshot.json', { cache: 'no-cache' })
      .then(r => (r.ok ? r.json() : null))
      .then(d => {
        if (d && Array.isArray(d.events) && d.rangeFrom && d.rangeTo) return d;
        invalidateEventsSnapshot();
        return null;
      })
      .catch(() => {
        invalidateEventsSnapshot();
        return null;
      });
  }
  return _eventsSnapshotPromise;
}

function buildWeekFromEventsSnapshot(snap, dateStr) {
  if (!snap) return null;
  const targetDate = parseLocalDate(dateStr);
  const dow = targetDate.getDay();
  const sunday = new Date(targetDate);
  sunday.setDate(targetDate.getDate() - dow);
  const nextSunday = new Date(sunday);
  nextSunday.setDate(sunday.getDate() + 7);
  const pad = n => String(n).padStart(2, '0');
  const fmt = d => `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const from = fmt(sunday);
  const to = fmt(nextSunday);
  if (from < snap.rangeFrom || to > snap.rangeTo) return null;
  const DAY_NAMES = ['日', '月', '火', '水', '木', '金', '土'];
  const week = Array(7).fill(null).map((_, i) => {
    const d = new Date(sunday);
    d.setDate(sunday.getDate() + i);
    return { date: formatLocalDate(d), dayOfWeek: DAY_NAMES[i], events: [] };
  });
  for (const ev of snap.events) {
    if (!ev || !ev.start_time) continue;
    if (ev.start_time >= from && ev.start_time < to) {
      const idx = new Date(ev.start_time).getDay();
      if (idx >= 0 && idx < 7) week[idx].events.push(ev);
    }
  }
  const weekStart = formatLocalDate(sunday);
  const weekMessage = (snap.weeklyMessages && snap.weeklyMessages[weekStart]) || null;
  return { week, from, to, weekMessage };
}

let _weeklyFetchCache = new Map();

async function loadWeeklySchedule(containerId = 'weekly-schedule', targetDate = new Date()) {
  const container = document.getElementById(containerId);
  if (!container) return;

  syncTodayButton();

  const dateStr = formatLocalDate(targetDate);
  const cacheKey = containerId + '_' + dateStr;

  if (_weeklyFetchCache.has(cacheKey)) {
    return _weeklyFetchCache.get(cacheKey);
  }

  const fetchPromise = (async () => {
    // 今週の日付を計算してスケルトン行を表示（week-events 内に読み込み中を表示）
    const dow = targetDate.getDay();
    const weekStart = new Date(targetDate);
    weekStart.setDate(targetDate.getDate() - dow); // 日曜スタート
    const DAY_NAMES = ['日', '月', '火', '水', '木', '金', '土'];
    let skeletonHtml = '';
    for (let i = 0; i < 7; i++) {
      const d = new Date(weekStart);
      d.setDate(weekStart.getDate() + i);
      const isToday = formatLocalDate(d) === formatLocalDate(new Date());
      const month = d.getMonth() + 1;
      const day = d.getDate();
      skeletonHtml += `<div class="${isToday ? 'week-row is-today' : 'week-row'}">
        <div class="week-header">
          <span>${DAY_NAMES[d.getDay()]}</span>
          <span class="week-date">${month}/${day}</span>
        </div>
        <div class="week-events"><div class="event none schedule-week-loading">読み込み中...</div></div>
      </div>`;
    }
    container.classList.add('weekly-list', 'is-loading');
    container.style.display = 'flex';
    container.style.width = '100%';
    container.innerHTML = skeletonHtml;

    try {
      const weekPromise = getEventsSnapshot().then(snap => {
        const hit = buildWeekFromEventsSnapshot(snap, dateStr);
        if (hit) return hit;
        return fetch(`/api/events/weekly?date=${dateStr}`).then(res => {
          if (!res.ok) throw new Error('Failed to fetch weekly events');
          return res.json();
        });
      });

      const schPromise = waitAuthResolved().then(async user => {
        if (!user) return { user: null, schedules: [] };
        const res = await fetch('/api/user/schedules', { credentials: 'include' });
        return { user, schedules: res.ok ? await res.json() : [] };
      });

      const [weekly, schResult] = await Promise.all([weekPromise, schPromise]);

      currentWeekData = weekly.week || [];
      currentUserSchedules = schResult.schedules || [];

      container.classList.remove('is-loading');
      renderWeeklyView(container, currentWeekData, currentUserSchedules);
      renderWeeklyMessage(weekly.weekMessage);
      installScheduleControls();
      toggleAddButton(Boolean(schResult.user));
      // 週間表示では年月ラベルを消す
      const _ml = document.getElementById('schedule-month-label');
      if (_ml) { _ml.textContent = ''; _ml.style.display = 'none'; }
    } catch (error) {
      console.error('Error loading weekly schedule:', error);
      container.innerHTML = '<div class="schedule-err-msg">エラーが発生しました</div>';
      renderWeeklyMessage(null);
      toggleAddButton(false);
    } finally {
      _weeklyFetchCache.delete(cacheKey);
    }
  })();

  _weeklyFetchCache.set(cacheKey, fetchPromise);
  return fetchPromise;
}

function mergeWeeklyAndUserSchedules(weekData, schedules) {
  const dateMap = new Map();
  const mergedWeek = (weekData || []).map((day) => {
    const events = (day.events || []).map((e) => ({ ...e, __kind: 'admin_event' }));
    dateMap.set(day.date, events);
    return { ...day, events };
  });

  (schedules || []).forEach((s) => {
    const dt = new Date(s.scheduled_at || s.start_time || '');
    if (!Number.isFinite(dt.getTime())) return;
    const dateKey = formatLocalDate(dt);
    if (!dateMap.has(dateKey)) return;

    const editable = Boolean(s.editable);
    dateMap.get(dateKey).push({
      __kind: 'user_schedule',
      schedule_id: s.id,
      title: s.title || s.event_title || 'マイスケジュール',
      note: s.note || '',
      url: s.url || '',
      thumbnail_url: s.thumbnail_url || '',
      start_time: s.scheduled_at || s.start_time,
      reminder_minutes: s.reminder_minutes ?? 30,
      editable,
      source: s.source || (editable ? 'user' : 'admin')
    });
  });

  mergedWeek.forEach((day) => {
    day.events.sort((a, b) => {
      const aMs = new Date(a.start_time || 0).getTime();
      const bMs = new Date(b.start_time || 0).getTime();
      return aMs - bMs;
    });
  });

  return mergedWeek;
}

function renderWeeklyView(container, weekData, schedules) {
  const today = formatLocalDate(new Date());
  const merged = mergeWeeklyAndUserSchedules(weekData, schedules);

  container.classList.add('weekly-list');
  container.style.display = 'flex';
  container.style.width = '100%';

  let html = '';
  merged.forEach((day) => {
    const isToday = day.date === today;
    const dayClass = isToday ? 'week-row is-today' : 'week-row';
    html += `<div class="${dayClass}">`;
    html += `
      <div class="week-header">
        <span>${day.dayOfWeek}</span>
        <span class="week-date">${formatDate(day.date)}</span>
      </div>
    `;

    html += '<div class="week-events">';
    if (!day.events.length) {
      html += '<div class="event none">予定なし</div>';
    } else {
      day.events.forEach((event) => {
        html += renderEventCard(event);
      });
    }
    html += '</div></div>';
  });

  container.innerHTML = html;
  window.dispatchEvent(new CustomEvent('schedule:rendered', { detail: { mode: 'week' } }));
}

function renderEventCard(event) {
  if (event.__kind === 'user_schedule') {
    const startTime = new Date(event.start_time);
    const timeStr = Number.isFinite(startTime.getTime())
      ? startTime.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone:'Asia/Tokyo' })
      : '日時未定';
    const readonly = !event.editable;
    const safeUrl = toSafeHttpUrl(event.url);
    return `
      <article class="event user-schedule has-link ${readonly ? 'readonly' : ''}" data-user-url="${safeUrl ? encodeURIComponent(safeUrl) : ''}">
        ${toSafeHttpUrl(event.thumbnail_url) ? `<div class="event-thumb"><img src="${escapeHtml(toSafeHttpUrl(event.thumbnail_url))}" alt="${escapeHtml(event.title || '')}" loading="lazy" referrerpolicy="no-referrer"></div>` : ''}
        <div class="event-info">
          <div class="schedule-item-head">
            <div class="event-time">
              <span>${timeStr}</span>
            </div>
            
            ${readonly ? '' : `<button class="schedule-edit-btn" type="button" data-schedule-edit="${escapeHtml(event.schedule_id)}"><i class="fa-regular fa-pen-to-square"></i></button>`}
          </div>
          
          <div class="schedule-note">${escapeHtml(event.title || '')}</div>
        </div>
      </article>
    `;
  }

  const eventType = event.event_type === 'video' ? 'video' : 'live';
  const url = event.url || '#';
  const thumbnail = event.thumbnail_url || '';
  let statusBadge = '';
  if (event.event_type === 'memo') {
    // メモは専用デザインで表示（リンクなし・時刻なし）
    return `
      <div class="event memo">
        <div class="event-info">
          <div>${escapeHtml(event.title).replace(/&lt;br&gt;/gi, '<br>')}</div>
          ${event.description ? `<div class="schedule-note">${escapeHtml(event.description)}</div>` : ''}
        </div>
      </div>
    `;
  }
  if (event.event_type === 'live') statusBadge = '<span class="event-status-badge live">【配信】</span>';
  else if (event.event_type === 'video') statusBadge = '<span class="event-status-badge video">【動画】</span>';
  else if (event.event_type === 'voice') statusBadge = '<span class="event-status-badge voice">【ボイス】</span>';
  else if (event.event_type === '1on1') statusBadge = '<span class="event-status-badge 1on1">【1on1】</span>';
  else statusBadge = '<span class="event-status-badge other">【その他】</span>';

  let timeDisplay = '';
  const periodLabel = timePeriodLabel(event.time_period);
  const hasSpecificTime = event.start_time && /T\d{2}:\d{2}/.test(event.start_time);
  if (!hasSpecificTime && periodLabel) {
    // 時間帯のみ判明（具体時刻は未定）→ 「夜」等のラベルを表示
    timeDisplay = `<span class="time-period-label">${periodLabel}ごろ</span>`;
  } else if (event.start_time) {
    const start = new Date(event.start_time);
    const now = new Date();
    const timeStr = start.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone:'Asia/Tokyo' });
    if (start > now && Number(event.confirmed) !== 1) {
      timeDisplay = `${timeStr} <span class="unconfirmed-badge">未定</span>`;
    } else {
      timeDisplay = timeStr;
    }
  } else {
    timeDisplay = '<span class="unconfirmed-badge">日時未定</span>';
  }

  const safeAdminUrl = toSafeHttpUrl(url);
  return `
    <article class="event ${eventType}${safeAdminUrl ? ' has-link' : ''}" ${safeAdminUrl ? `data-event-url="${encodeURIComponent(safeAdminUrl)}"` : ''}>
      ${toSafeHttpUrl(thumbnail) ? `<div class="event-thumb"><img src="${escapeHtml(toSafeHttpUrl(thumbnail))}" alt="${escapeHtml(event.title)}" loading="lazy" referrerpolicy="no-referrer"></div>` : ''}
      <div class="event-info">
        <div class="event-time">${statusBadge} ${timeDisplay}</div>
        <div class="event-title">${escapeHtml(event.title)}</div>
      </div>
    </article>
  `;
}

function getUserScheduleById(scheduleId) {
  return currentUserSchedules.find((s) => String(s.id) === String(scheduleId));
}

function ensureScheduleModal() {
  let modal = document.getElementById('user-schedule-modal');
  if (modal) return modal;

  modal = document.createElement('div');
  modal.id = 'user-schedule-modal';
  modal.className = 'user-schedule-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-labelledby', 'usm-title');
  modal.innerHTML = `
    <div class="overlay" data-close-modal="1"></div>
    <div class="content">
      <h3 class="title" id="usm-title">予定を追加</h3>
      <form id="usm-form">
        <div class="grid">
          <label class="field field-wide">
            <span>タイトル</span>
            <input type="text" id="usm-event-title" maxlength="120" required>
          </label>
          <label class="field">
            <span>日時</span>
            <input type="datetime-local" id="usm-event-time" required>
          </label>
          <label class="field">
            <span>通知(分前)</span>
            <select id="usm-reminder">
              <option value="60">60分前</option>
              <option value="30">30分前</option>
              <option value="10">10分前</option>
              <option value="5">5分前</option>
              <option value="3">3分前</option>
            </select>
          </label>
          <label class="field field-wide">
            <span>URL</span>
            <input type="url" id="usm-url" maxlength="500" placeholder="https://...">
          </label>
          <label class="field field-wide">
            <span>サムネURL</span>
            <input type="url" id="usm-thumbnail-url" maxlength="500" placeholder="https://...">
          </label>
          <div class="field field-wide">
            <span class="schedule-thumb-label">候補サムネ</span>
            <div id="usm-thumb-picker" class="usm-thumb-picker"></div>
          </div>
        </div>
        <div class="actions">
          <button type="button" class="btn danger u-hidden" id="usm-delete">削除</button>
          <button type="button" class="btn sub" data-close-modal="1">キャンセル</button>
          <button type="submit" class="btn primary" id="usm-submit">保存</button>
        </div>
      </form>
    </div>
  `;
  document.body.appendChild(modal);
  return modal;
}

function openScheduleModal(mode, schedule) {
  const user = window.__authUser;
  if (!user) {
    if (window.confirm('予定の追加・編集にはログインが必要です。\nGoogle でログインしますか？')
      && typeof window.headerLoginWithGoogle === 'function') {
      window.headerLoginWithGoogle();
    }
    return;
  }

  const modal = ensureScheduleModal();
  const form = modal.querySelector('#usm-form');
  const titleEl = modal.querySelector('#usm-event-title');
  const timeEl = modal.querySelector('#usm-event-time');
  const reminderEl = modal.querySelector('#usm-reminder');
  const urlEl = modal.querySelector('#usm-url');
  const thumbnailUrlEl = modal.querySelector('#usm-thumbnail-url');
  const deleteBtn = modal.querySelector('#usm-delete');
  const submitBtn = modal.querySelector('#usm-submit');
  const headerTitle = modal.querySelector('#usm-title');

  headerTitle.textContent = mode === 'edit' ? '予定を編集' : '予定を追加';
  deleteBtn.style.display = mode === 'edit' ? 'inline-block' : 'none';

  form.dataset.mode = mode;
  form.dataset.id = schedule?.id ? String(schedule.id) : '';
  titleEl.value = schedule?.title || '';
  timeEl.value = schedule?.scheduled_at ? toLocalDatetimeValue(schedule.scheduled_at) : '';
  reminderEl.value = String(schedule?.reminder_minutes ?? 30);
  urlEl.value = schedule?.url || '';
  thumbnailUrlEl.value = schedule?.thumbnail_url || '';

  // サムネピッカー初期化
  const thumbPickerEl = modal.querySelector('#usm-thumb-picker');
  if (thumbPickerEl) {
    thumbPickerEl.innerHTML = USM_THUMBNAILS.map((thumbUrl) =>
      `<div class="usm-thumb-item${thumbnailUrlEl.value === thumbUrl ? ' selected' : ''}" data-url="${thumbUrl}">` +
      `<img src="${thumbUrl}" alt="thumbnail" loading="lazy"></div>`
    ).join('');

    // クリックで選択
    thumbPickerEl.onclick = (e) => {
      const item = e.target.closest('.usm-thumb-item');
      if (!item) return;
      thumbPickerEl.querySelectorAll('.usm-thumb-item').forEach((el) => el.classList.remove('selected'));
      item.classList.add('selected');
      thumbnailUrlEl.value = item.dataset.url || '';
    };

    // テキスト入力と連動
    thumbnailUrlEl.oninput = () => {
      const val = thumbnailUrlEl.value.trim();
      thumbPickerEl.querySelectorAll('.usm-thumb-item').forEach((el) => {
        el.classList.toggle('selected', el.dataset.url === val);
      });
    };
  }

  let releaseFocus = null;
  const onKeydown = (e) => {
    if (e.key === 'Escape') closeHard();
  };
  const open = () => {
    modal.classList.add('is-open');
    modal.style.display = 'flex';
    setBusy(false);
    document.addEventListener('keydown', onKeydown);
    if (typeof window.maiModalFocus === 'function') {
      releaseFocus = window.maiModalFocus(modal, { initialFocus: titleEl });
    } else {
      titleEl.focus();
    }
  };
  const closeHard = () => {
    modal.classList.remove('is-open');
    modal.style.display = 'none';
    document.removeEventListener('keydown', onKeydown);
    if (releaseFocus) { releaseFocus(); releaseFocus = null; }
  };
  // 通信中は保存・削除を押せないようにする（連打で同じ予定が重複登録されるのを防ぐ）
  let busy = false;
  const setBusy = (next) => {
    busy = next;
    submitBtn.disabled = next;
    deleteBtn.disabled = next;
    submitBtn.textContent = next ? '通信中…' : '保存';
  };
  modal.querySelectorAll('[data-close-modal="1"]').forEach((el) => {
    el.onclick = closeHard;
  });

  deleteBtn.onclick = async () => {
    if (mode !== 'edit' || busy) return;
    if (!window.confirm('この予定を削除しますか？')) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/user/schedules/${form.dataset.id}`, {
        method: 'DELETE',
        credentials: 'include'
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || '削除に失敗しました');
      }
      closeHard();
      await reloadCurrentSchedule();
    } catch (e) {
      alert(e.message || '削除に失敗しました');
    } finally {
      setBusy(false);
    }
  };

  form.onsubmit = async (ev) => {
    ev.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const dt = new Date(timeEl.value);
      if (!Number.isFinite(dt.getTime())) {
        alert('日時を正しく入力してください。');
        return;
      }
      const payload = {
        title: titleEl.value.trim(),
        scheduled_at: dt.toISOString(),
        reminder_minutes: Number(reminderEl.value || 30),
        url: urlEl.value.trim() || null,
        thumbnail_url: thumbnailUrlEl.value.trim() || null
      };
      if (!payload.title) {
        alert('タイトルは必須です。');
        return;
      }

      const isEdit = mode === 'edit';
      const url = isEdit ? `/api/user/schedules/${form.dataset.id}` : '/api/user/schedules';
      const method = isEdit ? 'PUT' : 'POST';
      const res = await fetch(url, {
        method,
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || '保存に失敗しました');
      }
      closeHard();
      await reloadCurrentSchedule();
    } catch (e) {
      alert(e.message || '保存に失敗しました');
    } finally {
      setBusy(false);
    }
  };

  open();
}

// =====================
// イベントポップアップ
// =====================

let _popupCurrentCard = null;
let _releasePopupFocus = null;

function closeEventPopup() {
  const existing = document.getElementById('event-popup');
  const overlay = document.getElementById('event-popup-overlay');
  const prevCard = _popupCurrentCard;
  if (existing) {
    existing.classList.add('closing');
    existing.addEventListener('animationend', () => existing.remove(), { once: true });
  }
  if (overlay) overlay.remove();
  if (_popupCurrentCard) {
    _popupCurrentCard.classList.remove('is-expanded');
    _popupCurrentCard = null;
  }
  if (_releasePopupFocus) {
    const release = _releasePopupFocus;
    _releasePopupFocus = null;
    release();
  } else if (prevCard && prevCard.isConnected && typeof prevCard.focus === 'function') {
    try { prevCard.focus({ preventScroll: true }); } catch { prevCard.focus(); }
  }
}

function openEventPopup(card) {
  // 既存を閉じる
  closeEventPopup();

  const rawAdmin = card.getAttribute('data-event-url');
  const rawUser = card.getAttribute('data-user-url');
  let url = '';
  try {
    url = toSafeHttpUrl(rawAdmin ? decodeURIComponent(rawAdmin) : rawUser ? decodeURIComponent(rawUser) : '');
  } catch { url = ''; }

  // カード内からデータを読み取る
  const thumbEl = card.querySelector('.event-thumb img');
  const timeEl = card.querySelector('.event-time');
  // ユーザー予定のカードはタイトルを .schedule-note に出している（renderEventCard）
  const titleEl = card.querySelector('.event-title, .schedule-note');

  const thumbSrc = thumbEl ? thumbEl.src : '';
  const timeHTML = timeEl ? timeEl.innerHTML : '';
  const titleText = titleEl ? titleEl.textContent : '';

  // ポップアップHTML生成
  const popup = document.createElement('div');
  popup.id = 'event-popup';
  popup.setAttribute('role', 'dialog');
  popup.setAttribute('aria-label', titleText || '予定の詳細');
  popup.innerHTML = `
    ${toSafeHttpUrl(thumbSrc) ? `<div class="popup-thumb"><img src="${escapeHtml(toSafeHttpUrl(thumbSrc))}" alt="" loading="lazy" referrerpolicy="no-referrer"></div>` : ''}
    <div class="popup-info">
      ${timeHTML ? `<div class="popup-time">${timeHTML}</div>` : ''}
      ${titleText ? `<div class="popup-title">${escapeHtml(titleText)}</div>` : ''}
    </div>
    ${url ? `<button class="popup-link-btn" type="button">リンクを開く <i class="fa-solid fa-arrow-up-right-from-square"></i></button>` : ''}
  `;

  // オーバーレイ（背景クリックで閉じる）
  const overlay = document.createElement('div');
  overlay.id = 'event-popup-overlay';
  overlay.addEventListener('click', closeEventPopup);

  document.body.appendChild(overlay);
  document.body.appendChild(popup);

  if (url) {
    popup.querySelector('.popup-link-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      window.open(url, '_blank', 'noopener');
      closeEventPopup();
    });
  }

  // 位置計算（カードのすぐ下、画面端補正あり）
  const rect = card.getBoundingClientRect();
  const popW = popup.offsetWidth || 280;
  const popH = popup.offsetHeight || 200;
  const margin = 8;
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  // 水平: カード中央揃え → 画面端で補正
  let left = rect.left + rect.width / 2 - popW / 2;
  left = Math.max(margin, Math.min(left, vw - popW - margin));

  // 垂直: カードの下 → 下に入らなければ上に
  let top = rect.bottom + 10;
  if (top + popH > vh - margin) {
    top = rect.top - popH - 10;
  }
  top = Math.max(margin, top);

  popup.style.left = `${left}px`;
  popup.style.top = `${top}px`;

  // 吹き出し三角をカード中央に合わせる
  const cardCenterX = rect.left + rect.width / 2;
  const arrowLeft = cardCenterX - left;
  popup.style.setProperty('--arrow-left', `${Math.max(16, Math.min(arrowLeft, popW - 16))}px`);

  card.classList.add('is-expanded');
  _popupCurrentCard = card;
  _releasePopupFocus = window.maiModalFocus?.(popup, {
    initialFocus: popup.querySelector('.popup-link-btn') || popup,
    returnFocus: card,
  }) || null;
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && _popupCurrentCard) closeEventPopup();
});

function collapseAllEvents() {
  closeEventPopup();
}

function installScheduleControls() {
  const weekly = document.getElementById('weekly-schedule');
  if (!weekly || weekly.dataset.controlsInstalled === '1') return;
  weekly.dataset.controlsInstalled = '1';

  // 編集ボタン
  weekly.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-schedule-edit]');
    if (!btn) return;
    e.stopPropagation();
    const schedule = getUserScheduleById(btn.getAttribute('data-schedule-edit'));
    if (!schedule || schedule.editable === false) return;
    openScheduleModal('edit', schedule);
  });

  // イベントカードのクリック → ポップアップ表示
  weekly.addEventListener('click', (e) => {
    if (e.target.closest('[data-schedule-edit]')) return;

    const card = e.target.closest('.event.has-link[data-event-url], .event.user-schedule[data-user-url]');
    if (!card) return;
    e.stopPropagation();

    if (card.classList.contains('is-expanded')) {
      closeEventPopup();
    } else {
      openEventPopup(card);
    }
  });

  // 月間表示の日付クリック → その週の週間表示へ
  weekly.addEventListener('click', (e) => {
    // 月間表示でなければ無視
    if (currentViewMode !== 'month') return;

    const cell = e.target.closest('[data-week-date]');
    if (!cell) return;
    // イベントカードのクリックは委譲先に任せる
    if (e.target.closest('.event')) return;
    e.stopPropagation();

    const dateStr = cell.getAttribute('data-week-date');
    if (!dateStr) return;

    const clickedDate = parseLocalDate(dateStr);
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    // クリックした日が属する日曜日を求める
    const dow = clickedDate.getDay();
    const sundayOfClicked = new Date(clickedDate);
    sundayOfClicked.setDate(clickedDate.getDate() - dow);

    // 今週の日曜日を求める
    const todayDow = today.getDay();
    const sundayOfToday = new Date(today);
    sundayOfToday.setDate(today.getDate() - todayDow);

    // 何週分ずれているか
    const weekDiffMs = sundayOfClicked.getTime() - sundayOfToday.getTime();
    currentWeekOffset = Math.round(weekDiffMs / (1000 * 60 * 60 * 24 * 7));

    // ビューを週間に切り替え
    currentViewMode = 'week';
    const weekBtn = document.getElementById('view-btn-week');
    const monthBtn = document.getElementById('view-btn-month');
    if (weekBtn) weekBtn.classList.add('is-active');
    if (monthBtn) monthBtn.classList.remove('is-active');
    const addBtn = document.getElementById('week-add-user-schedule');
    if (addBtn) addBtn.style.display = 'inline-block';

    loadWeeklySchedule('weekly-schedule', clickedDate);
  });

  const addBtn = document.getElementById('week-add-user-schedule');
  if (addBtn && addBtn.dataset.bound !== '1') {
    addBtn.dataset.bound = '1';
    addBtn.addEventListener('click', () => {
      openScheduleModal('add', null);
    });
  }
}

function toggleAddButton(isLoggedIn) {
  const addBtn = document.getElementById('week-add-user-schedule');
  if (!addBtn) return;
  addBtn.style.display = 'inline-block';
  addBtn.title = isLoggedIn ? '予定を追加' : 'ログインして予定を追加';
}

function navigateWeek(direction) {
  currentWeekOffset += direction;
  const targetDate = new Date();
  targetDate.setDate(targetDate.getDate() + (currentWeekOffset * 7));
  loadWeeklySchedule('weekly-schedule', targetDate);
}

// ビューモードに応じた汎用ナビゲーション（index.php から呼ばれる）
function navigateSchedule(direction) {
  if (currentViewMode === 'month') {
    navigateMonth(direction);
  } else {
    navigateWeek(direction);
  }
}

// 週間 / 月間 切り替え
function switchViewMode(mode) {
  if (currentViewMode === mode) return;
  currentViewMode = mode;

  const weekBtn = document.getElementById('view-btn-week');
  const monthBtn = document.getElementById('view-btn-month');
  if (weekBtn) weekBtn.classList.toggle('is-active', mode === 'week');
  if (monthBtn) monthBtn.classList.toggle('is-active', mode === 'month');

  // 「+」ボタンは週間のみ表示
  const addBtn = document.getElementById('week-add-user-schedule');
  if (addBtn) addBtn.style.display = mode === 'week' ? 'inline-block' : 'none';

  // 週間モードに戻る場合はオフセットをリセット
  if (mode === 'week') {
    currentWeekOffset = 0;
    loadWeeklySchedule('weekly-schedule');
  } else {
    currentMonthOffset = 0;
    loadMonthlySchedule('weekly-schedule');
  }
}

// 現在の週/月ラベルを更新
function updateCurrentLabel() {
  const el = document.getElementById('week-current-label');
  const monthLabel = document.getElementById('schedule-month-label');
  if (currentViewMode === 'month') {
    const d = new Date();
    d.setDate(1);
    d.setMonth(d.getMonth() + currentMonthOffset);
    const y = d.getFullYear();
    const m = d.getMonth() + 1;
    if (el) el.textContent = `${y}年${m}月`;
    if (monthLabel) {
      monthLabel.textContent = `${y}年${m}月`;
      monthLabel.style.display = 'block';
    }
  } else {
    const d = new Date();
    d.setDate(d.getDate() + currentWeekOffset * 7);
    const dow = d.getDay();
    const sunStart = new Date(d);
    sunStart.setDate(d.getDate() - dow);
    const satEnd = new Date(sunStart);
    satEnd.setDate(sunStart.getDate() + 6);
    const fmt = (x) => `${x.getMonth() + 1}/${x.getDate()}`;
    if (el) el.textContent = `${fmt(sunStart)}〜${fmt(satEnd)}`;
    if (monthLabel) {
      monthLabel.textContent = '';
      monthLabel.style.display = 'none';
    }
  }
}

// 月を移動
function navigateMonth(direction) {
  currentMonthOffset += direction;
  loadMonthlySchedule('weekly-schedule');
}

// いま表示している週 / 月を読み直す
function reloadCurrentSchedule() {
  if (currentViewMode === 'month') return loadMonthlySchedule('weekly-schedule');
  const targetDate = new Date();
  targetDate.setDate(targetDate.getDate() + (currentWeekOffset * 7));
  return loadWeeklySchedule('weekly-schedule', targetDate);
}

// 今週 / 今月へ戻る（表示の種類はそのまま）
function resetToCurrent() {
  if (currentViewMode === 'month') currentMonthOffset = 0;
  else currentWeekOffset = 0;
  reloadCurrentSchedule();
}

// 「今週 / 今月に戻る」は、別の週・月を見ているときだけ出す
function syncTodayButton() {
  const btn = document.querySelector('[data-schedule-today]');
  if (!btn) return;
  const isMonth = currentViewMode === 'month';
  btn.textContent = isMonth ? '今月に戻る' : '今週に戻る';
  const hide = (isMonth ? currentMonthOffset : currentWeekOffset) === 0;
  // 押した直後に消えるとフォーカスが迷子になるため、表示の切り替えボタンへ移す
  if (hide && document.activeElement === btn) {
    document.getElementById(isMonth ? 'view-btn-month' : 'view-btn-week')?.focus({ preventScroll: true });
  }
  btn.hidden = hide;
}

function enableAutoReload(intervalMinutes = 5) {
  setInterval(() => {
    invalidateEventsSnapshot();
    reloadCurrentSchedule();
  }, intervalMinutes * 60 * 1000);
}

function addRssFeedLink() {
  const link = document.createElement('link');
  link.rel = 'alternate';
  link.type = 'application/rss+xml';
  link.title = 'まいちゃん予定表 RSS';
  link.href = '/api/events/rss';
  document.head.appendChild(link);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', addRssFeedLink);
} else {
  addRssFeedLink();
}

document.addEventListener('DOMContentLoaded', () => {
  document.body.classList.add("schedule-ready");
});

function renderWeeklyMessage(weekMessage) {
  const messageEl = document.getElementById('weekly-message');
  if (!messageEl) return;
  if (!weekMessage || !weekMessage.message) {
    messageEl.classList.add('is-empty');
    messageEl.innerHTML = '';
    return;
  }
  messageEl.classList.remove('is-empty');
  messageEl.innerHTML = `
    <div class="weekly-message-bg" aria-hidden="true"></div>
    <div class="weekly-message-inner">
      <span class="message">${escapeHtml(weekMessage.message)}</span>
    </div>
  `;
}

// =============================================
// 月間スケジュール
// =============================================

async function loadMonthlySchedule(containerId = 'weekly-schedule') {
  const container = document.getElementById(containerId);
  if (!container) return;

  syncTodayButton();

  // 対象月の計算
  const base = new Date();
  base.setDate(1);
  base.setMonth(base.getMonth() + currentMonthOffset);
  const year = base.getFullYear();
  const month = base.getMonth(); // 0-indexed

  // 月の最初の日・最後の日
  const firstDay = new Date(year, month, 1);
  const lastDay = new Date(year, month + 1, 0);

  // 表示する最初の日曜日を計算（月初を含む週の日曜）
  const startDow = firstDay.getDay(); // 0=日
  const calStart = new Date(firstDay);
  calStart.setDate(1 - startDow);

  // 表示する最後の土曜日（月末を含む週の土曜）
  const endDow = lastDay.getDay();
  const calEnd = new Date(lastDay);
  calEnd.setDate(lastDay.getDate() + (6 - endDow));

  // 週ごとに代表日を収集
  const weekDates = [];
  const cur = new Date(calStart);
  while (cur <= calEnd) {
    weekDates.push(new Date(cur));
    cur.setDate(cur.getDate() + 7);
  }

  // スケルトン表示
  container.classList.add('weekly-list');
  container.classList.remove('monthly-grid');
  container.style.display = 'block';
  container.style.width = '100%';
  container.innerHTML = `<div class="schedule-empty-msg">読み込み中...</div>`;

  updateCurrentLabel();

  try {
    // スナップショット範囲内なら 1 ファイルから即組み立て、範囲外の週だけ API 取得
    const evSnap = await getEventsSnapshot();
    const weeklyResults = await Promise.all(
      weekDates.map(async (weekMon) => {
        const dateStr = formatLocalDate(weekMon);
        const hit = buildWeekFromEventsSnapshot(evSnap, dateStr);
        if (hit) return hit;
        const res = await fetch(`/api/events/weekly?date=${dateStr}`);
        if (!res.ok) return null;
        return res.json();
      })
    );

    const user = await waitAuthResolved();
    let schedules = [];
    if (user) {
      const schRes = await fetch('/api/user/schedules', { credentials: 'include' });
      if (schRes.ok) schedules = await schRes.json();
    }

    currentUserSchedules = schedules || [];

    // 全週のデータを date -> events にまとめる
    const allDays = new Map();
    for (const result of weeklyResults) {
      if (!result || !result.week) continue;
      for (const day of result.week) {
        if (!allDays.has(day.date)) allDays.set(day.date, day);
      }
    }

    renderMonthlyView(container, allDays, schedules, year, month, calStart, calEnd);
    renderWeeklyMessage(null); // 月間ではメッセージを非表示
    installScheduleControls();
    toggleAddButton(false); // 月間では追加ボタン非表示

  } catch (error) {
    console.error('Error loading monthly schedule:', error);
    container.innerHTML = '<div class="schedule-err-msg--compact">エラーが発生しました</div>';
  }
}

function renderMonthlyView(container, allDays, schedules, year, month, calStart, calEnd) {
  const todayStr = formatLocalDate(new Date());
  const targetMonth = month; // 0-indexed

  // ユーザースケジュールを date -> events にまとめる
  const userByDate = new Map();
  (schedules || []).forEach((s) => {
    const dt = new Date(s.scheduled_at || s.start_time || '');
    if (!Number.isFinite(dt.getTime())) return;
    const key = formatLocalDate(dt);
    if (!userByDate.has(key)) userByDate.set(key, []);
    userByDate.get(key).push({
      __kind: 'user_schedule',
      schedule_id: s.id,
      title: s.title || s.event_title || 'マイスケジュール',
      note: s.note || '',
      url: s.url || '',
      thumbnail_url: s.thumbnail_url || '',
      start_time: s.scheduled_at || s.start_time,
      reminder_minutes: s.reminder_minutes ?? 30,
      editable: Boolean(s.editable),
      source: s.source || (s.editable ? 'user' : 'admin')
    });
  });

  // 曜日ヘッダー（日〜土）
  const DOW_JP = ['日', '月', '火', '水', '木', '金', '土'];
  let html = '<div class="monthly-grid">';
  html += '<div class="month-dow-header">';
  for (const d of DOW_JP) html += `<div class="month-dow-cell">${d}</div>`;
  html += '</div>';

  // 週ごとに行を生成
  const cur = new Date(calStart);
  while (cur <= calEnd) {
    html += '<div class="month-week-row">';
    for (let i = 0; i < 7; i++) {
      const cellDate = new Date(cur);
      const dateStr = formatLocalDate(cellDate);
      const isCurrentMonth = cellDate.getMonth() === targetMonth;
      const isToday = dateStr === todayStr;
      const dow = cellDate.getDay();

      let cellClass = 'month-day-cell';
      if (isToday) cellClass += ' is-today';
      if (!isCurrentMonth) cellClass += ' out-of-month';

      let numClass = 'month-day-num';
      if (dow === 0) numClass += ' is-sunday';
      if (dow === 6) numClass += ' is-saturday';
      if (isToday) numClass += ' is-today-num';

      html += `<div class="${cellClass}" data-week-date="${dateStr}">`;
      html += `<div class="${numClass}">${cellDate.getDate()}</div>`;
      html += '<div class="week-events">';

      // 管理者イベント
      const dayData = allDays.get(dateStr);
      if (dayData && dayData.events && dayData.events.length) {
        for (const ev of dayData.events) {
          html += renderEventCard({ ...ev, __kind: 'admin_event' });
        }
      }
      // ユーザースケジュール
      const userEvs = userByDate.get(dateStr) || [];
      for (const ev of userEvs) html += renderEventCard(ev);

      html += '</div>'; // .week-events
      html += '</div>'; // .month-day-cell

      cur.setDate(cur.getDate() + 1);
    }
    html += '</div>'; // .month-week-row
  }
  html += '</div>'; // .monthly-grid

  container.classList.remove('weekly-list');
  container.style.display = 'block';
  container.innerHTML = html;
  window.dispatchEvent(new CustomEvent('schedule:rendered', { detail: { mode: 'month' } }));
}

// CSP 対応: index.php のスケジュール操作ボタンを addEventListener でバインド
(function bindScheduleNavButtons() {
  function wire() {
    document.querySelectorAll('[data-schedule-nav]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const delta = parseInt(btn.getAttribute('data-schedule-nav'), 10);
        if (Number.isFinite(delta)) navigateSchedule(delta);
      });
    });
    document.querySelectorAll('[data-schedule-today]').forEach((btn) => {
      btn.addEventListener('click', resetToCurrent);
    });
    document.querySelectorAll('[data-schedule-view]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-schedule-view');
        if (mode) switchViewMode(mode);
      });
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
  else wire();
})();
