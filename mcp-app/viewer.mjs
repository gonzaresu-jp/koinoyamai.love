import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const KIND_LABEL = {
  title: 'タイトル',
  transcript: '字幕',
  comment: 'コメント',
  chat: 'チャット',
  minutes: 'AI要約',
};

const app = new App({ name: 'koinoyamai-viewer', version: '1.0.0' }, {});
let hostCaps = {};
let lastInputArgs = {};
const viewHistory = [];
let currentState = null;

const el = {
  badge: document.getElementById('mv-view-badge'),
  toolbar: document.getElementById('mv-toolbar'),
  searchbar: document.getElementById('mv-searchbar'),
  searchInput: document.getElementById('mv-q'),
  searchMode: document.getElementById('mv-search-mode'),
  metaBar: document.getElementById('mv-meta-bar'),
  main: document.getElementById('mv-main'),
};

function clearNode(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function makeEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function safeHttpUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

function formatDuration(sec) {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return '';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => (n < 10 ? `0${n}` : String(n));
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function formatJstShort(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(raw.trim());
  if (!m) return raw.trim();
  return m[4] ? `${m[1]}/${m[2]}/${m[3]} ${m[4]}:${m[5]} JST` : `${m[1]}/${m[2]}/${m[3]}`;
}

function openExternalUrl(url) {
  const safe = safeHttpUrl(url);
  if (!safe) return;
  if (hostCaps && hostCaps.openLinks) {
    app.openLink({ url: safe }).catch(() => {
      window.open(safe, '_blank', 'noopener,noreferrer');
    });
  } else {
    window.open(safe, '_blank', 'noopener,noreferrer');
  }
}

function makeLinkBtn(label, rawUrl, primary = false, small = false) {
  const safe = safeHttpUrl(rawUrl);
  if (!safe) return null;
  const a = makeEl('a', `mv-btn${primary ? ' mv-btn-primary' : ''}${small ? ' mv-btn-sm' : ''}`, label);
  a.href = safe;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.addEventListener('click', (e) => {
    if (hostCaps && hostCaps.openLinks) {
      e.preventDefault();
      openExternalUrl(safe);
    }
  });
  return a;
}

function makeThumbnail(videoId, fallbackThumb, durationSec, linkUrl) {
  const wrap = makeEl('div', 'mv-thumb-wrap');
  const hasVid = typeof videoId === 'string' && VIDEO_ID_RE.test(videoId);
  const primarySrc = hasVid ? `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg` : safeHttpUrl(fallbackThumb);
  if (primarySrc) {
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.src = primarySrc;
    let triedFallback = false;
    img.addEventListener('error', () => {
      const fb = safeHttpUrl(fallbackThumb);
      if (!triedFallback && fb && img.src !== fb) {
        triedFallback = true;
        img.src = fb;
      } else {
        img.hidden = true;
      }
    });
    const safeLink = safeHttpUrl(linkUrl);
    if (safeLink) {
      const a = document.createElement('a');
      a.href = safeLink;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.style.display = 'block';
      a.style.width = '100%';
      a.style.height = '100%';
      a.addEventListener('click', (e) => {
        if (hostCaps && hostCaps.openLinks) {
          e.preventDefault();
          openExternalUrl(safeLink);
        }
      });
      a.appendChild(img);
      wrap.appendChild(a);
    } else {
      wrap.appendChild(img);
    }
  }
  const dur = formatDuration(durationSec);
  if (dur) {
    wrap.appendChild(makeEl('span', 'mv-thumb-dur', dur));
  }
  return wrap;
}

function canCallServerTools() {
  return Boolean(hostCaps && hostCaps.serverTools);
}

async function runTool(name, args, pushHistory = false) {
  if (!canCallServerTools()) return;
  if (pushHistory && currentState) {
    viewHistory.push(currentState);
  }
  renderLoading({ name, args });
  try {
    const result = await app.callServerTool({ name, arguments: args || {} });
    handleToolResult(result);
  } catch (err) {
    renderError(err && err.message ? err.message : 'ツール呼び出しに失敗しました');
  }
}

function extractPayload(result) {
  if (!result || typeof result !== 'object') return null;
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent;
  }
  const firstText = Array.isArray(result.content)
    ? result.content.find((c) => c && c.type === 'text' && typeof c.text === 'string')
    : null;
  if (!firstText) return null;
  try {
    return JSON.parse(firstText.text);
  } catch {
    return { message: firstText.text };
  }
}

// --- 「もっと見る」追加読み込み（検索 / 最近の配信 共通） ---

const LOADMORE_LABEL = 'もっと見る';
const LOADMORE_LOADING_LABEL = '読み込み中…';

function pageBaseArgs(keys) {
  const base = {};
  if (lastInputArgs && typeof lastInputArgs === 'object') {
    for (const key of keys) {
      const v = lastInputArgs[key];
      if (v !== undefined && v !== null && v !== '') base[key] = v;
    }
  }
  return base;
}

function initialPageSize(dataReturned, maxLimit) {
  const fromArgs = lastInputArgs && Number.isInteger(lastInputArgs.limit) && lastInputArgs.limit >= 1
    ? Math.min(lastInputArgs.limit, maxLimit)
    : 0;
  if (fromArgs >= 1) return fromArgs;
  if (Number.isInteger(dataReturned) && dataReturned >= 1) return Math.min(dataReturned, maxLimit);
  return 10;
}

function initialPageOffset() {
  return lastInputArgs && Number.isInteger(lastInputArgs.offset) && lastInputArgs.offset >= 0
    ? lastInputArgs.offset
    : 0;
}

function hasMorePages(paging) {
  if (typeof paging.total === 'number') return paging.shown < paging.total;
  return paging.lastReturned === paging.pageSize;
}

async function callPagedTool(tool, args) {
  const result = await app.callServerTool({ name: tool, arguments: args });
  const payload = extractPayload(result);
  if (!result || result.isError || (payload && payload.error)) {
    throw new Error((payload && payload.message) || 'ツール実行がエラーを返しました。');
  }
  if (!payload) throw new Error('空の応答を受け取りました。');
  return payload;
}

function appendLoadMoreBar(paging, applyPage) {
  const bar = makeEl('div', 'mv-loadmore');
  const btn = makeEl('button', 'mv-btn mv-btn-primary', LOADMORE_LABEL);
  btn.type = 'button';
  const errEl = makeEl('span', 'mv-loadmore-error', '');
  btn.addEventListener('click', async () => {
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = LOADMORE_LOADING_LABEL;
    errEl.textContent = '';
    try {
      const payload = await callPagedTool(paging.tool, {
        ...paging.baseArgs,
        limit: paging.pageSize,
        offset: paging.nextOffset,
      });
      applyPage(payload);
      if (paging.done) {
        bar.remove();
      } else {
        btn.disabled = false;
        btn.textContent = LOADMORE_LABEL;
      }
    } catch (err) {
      btn.disabled = false;
      btn.textContent = LOADMORE_LABEL;
      errEl.textContent = (err && err.message) || '追加読み込みに失敗しました。';
    }
  });
  bar.appendChild(btn);
  bar.appendChild(errEl);
  el.main.appendChild(bar);
}

function renderLoading(info) {
  el.badge.textContent = '読込中';
  clearNode(el.main);
  const label = info && info.name ? `${info.name} を実行中…` : 'データを読み込んでいます…';
  el.main.appendChild(makeEl('div', 'mv-empty', label));
}

function renderError(msg) {
  el.badge.textContent = 'エラー';
  el.searchbar.hidden = true;
  el.metaBar.hidden = true;
  renderBackButton();
  clearNode(el.main);
  el.main.appendChild(makeEl('div', 'mv-error', msg || 'データの取得に失敗しました'));
}

function renderBackButton() {
  clearNode(el.toolbar);
  if (viewHistory.length > 0) {
    const back = makeEl('button', 'mv-btn mv-btn-sm', '← 戻る');
    back.type = 'button';
    back.addEventListener('click', () => {
      const prev = viewHistory.pop();
      if (prev) renderState(prev.type, prev.data);
    });
    el.toolbar.appendChild(back);
  }
}

function makeSearchCard(h) {
  const card = makeEl('article', 'mv-card');
  card.appendChild(makeThumbnail(h.video_id, h.thumbnail_url, null, h.url));
  const body = makeEl('div', 'mv-card-body');

  const meta = makeEl('div', 'mv-card-meta');
  if (h.stream_date_jst) meta.appendChild(makeEl('span', null, formatJstShort(h.stream_date_jst)));
  meta.appendChild(makeEl('span', 'mv-pill mv-pill-brand', KIND_LABEL[h.kind] || h.kind || 'hit'));
  if (Array.isArray(h.sources)) {
    for (const src of h.sources) {
      meta.appendChild(makeEl('span', 'mv-pill', src));
    }
  }
  if (typeof h.rrf_score === 'number') {
    meta.appendChild(makeEl('span', 'mv-pill', `RRF ${h.rrf_score.toFixed(4)}`));
  }
  body.appendChild(meta);

  body.appendChild(makeEl('h3', 'mv-card-title', h.title || h.video_id || '(タイトル不明)'));
  if (h.topic) {
    body.appendChild(makeEl('div', 'mv-pill mv-pill-brand', h.topic));
  }
  if (h.excerpt) {
    body.appendChild(makeEl('p', 'mv-excerpt', h.excerpt));
  }

  const actions = makeEl('div', 'mv-actions');
  const tsLabel = typeof h.timestamp_sec === 'number'
    ? `▶ ${formatDuration(h.timestamp_sec) || '0:00'} から再生`
    : 'YouTube で開く';
  const openBtn = makeLinkBtn(tsLabel, h.url, true, true);
  if (openBtn) actions.appendChild(openBtn);

  if (canCallServerTools() && h.video_id && VIDEO_ID_RE.test(h.video_id)) {
    const detailBtn = makeEl('button', 'mv-btn mv-btn-sm', '詳細・要約');
    detailBtn.type = 'button';
    detailBtn.addEventListener('click', () => {
      runTool('get_stream_info', { stream_id: h.video_id }, true);
    });
    actions.appendChild(detailBtn);
  }
  body.appendChild(actions);
  card.appendChild(body);
  return card;
}

function formatPendingKinds(kinds) {
  if (!Array.isArray(kinds) || !kinds.length) return '';
  return kinds.map((k) => KIND_LABEL[k] || String(k)).join('・');
}

function renderSearchView(data) {
  el.badge.textContent = `アーカイブ検索 (${data.effective_mode || data.mode || 'hybrid'})`;
  el.searchbar.hidden = !canCallServerTools();
  el.searchMode.hidden = false;
  el.searchInput.placeholder = 'アーカイブを検索（例: 睡眠, 歌枠）';
  if (lastInputArgs && typeof lastInputArgs.q === 'string') el.searchInput.value = lastInputArgs.q;
  if (data.mode && ['hybrid', 'keyword', 'semantic'].includes(data.mode)) {
    el.searchMode.value = data.mode;
  }

  const hits = Array.isArray(data.hits) ? data.hits : [];
  const isPartial = Boolean(data.partial);
  const pendingLabel = isPartial ? formatPendingKinds(data.pending_kinds) : '';
  if (!data._paging) {
    data._paging = {
      tool: 'search_archive',
      baseArgs: pageBaseArgs(['q', 'author', 'mode', 'kind', 'category']),
      pageSize: initialPageSize(data.returned, 20),
      baseOffset: initialPageOffset(),
      nextOffset: initialPageOffset() + hits.length,
      shown: hits.length,
      total: typeof data.total === 'number' ? data.total : null,
      lastReturned: typeof data.returned === 'number' ? data.returned : hits.length,
      seenIds: new Set(hits.map((h) => (h && typeof h.video_id === 'string' ? h.video_id : '')).filter(Boolean)),
      done: false,
    };
  }
  const paging = data._paging;

  clearNode(el.metaBar);
  el.metaBar.hidden = false;
  const countText = isPartial
    ? `現在 ${paging.total ?? data.total ?? 0} 件中 ${paging.shown} 件表示（途中結果）`
    : `全 ${paging.total ?? data.total ?? 0} 件中 ${paging.shown} 件表示`;
  const countSpan = makeEl('span', null, countText);
  el.metaBar.appendChild(countSpan);
  if (isPartial) {
    el.metaBar.appendChild(makeEl('span', 'mv-pill', pendingLabel ? `検索中（未完了: ${pendingLabel}）` : '一部検索中'));
  }
  if (data.fallback) {
    el.metaBar.appendChild(makeEl('span', 'mv-pill', `フォールバック: ${data.semantic_status || 'keyword'}`));
  }

  clearNode(el.main);
  if (!hits.length) {
    if (isPartial) {
      const target = pendingLabel ? `一部の検索（${pendingLabel}）` : '一部の検索';
      el.main.appendChild(makeEl('div', 'mv-empty', `${target}がまだ完了していません。数秒後にもう一度検索してください。`));
      return;
    }
    el.main.appendChild(makeEl('div', 'mv-empty', '条件に一致するアーカイブが見つかりませんでした。'));
    return;
  }

  const grid = makeEl('div', 'mv-grid');
  for (const h of hits) grid.appendChild(makeSearchCard(h));
  el.main.appendChild(grid);

  if (canCallServerTools() && !paging.done && hasMorePages(paging)) {
    appendLoadMoreBar(paging, (payload) => {
      const pageHits = Array.isArray(payload.hits) ? payload.hits : [];
      const fresh = [];
      for (const h of pageHits) {
        const vid = h && typeof h.video_id === 'string' ? h.video_id : '';
        if (vid) {
          if (paging.seenIds.has(vid)) continue;
          paging.seenIds.add(vid);
        }
        fresh.push(h);
      }
      for (const h of fresh) {
        if (Array.isArray(data.hits)) data.hits.push(h);
        grid.appendChild(makeSearchCard(h));
      }
      paging.shown += fresh.length;
      paging.nextOffset += paging.pageSize;
      paging.lastReturned = pageHits.length;
      if (typeof payload.total === 'number') paging.total = payload.total;
      paging.done = pageHits.length < paging.pageSize
        || (typeof paging.total === 'number' && paging.shown >= paging.total);
      const stillPartial = isPartial || Boolean(payload.partial);
      countSpan.textContent = stillPartial
        ? `現在 ${paging.total ?? data.total ?? 0} 件中 ${paging.shown} 件表示（途中結果）`
        : `全 ${paging.total ?? data.total ?? 0} 件中 ${paging.shown} 件表示`;
    });
  }
}

function renderScheduleView(data) {
  el.badge.textContent = `配信予定 (${data.days_ahead || 7}日間)`;
  el.searchbar.hidden = true;
  if (canCallServerTools()) {
    for (const days of [7, 14, 30]) {
      const btn = makeEl('button', `mv-btn mv-btn-sm${data.days_ahead === days ? ' mv-btn-primary' : ''}`, `${days}日`);
      btn.type = 'button';
      btn.addEventListener('click', () => runTool('get_schedule', { days_ahead: days }, false));
      el.toolbar.appendChild(btn);
    }
  }

  clearNode(el.metaBar);
  el.metaBar.hidden = false;
  el.metaBar.appendChild(makeEl('span', null, `${data.timezone || 'Asia/Tokyo'} / ${data.count ?? 0} 件`));

  clearNode(el.main);
  const events = Array.isArray(data.events) ? data.events : [];
  if (!events.length) {
    el.main.appendChild(makeEl('div', 'mv-empty', '直近の配信予定はありません。'));
    return;
  }

  const list = makeEl('div', 'mv-schedule-list');
  for (const ev of events) {
    const row = makeEl('div', 'mv-schedule-item');
    const left = makeEl('div');
    const meta = makeEl('div', 'mv-card-meta');
    const pf = String(ev.platform || 'other').toLowerCase();
    meta.appendChild(makeEl('span', `mv-pill mv-pill-${pf}`, pf));
    if (ev.event_type) meta.appendChild(makeEl('span', 'mv-pill', ev.event_type));
    if (ev.start_time) meta.appendChild(makeEl('span', null, formatJstShort(ev.start_time)));
    left.appendChild(meta);
    left.appendChild(makeEl('div', 'mv-card-title', ev.title || '(予定)'));
    if (ev.description) left.appendChild(makeEl('p', 'mv-excerpt', ev.description));
    row.appendChild(left);

    const openBtn = makeLinkBtn('枠を開く', ev.url, true, true);
    if (openBtn) row.appendChild(openBtn);
    list.appendChild(row);
  }
  el.main.appendChild(list);
}

function makeStreamCard(s) {
  const card = makeEl('article', 'mv-card');
  card.appendChild(makeThumbnail(s.video_id, s.thumbnail_url, s.duration_sec, s.url));
  const body = makeEl('div', 'mv-card-body');

  const meta = makeEl('div', 'mv-card-meta');
  if (s.stream_at_jst) meta.appendChild(makeEl('span', null, formatJstShort(s.stream_at_jst)));
  if (s.has_minutes) meta.appendChild(makeEl('span', 'mv-pill mv-pill-brand', 'AI要約'));
  if (s.has_chapters) meta.appendChild(makeEl('span', 'mv-pill', 'チャプター'));
  if (s.has_transcript) meta.appendChild(makeEl('span', 'mv-pill', '字幕'));
  body.appendChild(meta);

  body.appendChild(makeEl('h3', 'mv-card-title', s.title || s.video_id));
  if (Array.isArray(s.categories) && s.categories.length) {
    const cats = makeEl('div', 'mv-chip-list');
    for (const c of s.categories) cats.appendChild(makeEl('span', 'mv-pill', c));
    body.appendChild(cats);
  }

  const actions = makeEl('div', 'mv-actions');
  const openBtn = makeLinkBtn('YouTube で開く', s.url, true, true);
  if (openBtn) actions.appendChild(openBtn);
  if (canCallServerTools() && s.video_id && VIDEO_ID_RE.test(s.video_id)) {
    const detailBtn = makeEl('button', 'mv-btn mv-btn-sm', '詳細・要約');
    detailBtn.type = 'button';
    detailBtn.addEventListener('click', () => runTool('get_stream_info', { stream_id: s.video_id }, true));
    actions.appendChild(detailBtn);
  }
  body.appendChild(actions);
  card.appendChild(body);
  return card;
}

function renderRecentStreamsView(data) {
  el.badge.textContent = '最近の配信一覧';
  el.searchbar.hidden = !canCallServerTools();
  el.searchMode.hidden = false;
  el.searchInput.placeholder = 'アーカイブを検索（例: 睡眠, 歌枠）';

  const streams = Array.isArray(data.streams) ? data.streams : [];
  if (!data._paging) {
    data._paging = {
      tool: 'get_recent_streams',
      baseArgs: pageBaseArgs(['category']),
      pageSize: initialPageSize(data.returned, 30),
      baseOffset: initialPageOffset(),
      nextOffset: initialPageOffset() + streams.length,
      shown: streams.length,
      total: typeof data.total === 'number' ? data.total : null,
      lastReturned: typeof data.returned === 'number' ? data.returned : streams.length,
      done: false,
    };
  }
  const paging = data._paging;

  clearNode(el.metaBar);
  el.metaBar.hidden = false;
  const countSpan = makeEl('span', null, `全 ${paging.total ?? data.total ?? data.returned ?? 0} 本中 ${paging.shown} 本表示`);
  el.metaBar.appendChild(countSpan);

  clearNode(el.main);
  if (!streams.length) {
    el.main.appendChild(makeEl('div', 'mv-empty', 'アーカイブが見つかりませんでした。'));
    return;
  }

  const grid = makeEl('div', 'mv-grid');
  for (const s of streams) grid.appendChild(makeStreamCard(s));
  el.main.appendChild(grid);

  if (canCallServerTools() && !paging.done && hasMorePages(paging)) {
    appendLoadMoreBar(paging, (payload) => {
      const pageStreams = Array.isArray(payload.streams) ? payload.streams : [];
      for (const s of pageStreams) {
        if (Array.isArray(data.streams)) data.streams.push(s);
        grid.appendChild(makeStreamCard(s));
      }
      paging.shown += pageStreams.length;
      paging.nextOffset = paging.baseOffset + paging.shown;
      paging.lastReturned = pageStreams.length;
      if (typeof payload.total === 'number') paging.total = payload.total;
      paging.done = pageStreams.length < paging.pageSize
        || (typeof paging.total === 'number' && paging.shown >= paging.total);
      countSpan.textContent = `全 ${paging.total ?? data.total ?? data.returned ?? 0} 本中 ${paging.shown} 本表示`;
    });
  }
}

function renderStreamInfoView(data) {
  el.badge.textContent = '配信詳細・AI要約';
  el.searchbar.hidden = true;
  el.metaBar.hidden = true;
  clearNode(el.main);

  const head = makeEl('div', 'mv-detail-head');
  head.appendChild(makeThumbnail(data.video_id, data.thumbnail_url, data.duration_sec, data.url));
  const info = makeEl('div', 'mv-card-body');
  info.appendChild(makeEl('h2', 'mv-card-title', data.title || data.video_id));
  const meta = makeEl('div', 'mv-card-meta');
  if (data.stream_at_jst) meta.appendChild(makeEl('span', null, formatJstShort(data.stream_at_jst)));
  if (typeof data.view_count === 'number') meta.appendChild(makeEl('span', 'mv-pill', `${data.view_count.toLocaleString('ja-JP')} 回視聴`));
  if (typeof data.like_count === 'number') meta.appendChild(makeEl('span', 'mv-pill', `${data.like_count.toLocaleString('ja-JP')} 高評価`));
  info.appendChild(meta);
  if (Array.isArray(data.categories) && data.categories.length) {
    const cats = makeEl('div', 'mv-chip-list');
    for (const c of data.categories) cats.appendChild(makeEl('span', 'mv-pill mv-pill-brand', c));
    info.appendChild(cats);
  }
  const actions = makeEl('div', 'mv-actions');
  const ytBtn = makeLinkBtn('YouTube で配信を開く', data.url, true, false);
  if (ytBtn) actions.appendChild(ytBtn);
  info.appendChild(actions);
  head.appendChild(info);
  el.main.appendChild(head);

  const rawChaps = data.chapters && Array.isArray(data.chapters.chapters)
    ? data.chapters.chapters
    : (Array.isArray(data.chapters) ? data.chapters : []);
  if (rawChaps.length) {
    el.main.appendChild(makeEl('h3', 'mv-section-title', `チャプター (${rawChaps.length})`));
    const chips = makeEl('div', 'mv-chip-list');
    for (const ch of rawChaps) {
      const tSec = typeof ch.time_sec === 'number' ? Math.max(0, Math.floor(ch.time_sec)) : 0;
      const href = VIDEO_ID_RE.test(data.video_id || '')
        ? `https://www.youtube.com/watch?v=${data.video_id}&t=${tSec}s`
        : data.url;
      const chip = makeLinkBtn(`${formatDuration(tSec) || '0:00'} ${ch.title || ''}`.trim(), href, false, true);
      if (chip) chips.appendChild(chip);
    }
    el.main.appendChild(chips);
  }

  const mins = Array.isArray(data.minutes) ? data.minutes : [];
  el.main.appendChild(makeEl('h3', 'mv-section-title', `AI 要約セグメント (${mins.length})`));
  if (!mins.length) {
    el.main.appendChild(makeEl('div', 'mv-empty', 'この配信の AI 要約セグメントはまだありません。'));
    return;
  }
  const list = makeEl('div', 'mv-minutes-list');
  for (const m of mins) {
    const row = makeEl('div', 'mv-minute-row');
    const top = makeEl('div', 'mv-minute-top');
    const tSec = typeof m.start_ms === 'number' && m.start_ms > 0 ? Math.floor(m.start_ms / 1000) : 0;
    const href = VIDEO_ID_RE.test(data.video_id || '')
      ? `https://www.youtube.com/watch?v=${data.video_id}${tSec > 0 ? `&t=${tSec}s` : ''}`
      : data.url;
    const tBtn = makeLinkBtn(`▶ ${formatDuration(tSec) || '0:00'}`, href, false, true);
    if (tBtn) top.appendChild(tBtn);
    if (m.topic) top.appendChild(makeEl('span', 'mv-pill mv-pill-brand', m.topic));
    row.appendChild(top);
    if (m.summary) row.appendChild(makeEl('p', 'mv-excerpt', m.summary));
    list.appendChild(row);
  }
  el.main.appendChild(list);
}

function makeTweetCard(t) {
  const card = makeEl('article', 'mv-card');
  if (t.media_type === 'image' && safeHttpUrl(t.media_url)) {
    card.appendChild(makeThumbnail(null, t.media_url, null, t.url));
  }
  const body = makeEl('div', 'mv-card-body');

  const meta = makeEl('div', 'mv-card-meta');
  meta.appendChild(makeEl('span', 'mv-pill mv-pill-twitter', '@koinoya_mai'));
  if (t.posted_at_jst) meta.appendChild(makeEl('span', null, formatJstShort(t.posted_at_jst)));
  if (t.media_type === 'image') meta.appendChild(makeEl('span', 'mv-pill mv-pill-brand', '画像'));
  else if (t.media_type === 'video') meta.appendChild(makeEl('span', 'mv-pill mv-pill-brand', '動画'));
  body.appendChild(meta);

  if (t.title) body.appendChild(makeEl('h3', 'mv-card-title', t.title));
  if (t.text) body.appendChild(makeEl('p', 'mv-tweet-text', t.text));

  const actions = makeEl('div', 'mv-actions');
  const openBtn = makeLinkBtn('X で開く', t.url, true, true);
  if (openBtn) actions.appendChild(openBtn);
  if (t.media_type === 'video' && safeHttpUrl(t.media_url)) {
    const vidBtn = makeLinkBtn('動画を開く', t.media_url, false, true);
    if (vidBtn) actions.appendChild(vidBtn);
  }
  body.appendChild(actions);
  card.appendChild(body);
  return card;
}

function renderTweetsView(data) {
  el.badge.textContent = `X (${data.account || '@koinoya_mai'})`;
  el.searchbar.hidden = !canCallServerTools();
  el.searchMode.hidden = true;
  el.searchInput.placeholder = 'メイン X の投稿を検索（空白で最新一覧）';
  el.searchInput.value = typeof data.query === 'string' ? data.query : '';

  if (canCallServerTools()) {
    for (const opt of [
      { label: 'すべて', mediaOnly: false },
      { label: 'メディアのみ', mediaOnly: true },
    ]) {
      const btn = makeEl('button', `mv-btn mv-btn-sm${Boolean(data.media_only) === opt.mediaOnly ? ' mv-btn-primary' : ''}`, opt.label);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        const q = el.searchInput.value.trim();
        lastInputArgs = { ...(q ? { q } : {}), media_only: opt.mediaOnly, limit: 10 };
        runTool('get_tweets', lastInputArgs, false);
      });
      el.toolbar.appendChild(btn);
    }
  }

  const tweets = Array.isArray(data.tweets) ? data.tweets : [];
  if (!data._paging) {
    data._paging = {
      tool: 'get_tweets',
      baseArgs: pageBaseArgs(['q', 'media_only']),
      pageSize: initialPageSize(data.returned, 30),
      baseOffset: initialPageOffset(),
      nextOffset: initialPageOffset() + tweets.length,
      shown: tweets.length,
      total: typeof data.total === 'number' ? data.total : null,
      lastReturned: typeof data.returned === 'number' ? data.returned : tweets.length,
      done: false,
    };
  }
  const paging = data._paging;

  clearNode(el.metaBar);
  el.metaBar.hidden = false;
  const countSpan = makeEl('span', null, `全 ${paging.total ?? data.total ?? tweets.length} 件中 ${paging.shown} 件表示`);
  el.metaBar.appendChild(countSpan);
  if (data.query) el.metaBar.appendChild(makeEl('span', 'mv-pill', `検索: ${data.query}`));
  if (data.media_only) el.metaBar.appendChild(makeEl('span', 'mv-pill mv-pill-brand', 'メディアのみ'));

  clearNode(el.main);
  if (!tweets.length) {
    el.main.appendChild(makeEl('div', 'mv-empty', '条件に一致する投稿が見つかりませんでした。'));
    return;
  }

  const grid = makeEl('div', 'mv-grid');
  for (const t of tweets) grid.appendChild(makeTweetCard(t));
  el.main.appendChild(grid);

  if (canCallServerTools() && !paging.done && hasMorePages(paging)) {
    appendLoadMoreBar(paging, (payload) => {
      const pageTweets = Array.isArray(payload.tweets) ? payload.tweets : [];
      for (const t of pageTweets) {
        if (Array.isArray(data.tweets)) data.tweets.push(t);
        grid.appendChild(makeTweetCard(t));
      }
      paging.shown += pageTweets.length;
      paging.nextOffset = paging.baseOffset + paging.shown;
      paging.lastReturned = pageTweets.length;
      if (typeof payload.total === 'number') paging.total = payload.total;
      paging.done = pageTweets.length < paging.pageSize
        || (typeof paging.total === 'number' && paging.shown >= paging.total);
      countSpan.textContent = `全 ${paging.total ?? data.total ?? paging.shown} 件中 ${paging.shown} 件表示`;
    });
  }
}

function renderState(type, data) {
  currentState = { type, data };
  renderBackButton();
  if (type === 'search') return renderSearchView(data);
  if (type === 'schedule') return renderScheduleView(data);
  if (type === 'recent') return renderRecentStreamsView(data);
  if (type === 'info') return renderStreamInfoView(data);
  if (type === 'tweets') return renderTweetsView(data);
  renderError('表示形式を判別できませんでした。');
}

function handleToolResult(result) {
  const payload = extractPayload(result);
  if (!result || result.isError || (payload && payload.error)) {
    return renderError((payload && payload.message) || 'ツール実行がエラーを返しました。');
  }
  if (!payload) {
    return renderError('空の応答を受け取りました。');
  }
  if (Array.isArray(payload.hits)) return renderState('search', payload);
  if (Array.isArray(payload.events)) return renderState('schedule', payload);
  if (Array.isArray(payload.streams)) return renderState('recent', payload);
  if (Array.isArray(payload.tweets)) return renderState('tweets', payload);
  if (typeof payload.video_id === 'string') return renderState('info', payload);
  renderError('未対応の結果形式です。');
}

function applyHostCtx(ctx) {
  if (!ctx || typeof ctx !== 'object') return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles && ctx.styles.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles && ctx.styles.css && ctx.styles.css.fonts) applyHostFonts(ctx.styles.css.fonts);
}

el.searchbar.addEventListener('submit', (e) => {
  e.preventDefault();
  const q = el.searchInput.value.trim();
  if (currentState && currentState.type === 'tweets') {
    const mediaOnly = Boolean(currentState.data && currentState.data.media_only);
    lastInputArgs = { ...(q ? { q } : {}), media_only: mediaOnly, limit: 10 };
    runTool('get_tweets', lastInputArgs, true);
    return;
  }
  if (!q) return;
  lastInputArgs = { q, mode: el.searchMode.value, limit: 10 };
  runTool('search_archive', { q, mode: el.searchMode.value, limit: 10 }, true);
});

app.ontoolinput = (params) => {
  lastInputArgs = (params && params.arguments) || {};
  renderLoading({ name: 'ツール' });
};
app.ontoolresult = (result) => handleToolResult(result);
app.ontoolcancelled = () => renderError('処理がキャンセルされました。');
app.onhostcontextchanged = (ctx) => applyHostCtx(ctx);

app.connect().then(() => {
  hostCaps = app.getHostCapabilities() || {};
  applyHostCtx(app.getHostContext());
}).catch((err) => {
  renderError(err && err.message ? err.message : 'ホスト接続に失敗しました');
});
