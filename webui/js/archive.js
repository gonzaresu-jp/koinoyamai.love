/**
 * アーカイブ検索ページ (/archive.php)
 *
 * データ元: /api/archive/* （routes/archive.js が 192.168.1.70:8766 の api.py へ中継）
 *  - 一覧   : /api/archive/videos
 *  - 全文検索: /api/archive/search （タイトル / 文字起こし / コメント / ライブチャット）
 *  - 統計   : /api/archive/stats
 *
 * 並び替えは一覧ではサーバ側 (ORDER BY)、検索では取得済みの結果をクライアント側で行う。
 */
(function () {
  'use strict';

  var PAGE_SIZE = 24;
  var SEARCH_LIMIT = 100; // /api/search の上限（api.py で 100 にクランプ）
  var AUTHOR_LIMIT = 20;  // ユーザー名検索は「配信数」単位でページングする
  var PAGER_WINDOW = 2; // 現在ページの前後に出す番号の数
  var DEFAULT_SORT = 'stream_at_desc';
  var SEARCH_ONLY_SORTS = ['hits_desc'];

  var KIND_LABEL = {
    title: 'タイトル',
    transcript: '文字起こし',
    comment: 'コメント',
    chat: 'チャット',
    minutes: 'AI要約',
  };
  // タイトル一致はカード見出し側でハイライトするので該当箇所リストには入れない
  var HIT_KINDS = ['transcript', 'comment', 'chat'];
  var VALID_MODES = ['hybrid', 'keyword', 'semantic'];

  var el = {};
  var state = { q: '', kind: 'all', mode: 'hybrid', category: '', sort: DEFAULT_SORT, page: 0, author: '' };
  var inFlight = null;
  // 検索はページングではなく逐次追記。groups は動画単位、offset/hasMore で「さらに読み込む」を制御する
  var searchCache = { key: '', groups: [], totalHits: 0, offset: 0, hasMore: false, loadingMore: false };

  // ---------------------------------------------------------------- utils

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /** FTS5 の snippet() は該当語を [ ] で囲んで返すので <mark> に変換する */
  function highlight(snippet) {
    return esc(snippet).replace(/\[([^\[\]]*)\]/g, function (_, inner) {
      return '<mark>' + inner + '</mark>';
    });
  }

  function formatDate(video) {
    var raw = (video && (video.stream_at_jst || video.stream_date_jst)) || '';
    var m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/.exec(raw);
    if (!m) return raw || '日付不明';
    var text = m[1] + '年' + Number(m[2]) + '月' + Number(m[3]) + '日';
    if (m[4]) text += ' ' + m[4] + ':' + m[5];
    return text;
  }

  function formatDuration(sec) {
    if (!sec || sec < 0) return '';
    var s = Math.floor(sec);
    var h = Math.floor(s / 3600);
    var mi = Math.floor((s % 3600) / 60);
    var se = s % 60;
    var pad = function (n) { return n < 10 ? '0' + n : String(n); };
    return h > 0 ? h + ':' + pad(mi) + ':' + pad(se) : mi + ':' + pad(se);
  }

  function formatCount(n) {
    if (typeof n !== 'number' || !isFinite(n)) return '';
    if (n >= 10000) return (n / 10000).toFixed(n >= 100000 ? 0 : 1).replace(/\.0$/, '') + '万';
    return n.toLocaleString('ja-JP');
  }

  function formatBytes(n) {
    if (typeof n !== 'number' || !isFinite(n) || n <= 0) return '';
    var gb = n / 1024 / 1024 / 1024;
    return gb >= 1 ? gb.toFixed(1) + ' GB' : Math.max(1, Math.round(n / 1024 / 1024)) + ' MB';
  }

  function videoUrl(id) {
    return 'https://www.youtube.com/watch?v=' + encodeURIComponent(String(id == null ? '' : id));
  }

  function safeHttpUrl(raw, fallback) {
    var candidate = String(raw == null ? '' : raw).trim();
    if (!candidate) return fallback;
    try {
      var parsed = new URL(candidate, location.href);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return fallback;
      return parsed.href;
    } catch (_) {
      return fallback;
    }
  }

  function withQueryParam(raw, key, value, fallback) {
    var safe = safeHttpUrl(raw, fallback);
    try {
      var parsed = new URL(safe);
      parsed.searchParams.set(key, String(value));
      return parsed.href;
    } catch (_) {
      return fallback;
    }
  }

  function timeUrlFrom(raw, id, ms) {
    var fallback = videoUrl(id);
    var base = safeHttpUrl(raw, fallback);
    if (typeof ms !== 'number' || !isFinite(ms) || ms <= 0) return base;
    return withQueryParam(base, 't', Math.floor(ms / 1000) + 's', fallback);
  }

  function timeUrl(id, ms) {
    return timeUrlFrom(videoUrl(id), id, ms);
  }

  function timeLabel(ms) {
    if (typeof ms !== 'number' || ms <= 0) return '0:00';
    return formatDuration(Math.floor(ms / 1000));
  }

  // ---------------------------------------------------------------- render

  function thumbHtml(video) {
    var id = video.video_id;
    var url = safeHttpUrl(video.url, videoUrl(id));
    var safeId = encodeURIComponent(String(id == null ? '' : id));
    var dur = formatDuration(video.duration_sec);
    // まず YouTube の CDN（ブラウザ/CFにキャッシュされる）、失敗したらローカルのアーカイブ画像
    return '<a class="ar-thumb" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer"'
      + ' aria-label="' + esc(video.title || id) + ' をYouTubeで開く">'
      + '<img loading="lazy" decoding="async" width="480" height="270"'
       + ' src="https://i.ytimg.com/vi/' + esc(safeId) + '/mqdefault.jpg"'
       + ' data-fallback="/api/archive/thumbnail/' + esc(safeId) + '"'
      + ' alt="" />'
      + '<span class="ar-veil" aria-hidden="true"></span>'
      + '<span class="ar-play" aria-hidden="true"><i class="fa-solid fa-play"></i></span>'
      + (dur ? '<span class="ar-dur">' + esc(dur) + '</span>' : '')
      + '</a>';
  }

  function metaHtml(video) {
    var bits = [];
    var views = formatCount(video.view_count);
    if (views) bits.push('<span><i class="fa-regular fa-eye"></i> ' + esc(views) + '</span>');
    var likes = formatCount(video.like_count);
    if (likes) bits.push('<span><i class="fa-regular fa-heart"></i> ' + esc(likes) + '</span>');
    // 動画サイズは、サイズ順に並べているときだけ基準として見せる
    if (state.sort.indexOf('size_') === 0) {
      bits.push('<span title="保存している動画のサイズ"><i class="fa-regular fa-hard-drive" aria-hidden="true"></i> '
        + (formatBytes(video.file_size_bytes) || 'サイズ不明') + '</span>');
    }
    return '<div class="ar-meta">' + bits.join('') + '</div>';
  }

  function catsHtml(cats) {
    var items = (cats || []).map(function (c) {
      var on = state.category === c;
      return '<button type="button" class="ar-cat' + (on ? ' is-active' : '') + '" data-category="' + esc(c) + '"'
        + ' aria-pressed="' + on + '" title="' + (on ? 'カテゴリの絞り込みを解除' : 'このカテゴリで絞り込む') + '">' + esc(c) + '</button>';
    });
    return '<div class="ar-cats">' + items.join('') + '</div>';
  }

  function hitRowHtml(hit) {
    var id = hit.video_id;
    var url;
    var label;
    var safeHitUrl = (typeof hit.url === 'string' && /^https?:\/\//i.test(hit.url)) ? hit.url : '';
    if (hit.kind === 'transcript' || hit.kind === 'minutes') {
      url = timeUrlFrom(safeHitUrl, id, hit.start_ms);
      label = timeLabel(hit.start_ms);
    } else if (hit.kind === 'chat') {
      url = timeUrlFrom(safeHitUrl, id, hit.offset_ms);
      label = timeLabel(hit.offset_ms);
    } else {
      url = hit.comment_id
        ? withQueryParam(videoUrl(id), 'lc', hit.comment_id, videoUrl(id))
        : videoUrl(id);
      label = 'コメント';
    }
    var action = label === 'コメント' ? 'コメントを YouTube で開く' : label + ' から YouTube で再生';
    var kindBadge = '<span class="ar-hit-kind ar-kind-' + esc(hit.kind) + '">' + esc(KIND_LABEL[hit.kind] || hit.kind) + '</span>';
    var badge = '';
    var isChat = hit.kind === 'chat';
    if (isChat && hit.msg_type === 'superchat') {
      badge = '<span class="ar-hit-sc" title="スーパーチャット">SC' + (hit.amount_text ? '<b>' + esc(hit.amount_text) + '</b>' : '') + '</span>';
    } else if (isChat && hit.msg_type === 'supersticker') {
      badge = '<span class="ar-hit-sc" title="スーパーステッカー">SS</span>';
    } else if (isChat && hit.msg_type === 'membership') {
      badge = '<span class="ar-hit-member" title="メンバーシップ加入">メンバー</span>';
    } else if (isChat && hit.is_member === 1) {
      badge = '<span class="ar-hit-member" title="メンバー">メンバー</span>';
    }
    var author = (isChat && hit.author) ? '<span class="ar-hit-author">' + esc(hit.author) + '</span>' : '';
    return '<li class="ar-hit">'
      + '<div class="ar-hit-head">'
      + kindBadge
      + (badge ? '<span class="ar-hit-extras">' + badge + author + '</span>' : author)
      + '<span class="ar-hit-at">' + esc(label) + '</span>'
      + '</div>'
      + '<p class="ar-hit-text">' + (hit.kind === 'minutes' ? esc(hit.snippet || hit.text || '') : highlight(hit.snippet || hit.text || '')) + '</p>'
      + '<a class="ar-hit-url" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">'
      + '<i class="fa-solid fa-play" aria-hidden="true"></i> ' + esc(action) + '</a>'
      + '</li>';
  }

  /** 該当箇所。2件目以降は details で折りたたむ */
  function hitsHtml(hits) {
    if (!hits.length) return '';
    // author 検索では配信ごとの総発言数(video_hit_total)が付くので「抜粋」であることを示す
    var total = hits[0] && hits[0].video_hit_total;
    var countText = (total && total > hits.length)
      ? hits.length + ' 件を抜粋 <span class="ar-hits-total">/ この配信で ' + total.toLocaleString('ja-JP') + ' 件</span>'
      : hits.length + ' 件';
    var head = '<div class="ar-hits-title"><i class="fa-solid fa-quote-left"></i> 該当箇所 ' + countText + '</div>';
    var first = '<ul class="ar-hit-list">' + hitRowHtml(hits[0]) + '</ul>';
    var rest = '';
    if (hits.length > 1) {
      rest = '<details class="ar-more">'
        + '<summary><span class="ar-more-open">残り ' + (hits.length - 1) + ' 件を表示</span>'
        + '<span class="ar-more-close">折りたたむ</span>'
        + '<i class="fa-solid fa-chevron-down" aria-hidden="true"></i></summary>'
        + '<ul class="ar-hit-list">' + hits.slice(1).map(hitRowHtml).join('') + '</ul>'
        + '</details>';
    }
    return '<div class="ar-hits">' + head + first + rest + '</div>';
  }

  /** カード共通部分: サムネイル → 日付 → タイトル → URL（→ 該当箇所） */
  function cardHtml(video, opts) {
    opts = opts || {};
    var url = safeHttpUrl(video.url, videoUrl(video.video_id));
    var titleHtml = opts.titleSnippet
      ? highlight(opts.titleSnippet)
      : esc(video.title || '(タイトル不明)');
    var badge = opts.titleSnippet
      ? '<span class="ar-badge"><i class="fa-solid fa-check"></i> タイトル一致</span>'
      : '';
    var hits = opts.hitsHtml || '';
    return '<article class="ar-card' + (hits ? ' has-hits' : '') + '" data-video="' + esc(video.video_id) + '" data-title="' + esc(video.title || '') + '">'
      + thumbHtml(video)
      + '<div class="ar-body">'
      + '<div class="ar-date"><i class="fa-regular fa-calendar"></i> ' + esc(formatDate(video)) + badge + '</div>'
      + '<h2 class="ar-title">' + titleHtml + '</h2>'
      + catsHtml(video.categories)
      + '<div class="ar-badges"></div>'
      + metaHtml(video)
      + '<a class="ar-url" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">'
      + '<i class="fa-brands fa-youtube" aria-hidden="true"></i><span>YouTube で開く</span></a>'
      + hits
      + '</div></article>';
  }

  function renderCards(html) {
    el.results.innerHTML = html;
    el.results.querySelectorAll('img[data-fallback]').forEach(function (img) {
      img.addEventListener('error', function onErr() {
        img.removeEventListener('error', onErr);
        var fb = img.getAttribute('data-fallback');
        img.removeAttribute('data-fallback');
        if (fb) img.src = fb;
      });
    });
    // ページ移動などでカードを再構築したとき、確定済みバッジをキャッシュから再描画する
    // （badgeRendered が残っていると applyBadges がスキップして表示が消える）。
    el.results.querySelectorAll('.ar-card[data-video]').forEach(function (card) {
      badgeRendered[card.getAttribute('data-video')] = false;
    });
    renderBadgeLine();
    applyBadges();
  }

  // 要約・字幕などの付加情報バッジ
  // minutes はローカルDB一括、transcript はアーカイブAPIから動画単位で判定する。
  var badgeCache = {}; // video_id -> { has_minutes, has_transcript }
  var badgeRendered = {}; // video_id -> true（バッジ描画済み）

  function badgeMark(videoId, key, value) {
    badgeCache[videoId] = badgeCache[videoId] || {};
    badgeCache[videoId][key] = value;
  }

  /** 要約・字幕の両方が確定したか（表示すべきバッジが無いときも確定扱いにする） */
  function badgeDecided(id) {
    var info = badgeCache[id];
    if (!info) return false;
    return Object.prototype.hasOwnProperty.call(info, 'has_minutes')
      && Object.prototype.hasOwnProperty.call(info, 'has_transcript')
      && Object.prototype.hasOwnProperty.call(info, 'has_chapters');
  }

  function renderBadgeLine() {
    var cards = el.results.querySelectorAll('.ar-card[data-video]');
    cards.forEach(function (card) {
      var id = card.getAttribute('data-video');
      var info = badgeCache[id];
      if (!info) return;
      var parts = [];
      if (info.has_minutes) parts.push('<span class="ar-badge ar-badge-minutes" data-minutes="1" role="button" tabindex="0" title="要約を表示"><i class="fa-solid fa-file-lines"></i> 要約<i class="fa-solid fa-chevron-right ar-badge-go" aria-hidden="true"></i></span>');
      if (info.has_chapters) parts.push('<span class="ar-badge ar-badge-chapters" data-chapters="1" role="button" tabindex="0" title="タイムスタンプを表示"><i class="fa-solid fa-list-ul"></i> タイムスタンプ<i class="fa-solid fa-chevron-right ar-badge-go" aria-hidden="true"></i></span>');
      if (info.has_transcript) {
        // YouTube自動字幕は赤、whisper など生成字幕は従来の緑で色を分ける。
        var yt = info.transcript_source === 'youtube_auto';
        var trTitle = yt ? 'YouTube自動字幕' : (info.transcript_source ? '生成字幕（' + info.transcript_source + '）' : '字幕');
        parts.push('<span class="ar-badge ar-badge-transcript' + (yt ? ' ar-badge-transcript-yt' : '') + '" title="' + esc(trTitle) + '"><i class="fa-solid fa-closed-captioning"></i> 字幕あり</span>');
      }
      var slot = card.querySelector('.ar-badges');
      var current = slot ? slot.innerHTML : '';
      var next = parts.join('');
      if (current !== next) {
        if (slot) slot.innerHTML = next;
        if (next) badgeRendered[id] = false; // 更新の余地を残す（字幕が後から届く場合）
      }
      // 両方の判定が揃ったら確定し、以後の再判定対象から外す
      if (badgeDecided(id)) badgeRendered[id] = true;
    });
  }

  /** 表示中のカードについて、要約・字幕の有無を判定してバッジを表示する */
  // バッジ判定を「画面に表示されたカードだけ」に遅延する。
  // 以前はページ内の全カード（最大 PAGE_SIZE 本）の字幕/チャプターを即座に問い合わせていたため、
  // 1ページで 200 本の上流リクエストが発生し SQLite/Python サーバが詰まっていた。
  // IntersectionObserver で可視になったカードだけ判定するようにし、上流負荷を 1/5 以下に抑える。
  var badgeObserver = null;
  function applyBadges() {
    if (badgeObserver) { try { badgeObserver.disconnect(); } catch (e) {} badgeObserver = null; }
    var cards = el.results.querySelectorAll('.ar-card[data-video]');
    var pending = [];
    var seen = {};
    cards.forEach(function (card) {
      var id = card.getAttribute('data-video');
      if (!id || seen[id]) return;
      seen[id] = 1;
      if (badgeRendered[id] || badgeDecided(id)) return;
      pending.push({ id: id, card: card });
    });
    if (!pending.length) return;

    // minutes はスナップショットで未確定のカードだけローカルDB一括判定する
    var needMinutesIds = pending
      .map(function (p) { return p.id; })
      .filter(function (id) {
        var info = badgeCache[id];
        return !info || !Object.prototype.hasOwnProperty.call(info, 'has_minutes');
      });
    if (needMinutesIds.length) {
      fetch('/api/archive/minutes?ids=' + encodeURIComponent(needMinutesIds.join(',')))
        .then(function (r) { return r.json(); })
        .then(function (data) {
          var flags = (data && data.flags) || {};
          needMinutesIds.forEach(function (id) { badgeMark(id, 'has_minutes', !!(flags[id] && flags[id].has_minutes)); });
          renderBadgeLine();
        })
        .catch(function () {
          needMinutesIds.forEach(function (id) { badgeMark(id, 'has_minutes', false); });
          renderBadgeLine();
        });
    }

    // 可視になったカードだけ判定する（字幕・チャプターは上流APIなので遅延）
    if (!('IntersectionObserver' in window)) {
      // フォールバック: 全部判定（旧挙動）
      pending.forEach(function (p) { checkOneBadge(p.id); });
      return;
    }
    badgeObserver = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        var card = entry.target;
        var id = card.getAttribute('data-video');
        if (!id || badgeRendered[id] || badgeDecided(id)) return;
        badgeObserver.unobserve(card);
        checkOneBadge(id);
      });
    }, { root: null, rootMargin: '200px', threshold: 0.01 });
    pending.forEach(function (p) { badgeObserver.observe(p.card); });
  }

  /** 1本分のバッジ判定（minutes は applyBadges で一括バッチ済み） */
  function checkOneBadge(id) {
    if (badgeRendered[id] || badgeDecided(id)) return;

    // 字幕（上流API。遅延ロードで可視カードだけ問い合わせる）
    (function (vid) {
      fetch('/api/archive/transcript/' + encodeURIComponent(vid))
        .then(function (r) { return r.json().catch(function () { return {}; }); })
        .then(function (data) {
          badgeMark(vid, 'has_transcript', !!(data && data.has_transcript));
          badgeMark(vid, 'transcript_source', (data && data.source) || null);
        })
        .catch(function () {
          badgeMark(vid, 'has_transcript', false);
          badgeMark(vid, 'transcript_source', null);
        })
        .then(function () { renderBadgeLine(); });
    })(id);

    // チャプター
    (function (vid) {
      fetch('/api/archive/chapters/' + encodeURIComponent(vid))
        .then(function (r) { return { status: r.status }; })
        .then(function (r) { badgeMark(vid, 'has_chapters', r.status === 200); })
        .catch(function () { badgeMark(vid, 'has_chapters', false); })
        .then(function () { renderBadgeLine(); });
    })(id);
  }

  // ------------------------------------------------ タイムスタンプ ポップアップ
  // カードの「タイムスタンプ」バッジを押すとチャプター一覧をモーダル表示する。
  // チャプターの時刻を押すとYouTube の該当時刻 (t=<秒>) へ遷移する。

  var chapModal = null;
  var chapDataCache = {}; // video_id -> chapters[]

  /** 動画のチャプター一覧を取得（キャッシュあり） */
  function fetchChapters(vid) {
    if (chapDataCache[vid]) return Promise.resolve(chapDataCache[vid]);
    return fetch('/api/archive/chapters/' + encodeURIComponent(vid))
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (data) {
        chapDataCache[vid] = (data && data.chapters) || [];
        return chapDataCache[vid];
      })
      .catch(function (err) { chapDataCache[vid] = null; throw err; });
  }

  var badgeOpener = null; // モーダルを開いたバッジ { el, vid, cls }

  /** モーダルの共通枠を作る。本文要素を返す */
  function openModalShell(vid, headLabel, headIcon) {
    var card = el.results.querySelector('.ar-card[data-video="' + CSS.escape(vid) + '"]');
    var title = card ? card.getAttribute('data-title') : '';

    closeChapterPopup();

    // 背景オーバーレイ（タップで閉じる）
    var overlay = document.createElement('div');
    overlay.className = 'ar-chap-overlay';

    chapModal = document.createElement('div');
    chapModal.className = 'ar-chap';
    chapModal.setAttribute('role', 'dialog');
    chapModal.setAttribute('aria-modal', 'true');
    chapModal.setAttribute('aria-label', headLabel + (title ? ': ' + title : ''));

    // サムネイル（YouTube CDN。失敗したらローカルアーカイブ画像へフォールバック）
    var scene = '';
    if (vid) {
      scene = '<div class="ar-chap-scene">'
        + '<img src="https://i.ytimg.com/vi/' + esc(vid) + '/hqdefault.jpg"'
        + ' data-fallback="/api/archive/thumbnail/' + esc(vid) + '"'
        + ' alt="" />'
        + '<span class="ar-chap-scene-veil" aria-hidden="true"></span>'
        + '</div>';
    }

    chapModal.innerHTML = scene
      + '<div class="ar-chap-head">'
      + '<span class="ar-chap-title"><i class="fa-solid ' + headIcon + '"></i> ' + headLabel + '</span>'
      + '<button type="button" class="ar-chap-close" aria-label="閉じる">&times;</button></div>'
      + '<div class="ar-chap-video"><a href="' + esc(videoUrl(vid)) + '" target="_blank" rel="noopener noreferrer">'
      + esc(title || vid) + '</a></div>'
      + '<div class="ar-chap-body"><div class="ar-chap-loading">読み込み中…</div></div>';

    overlay.appendChild(chapModal);
    document.body.appendChild(overlay);

    // 背景のスクロールを止める（ポップアップ内スクロールだけ有効）
    document.documentElement.classList.add('ar-chap-lock');
    document.body.classList.add('ar-chap-lock');

    // スクロール連鎖防止
    chapModal.style.overscrollBehavior = 'contain';

    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) closeChapterPopup();
    });

    chapModal.querySelector('.ar-chap-close').addEventListener('click', function () { closeChapterPopup(); });
    chapModal.querySelectorAll('img[data-fallback]').forEach(function (img) {
      img.addEventListener('error', function onErr() {
        img.removeEventListener('error', onErr);
        var fb = img.getAttribute('data-fallback');
        img.removeAttribute('data-fallback');
        if (fb) img.src = fb;
      });
    });

    // Esc で閉じる
    chapModal._esc = function (e) { if (e.key === 'Escape') closeChapterPopup(); };
    document.addEventListener('keydown', chapModal._esc);

    // フォーカスを閉じるボタンへ移し、閉じたら押したバッジへ戻す（modal-focus.js）
    var closeBtn = chapModal.querySelector('.ar-chap-close');
    if (typeof window.maiModalFocus === 'function') {
      chapModal._release = window.maiModalFocus(chapModal, { initialFocus: closeBtn });
    } else {
      closeBtn.focus();
    }

    return chapModal.querySelector('.ar-chap-body');
  }

  // ------------------------------------------------ YTコメント用コピー
  // YouTube は「行頭が m:ss / h:mm:ss」のときだけ時刻をリンク化する。
  // したがって貼り付け用テキストは「時刻 タイトル」の行形式で組み立てる（番号や記号は足せない）。
  var copyStore = { chapters: '', minutes: '' };

  function ytTs(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    var p = function (n) { return n < 10 ? '0' + n : String(n); };
    return h ? h + ':' + p(m) + ':' + p(s) : m + ':' + p(s);
  }

  // 貼り付け文面の桁揃え。YouTube はコメント中の「半角スペース連続」を潰すため、
  // 余白には改行されない NBSP(U+00A0) を使う。時刻直後の半角スペースは
  // タイムスタンプのリンク判定に必要なので1つだけ残す。
  function repeatNbsp(n) {
    var out = '';
    for (var i = 0; i < n; i++) out += '\u00a0';
    return out;
  }

  function maxTsWidth(times) {
    var maxW = 0;
    for (var i = 0; i < times.length; i++) {
      var len = times[i] ? String(times[i]).length : 0;
      if (len > maxW) maxW = len;
    }
    return maxW;
  }

  // entries: [{t:'1:07', mark:'▶ ', title:'…', major:true}] → 記号→時刻→タイトルのコメント用テキスト。
  // major:true の行の前に空行を入れて大枠ごとに区切る。時刻の前後は必ず空白を残す
  // （YT は前後が空白で囲まれた時刻をリンク化する。記号を直後に付けるとリンクが外れる）。
  function buildCopyText(entries) {
    var w = maxTsWidth(entries.map(function (e) { return e.t; }));
    var out = [];
    entries.forEach(function (e, i) {
      var t = String(e.t || '');
      if (i > 0 && e.major) out.push('');
      out.push((e.mark || '') + t + ' ' + repeatNbsp(w - t.length) + (e.title || ''));
    });
    return out.join('\n');
  }

  // タイムスタンプを大枠(▶)と詳細(└)に分ける。
  //  - 最初の章は必ず大枠
  //  - 前の章から長く空いた箇所（10分以上、かつ平均間隔の1.5倍以上）を大枠にする
  //  - 大枠が1本しか無く、章が6本以上ある場合は間隔の大きい上位3本を大枠にする
  // 時刻の小さい方から見ても、大きな区切りだけ先に目に入るようにするため。
  var MAJOR_MIN_GAP_SEC = 600;
  function markMajorChapters(list) {
    var n = list.length;
    var major = [];
    var i;
    for (i = 0; i < n; i++) major.push(false);
    if (!n) return major;
    major[0] = true;
    if (n < 2) return major;
    var gaps = [], sum = 0;
    for (i = 1; i < n; i++) {
      var g = Math.max(0, (Number(list[i].time_sec) || 0) - (Number(list[i - 1].time_sec) || 0));
      gaps.push(g);
      sum += g;
    }
    var thresh = Math.max(MAJOR_MIN_GAP_SEC, (sum / gaps.length) * 1.5);
    var count = 1;
    for (i = 0; i < gaps.length; i++) {
      if (gaps[i] >= thresh) { major[i + 1] = true; count++; }
    }
    if (count < 2 && n >= 6) {
      var order = gaps.map(function (g, idx) { return { g: g, idx: idx }; })
        .sort(function (a, b) { return b.g - a.g; });
      for (var k = 0; k < 3 && k < order.length; k++) major[order[k].idx + 1] = true;
    }
    return major;
  }

  function legacyCopy(text) {
    return new Promise(function (resolve, reject) {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '0';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      ok ? resolve() : reject(new Error('copy failed'));
    });
  }

  // Electron（まいちゃん通知アプリ）は clipboard 書込権限を拒否して writeText が
  // reject するため、必ず execCommand フォールバックを試す
  function copyToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(function () {
        return legacyCopy(text);
      });
    }
    return legacyCopy(text);
  }

  function copyToolbarHtml(kind) {
    return '<div class="ar-toolbar">'
      + '<button type="button" class="ar-copy-btn" data-copy-kind="' + kind + '">'
      + '<i class="fa-solid fa-copy" aria-hidden="true"></i> コメント用にコピー</button>'
      + '<span class="ar-copy-note">▶が大枠 └が詳細・大枠ごとに空行・時刻の前後に空白＝YouTubeでリンク化</span>'
      + '<details class="ar-copy-preview"><summary>貼り付け用テキストを見る</summary><pre></pre></details>'
      + '</div>';
  }

  function wireCopyToolbar(root, kind) {
    var btn = root.querySelector('[data-copy-kind="' + kind + '"]');
    if (!btn) return;
    var pre = root.querySelector('.ar-copy-preview pre');
    if (pre) pre.textContent = copyStore[kind] || '';
    btn.addEventListener('click', function () {
      var text = copyStore[kind] || '';
      if (!text) return;
      var label = btn.innerHTML;
      var restore = function (msg) {
        btn.innerHTML = msg;
        setTimeout(function () { btn.innerHTML = label; }, 2000);
      };
      copyToClipboard(text).then(function () {
        btn.classList.add('is-copied');
        restore('<i class="fa-solid fa-check" aria-hidden="true"></i> コピーしました');
      }).catch(function () {
        var det = root.querySelector('.ar-copy-preview');
        if (det) {
          det.open = true;
          var preEl = det.querySelector('pre');
          if (preEl && window.getSelection && document.createRange) {
            try {
              var range = document.createRange();
              range.selectNodeContents(preEl);
              var sel = window.getSelection();
              sel.removeAllRanges();
              sel.addRange(range);
            } catch (e) {}
          }
        }
        restore('コピー失敗（下を選択してCtrl+C）');
      });
    });
  }

  /** チャプター一覧をモーダル表示する */
  function showChapterPopup(vid) {
    var body = openModalShell(vid, 'タイムスタンプ', 'fa-list-ul');

    fetchChapters(vid).then(function (list) {
      if (!chapModal || chapModal.dataset.done) return;
      if (!list || !list.length) {
        body.innerHTML = '<div class="ar-chap-empty">タイムスタンプがありません</div>';
        return;
      }
      // サーバー側で2階層生成済み(major フラグ付き)ならそれを優先。
      // 無い動画(旧txt)は従来どおり時刻間隔から大枠を推定する。
      var hasServerMajor = list.length > 0 && list.every(function (c) {
        return typeof c.major === 'boolean';
      });
      var major = hasServerMajor
        ? list.map(function (c) { return !!c.major; })
        : markMajorChapters(list);
      var chapEntries = list.map(function (ch, i) {
        return {
          t: ytTs(ch.time_sec),
          // 詳細は記号を1字右へずらして階層を見せる
          mark: major[i] ? '▶ ' : '　└ ',
          major: major[i],
          title: ch.title || '',
        };
      });
      copyStore.chapters = buildCopyText(chapEntries);
      body.innerHTML = copyToolbarHtml('chapters') + '<div class="ar-chap-list"></div>';
      body.style.setProperty('--ar-time-w',
        maxTsWidth(chapEntries.map(function (e) { return e.t; })) + 'ch');
      var listEl = body.querySelector('.ar-chap-list');
      list.forEach(function (ch, i) {
        var a = document.createElement('a');
        a.className = 'ar-chap-item' + (major[i] ? ' is-major' : ' is-sub');
        a.href = 'https://www.youtube.com/watch?v=' + encodeURIComponent(vid) + '&t=' + ch.time_sec + 's';
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        var t = document.createElement('span');
        t.className = 'ar-chap-time';
        t.textContent = ytTs(ch.time_sec);
        var mk = document.createElement('span');
        mk.className = 'ar-chap-mark';
        mk.textContent = major[i] ? '▶' : '└';
        var l = document.createElement('span');
        l.className = 'ar-chap-label';
        l.textContent = ch.title || '';
        a.appendChild(mk);
        a.appendChild(t);
        a.appendChild(l);
        listEl.appendChild(a);
      });
      wireCopyToolbar(body, 'chapters');
    }).catch(function () {
      if (!chapModal) return;
      body.innerHTML = '<div class="ar-chap-empty">読み込めませんでした</div>';
    });
  }

  /** 要約の1行。章(section)配下のトピックは isChild=true で階層表示する。
      トピック行は高さが伸びるため facts は既定で畳み、行全体はリンクにしない
      （行内に開閉可能な facts を置くため）。ジャンプは時刻とトピックの2箇所。 */
  function minItemHtml(vid, s, isChild) {
    var href = esc(timeUrlFrom(s.url, vid, s.start_ms));
    var facts = (s.facts || []).map(function (f) {
      return '<li>' + esc(f) + '</li>';
    }).join('');
    var factsBox = facts
      ? '<details class="ar-min-facts-box"><summary>明言した事実 ' + (s.facts || []).length + '件</summary>'
        + '<ul class="ar-min-facts">' + facts + '</ul></details>'
      : '';
    return '<div class="ar-min-item' + (isChild ? ' ar-min-child' : '') + '">'
      + '<a class="ar-min-time" href="' + href + '" target="_blank" rel="noopener noreferrer">' + esc(timeLabel(s.start_ms)) + '</a>'
      + '<span class="ar-min-body">'
      + (s.topic ? '<a class="ar-min-topic" href="' + href + '" target="_blank" rel="noopener noreferrer">' + esc(s.topic) + '</a>' : '')
      + (s.summary ? '<span class="ar-min-text">' + esc(s.summary) + '</span>' : '')
      + factsBox
      + '</span></div>';
  }

  /** 要約（章＞トピックの階層）をモーダル表示する。section 無しの旧データは従来どおりフラット */
  function showSummaryPopup(vid) {
    var body = openModalShell(vid, '要約', 'fa-file-lines');

    fetch('/api/archive/minutes/' + encodeURIComponent(vid))
      .then(function (r) { return r.status === 404 ? null : r.json(); })
      .then(function (data) {
        if (!chapModal || chapModal.dataset.done) return;
        var segs = (data && data.segments) || [];
        if (!segs.length) {
          body.innerHTML = '<div class="ar-chap-empty">要約がありません</div>';
          return;
        }
        // 連続する同じ section を1つの章にまとめる（章が5分チャンクで割れるのを防ぐ）
        var groups = [];
        segs.forEach(function (s) {
          var sec = s.section || '';
          var last = groups.length ? groups[groups.length - 1] : null;
          if (sec && last && last.section === sec) last.items.push(s);
          else groups.push({ section: sec, items: [s] });
        });
        // コメント用テキスト: 章があれば章、無ければトピックを1行ずつ（旧データはトピック≒5分毎）
        var entries = [];
        var shownTimes = [];
        groups.forEach(function (g) {
          if (g.section) {
            entries.push({
              t: ytTs(Math.floor(g.items[0].start_ms / 1000)),
              mark: '▶ ',
              title: g.section,
            });
          } else {
            g.items.forEach(function (s) {
              var label = s.topic || (s.summary || '').slice(0, 30);
              if (!label) return;
              entries.push({ t: ytTs(Math.floor(s.start_ms / 1000)), title: label });
            });
          }
          g.items.forEach(function (s) { shownTimes.push(ytTs(Math.floor(s.start_ms / 1000))); });
        });
        copyStore.minutes = buildCopyText(entries);

        var html = '<div class="ar-min-list">';
        groups.forEach(function (g) {
          if (g.section) {
            var head = g.items[0];
            var headHref = esc(timeUrlFrom(head.url, vid, head.start_ms));
            html += '<div class="ar-min-group">'
              + '<div class="ar-min-section">'
              + '<a class="ar-min-time ar-min-section-time" href="' + headHref + '" target="_blank" rel="noopener noreferrer">' + esc(timeLabel(head.start_ms)) + '</a>'
              + '<span class="ar-min-section-title">' + esc(g.section) + '</span>'
              + '</div>';
            g.items.forEach(function (s) { html += minItemHtml(vid, s, true); });
            html += '</div>';
          } else {
            g.items.forEach(function (s) { html += minItemHtml(vid, s, false); });
          }
        });
        html += '</div>';
        body.innerHTML = copyToolbarHtml('minutes') + html;
        body.style.setProperty('--ar-time-w', maxTsWidth(shownTimes) + 'ch');
        wireCopyToolbar(body, 'minutes');
      })
      .catch(function () {
        if (!chapModal) return;
        body.innerHTML = '<div class="ar-chap-empty">読み込めませんでした</div>';
      });
  }

  function closeChapterPopup() {
    if (chapModal) {
      chapModal.dataset.done = '1';
      var release = chapModal._release;
      if (chapModal._esc) document.removeEventListener('keydown', chapModal._esc);
      var overlay = chapModal.parentNode;
      chapModal.remove();
      if (overlay && overlay.parentNode) overlay.remove();
      chapModal = null;
      if (release) release();
      // バッジが描き直されて元の要素が無くなっていたら、同じカードの同じバッジへ戻す
      if (badgeOpener && !badgeOpener.el.isConnected) {
        var again = el.results.querySelector('.ar-card[data-video="' + CSS.escape(badgeOpener.vid) + '"] .' + badgeOpener.cls);
        if (again) again.focus({ preventScroll: true });
      }
      badgeOpener = null;
    }
    document.documentElement.classList.remove('ar-chap-lock');
    document.body.classList.remove('ar-chap-lock');
  }

  function setStatus(text, isError) {
    el.status.textContent = text || '';
    el.status.classList.toggle('is-error', !!isError);
  }

  // カードの「タイムスタンプ」「要約」バッジをクリックでモーダル表示（委譲）
  function bindBadgeClick() {
    if (!el.results) return;
    function openFrom(b) {
      var card = b.closest('.ar-card[data-video]');
      if (!card) return;
      var vid = card.getAttribute('data-video');
      var isMinutes = b.classList.contains('ar-badge-minutes');
      if (isMinutes) showSummaryPopup(vid);
      else showChapterPopup(vid);
      badgeOpener = { el: b, vid: vid, cls: isMinutes ? 'ar-badge-minutes' : 'ar-badge-chapters' };
    }
    el.results.addEventListener('click', function (e) {
      var retryBtn = e.target.closest('.ar-retry-partial');
      if (retryBtn) {
        searchCache.key = '';
        load();
        return;
      }
      var cat = e.target.closest('.ar-cat[data-category]');
      if (cat) {
        var name = cat.getAttribute('data-category');
        state.category = state.category === name ? '' : name;
        state.page = 0;
        apply();
        scrollToForm();
        el.category.focus({ preventScroll: true }); // 押したボタンは描き直しで消えるため、同じ条件を操作できる欄へ移す
        return;
      }
      var b = e.target.closest('.ar-badge-chapters, .ar-badge-minutes');
      if (!b) return;
      e.preventDefault();
      e.stopPropagation();
      openFrom(b);
    });
    el.results.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      var b = e.target.closest('.ar-badge-chapters, .ar-badge-minutes');
      if (!b) return;
      e.preventDefault();
      openFrom(b);
    });
  }

  function showSkeleton(n) {
    var one = '<div class="ar-card ar-skeleton"><div class="ar-thumb"></div>'
      + '<div class="ar-body"><span class="sk sk-sm"></span><span class="sk sk-lg"></span>'
      + '<span class="sk sk-md"></span></div></div>';
    el.results.innerHTML = new Array(n + 1).join(one);
    el.pager.hidden = true;
    if (el.loadMoreWrap) el.loadMoreWrap.hidden = true;
  }

  // ---------------------------------------------------------------- pager

  // name: 読み上げ用の名前。スマホでは文字（.ar-pg-txt）を隠してアイコンだけになるため必須（#178）
  function pageBtn(page, label, cls, disabled, name, current) {
    return '<button type="button" class="ar-pg' + (cls ? ' ' + cls : '') + '"'
      + ' data-page="' + page + '" aria-label="' + name + '"' + (current ? ' aria-current="page"' : '')
      + (disabled ? ' disabled' : '') + '>' + label + '</button>';
  }

  function renderPager(total) {
    var pages = Math.ceil(total / PAGE_SIZE);
    if (pages <= 1) { el.pager.hidden = true; el.pager.innerHTML = ''; return; }

    var cur = state.page;
    var nums = [];
    var wanted = new Set([0, pages - 1]);
    for (var i = cur - PAGER_WINDOW; i <= cur + PAGER_WINDOW; i++) {
      if (i >= 0 && i < pages) wanted.add(i);
    }
    var sorted = Array.from(wanted).sort(function (a, b) { return a - b; });
    var prev = -1;
    sorted.forEach(function (p) {
      if (prev >= 0 && p - prev > 1) nums.push('<span class="ar-gap">…</span>');
      nums.push(pageBtn(p, String(p + 1), 'num' + (p === cur ? ' is-current' : ''), false, (p + 1) + ' ページ目', p === cur));
      prev = p;
    });

    el.pager.innerHTML =
      pageBtn(0, '<i class="fa-solid fa-angles-left"></i><span class="ar-pg-txt">最初</span>', 'edge', cur === 0, '最初のページ')
      + pageBtn(cur - 1, '<i class="fa-solid fa-angle-left"></i><span class="ar-pg-txt">前へ</span>', 'edge', cur === 0, '前のページ')
      + '<span class="ar-pages">' + nums.join('') + '</span>'
      + pageBtn(cur + 1, '<span class="ar-pg-txt">次へ</span><i class="fa-solid fa-angle-right"></i>', 'edge', cur >= pages - 1, '次のページ')
      + pageBtn(pages - 1, '<span class="ar-pg-txt">最後</span><i class="fa-solid fa-angles-right"></i>', 'edge', cur >= pages - 1, '最後のページ');
    el.pager.hidden = false;
  }

  // ---------------------------------------------------------------- sort

  function normalizeSort() {
    // ヒット件数順は検索結果にしか存在しないので、一覧では既定に戻す
    if (!state.q && !state.author && SEARCH_ONLY_SORTS.indexOf(state.sort) >= 0) state.sort = DEFAULT_SORT;
  }

  function dateKey(video) {
    return video.stream_at_jst || video.stream_date_jst || '';
  }

  function numOr(value, fallback) {
    return typeof value === 'number' && isFinite(value) ? value : fallback;
  }

  /** 検索結果はサーバに ORDER BY が無いのでここで並べ替える */
  function sortGroups(groups) {
    var sort = state.sort;
    return groups.sort(function (a, b) {
      var av = a.video;
      var bv = b.video;
      var diff = 0;
      if (sort === 'stream_at_asc') {
        // 日付不明は常に末尾へ
        if (!dateKey(av) !== !dateKey(bv)) return dateKey(av) ? -1 : 1;
        diff = dateKey(av).localeCompare(dateKey(bv));
      } else if (sort === 'view_desc') {
        diff = numOr(bv.view_count, -1) - numOr(av.view_count, -1);
      } else if (sort === 'like_desc') {
        diff = numOr(bv.like_count, -1) - numOr(av.like_count, -1);
      } else if (sort === 'duration_desc' || sort === 'duration_asc' || sort === 'size_desc' || sort === 'size_asc') {
        // 値が無い（長さ不明・未ダウンロード）ものは昇順/降順どちらでも末尾へ
        var field = sort.indexOf('duration') === 0 ? 'duration_sec' : 'file_size_bytes';
        var an = numOr(av[field], null);
        var bn = numOr(bv[field], null);
        if ((an === null) !== (bn === null)) return an === null ? 1 : -1;
        if (an !== null) diff = sort.slice(-4) === 'desc' ? bn - an : an - bn;
      } else if (sort === 'hits_desc') {
        diff = (b.hits.length + (b.titleSnippet ? 1 : 0)) - (a.hits.length + (a.titleSnippet ? 1 : 0));
      } else {
        if (!dateKey(av) !== !dateKey(bv)) return dateKey(av) ? -1 : 1;
        diff = dateKey(bv).localeCompare(dateKey(av));
      }
      if (diff !== 0) return diff;
      return dateKey(bv).localeCompare(dateKey(av)); // 同順位は新しい配信を先に
    });
  }

  // ---------------------------------------------------------------- snapshot

  // 事前生成の静的スナップショット（/archive-snapshot.json）を初回 1 回だけ取得し、
  // 一覧表示・並び替え・カテゴリ絞込・ページングをクライアント側で完結させる。
  var snapshotPromise = null;
  function getSnapshot() {
    if (!snapshotPromise) {
      snapshotPromise = fetch('/archive-snapshot.json', { cache: 'no-cache' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (data) {
          if (!data || !Array.isArray(data.videos)) return null;
          // スナップショット同梱のバッジ判定（要約・字幕・チャプター）を badgeCache へ先入れしておく
          data.videos.forEach(function (v) {
            if (!v || !v.video_id) return;
            if (typeof v.has_minutes === 'boolean') badgeMark(v.video_id, 'has_minutes', v.has_minutes);
            if (typeof v.has_transcript === 'boolean') {
              badgeMark(v.video_id, 'has_transcript', v.has_transcript);
              badgeMark(v.video_id, 'transcript_source', v.transcript_source || null);
            }
            if (typeof v.has_chapters === 'boolean') badgeMark(v.video_id, 'has_chapters', v.has_chapters);
          });
          return data;
        })
        .catch(function () { return null; });
    }
    return snapshotPromise;
  }

  function sortVideos(videos) {
    var sort = state.sort;
    if (sort === 'stream_at_desc') return videos; // スナップショットは stream_at_desc 済み
    return videos.sort(function (av, bv) {
      var diff = 0;
      if (sort === 'stream_at_asc') {
        if (!dateKey(av) !== !dateKey(bv)) return dateKey(av) ? -1 : 1;
        diff = dateKey(av).localeCompare(dateKey(bv));
      } else if (sort === 'view_desc') {
        diff = numOr(bv.view_count, -1) - numOr(av.view_count, -1);
      } else if (sort === 'like_desc') {
        diff = numOr(bv.like_count, -1) - numOr(av.like_count, -1);
      } else if (sort === 'duration_desc' || sort === 'duration_asc' || sort === 'size_desc' || sort === 'size_asc') {
        var field = sort.indexOf('duration') === 0 ? 'duration_sec' : 'file_size_bytes';
        var an = numOr(av[field], null);
        var bn = numOr(bv[field], null);
        if ((an === null) !== (bn === null)) return an === null ? 1 : -1;
        if (an !== null) diff = sort.slice(-4) === 'desc' ? bn - an : an - bn;
      } else {
        if (!dateKey(av) !== !dateKey(bv)) return dateKey(av) ? -1 : 1;
        diff = dateKey(bv).localeCompare(dateKey(av));
      }
      if (diff !== 0) return diff;
      return dateKey(bv).localeCompare(dateKey(av));
    });
  }

  function renderListData(data) {
    var videos = data.videos || [];
    if (!videos.length) {
      renderCards('<p class="ar-empty">該当する動画がありませんでした。</p>');
      el.pager.hidden = true;
      setStatus('0 件');
      return;
    }
    renderCards(videos.map(function (v) { return cardHtml(v); }).join(''));
    var total = data.total || videos.length;
    var from = state.page * PAGE_SIZE + 1;
    var to = Math.min(from + videos.length - 1, total);
    setStatus('全 ' + total.toLocaleString('ja-JP') + ' 本中 ' + from + '〜' + to + ' 件を表示');
    renderPager(total);
  }

  // ---------------------------------------------------------------- data

  function apiGet(path, params) {
    var usp = new URLSearchParams();
    Object.keys(params || {}).forEach(function (k) {
      if (params[k] !== '' && params[k] != null) usp.set(k, params[k]);
    });
    var qs = usp.toString();
    if (inFlight) inFlight.abort();
    inFlight = new AbortController();
    return fetch(path + (qs ? '?' + qs : ''), { signal: inFlight.signal })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (body) {
          if (!r.ok) throw new Error(body.error || 'HTTP ' + r.status);
          return body;
        });
      });
  }

  function loadList() {
    showSkeleton(6);
    setStatus('読み込み中…');
    return getSnapshot().then(function (snap) {
      if (snap && Array.isArray(snap.videos)) {
        var cat = state.category;
        var list = cat
          ? snap.videos.filter(function (v) { return Array.isArray(v.categories) && v.categories.indexOf(cat) >= 0; })
          : snap.videos.slice();
        sortVideos(list);
        var offset = state.page * PAGE_SIZE;
        renderListData({ total: list.length, videos: list.slice(offset, offset + PAGE_SIZE) });
        return;
      }
      return apiGet('/api/archive/videos', {
        limit: PAGE_SIZE,
        offset: state.page * PAGE_SIZE,
        category: state.category,
        sort: state.sort,
      }).then(renderListData);
    });
  }

  /** ユーザー名・コメント・チャットの検索はキーワード一致でしか行えない */
  function isKeywordForced() {
    return !!(state.author || state.kind === 'comment' || state.kind === 'chat');
  }

  function effectiveRequestMode() {
    if (!state.q || isKeywordForced()) return 'keyword';
    return VALID_MODES.indexOf(state.mode) >= 0 ? state.mode : 'hybrid';
  }

  function searchKey() {
    return [state.q, state.kind, effectiveRequestMode(), state.category, state.author].join('\u0000');
  }

  /** 検索対象の表示ラベル。author 検索時はユーザー名を前面に出す */
  function searchLabel() {
    if (state.author) return '@' + esc(state.author.replace(/^@/, ''));
    return '「' + esc(state.q) + '」';
  }

  function syncLoadMore() {
    if (!el.loadMoreWrap) return;
    if (!state.q && !state.author) { el.loadMoreWrap.hidden = true; return; }
    el.loadMoreWrap.hidden = !searchCache.hasMore;
    if (el.loadMore) el.loadMore.disabled = !!searchCache.loadingMore;
    if (el.loadMore) el.loadMore.innerHTML = searchCache.loadingMore
      ? '<i class="fa-solid fa-spinner fa-spin"></i> 読み込み中…'
      : 'さらに読み込む';
  }

  function formatPendingKinds(kinds) {
    if (!Array.isArray(kinds) || !kinds.length) return '';
    return kinds.map(function (k) { return KIND_LABEL[k] || k; }).join('・');
  }

  /** searchCache の内容を現在の並び順で描画する（再取得なし） */
  function renderSearch() {
    var groups = sortGroups(searchCache.groups.slice());
    var partialInfo = searchCache.partialInfo;
    var isPartial = Boolean(partialInfo && partialInfo.partial);
    var pendingLabel = isPartial ? formatPendingKinds(partialInfo.pendingKinds) : '';
    if (!groups.length) {
      if (isPartial) {
        var detail = pendingLabel ? '（' + pendingLabel + '）' : '';
        renderCards('<div class="ar-empty"><p>' + searchLabel() + ' の一部の検索' + esc(detail)
          + 'がまだ完了していません。数秒後に再検索してください。</p>'
          + '<button type="button" class="ar-btn ar-retry-partial">もう一度検索</button></div>');
        el.pager.hidden = true;
        if (el.loadMoreWrap) el.loadMoreWrap.hidden = true;
        setStatus(searchLabel() + ': 一部の検索' + detail + 'が未完了です — 少し待ってから再検索してください');
        return;
      }
      renderCards('<p class="ar-empty">' + searchLabel() + ' に一致する箇所は見つかりませんでした。</p>');
      el.pager.hidden = true;
      if (el.loadMoreWrap) el.loadMoreWrap.hidden = true;
      setStatus('0 件');
      return;
    }
    renderCards(groups.map(function (g) {
      return cardHtml(g.video, { titleSnippet: g.titleSnippet, hitsHtml: hitsHtml(g.hits) });
    }).join(''));
    el.pager.hidden = true;
    el.pager.innerHTML = '';
    if (state.author && searchCache.authorTotals) {
      // 発言数が多いユーザーは全件返せないので、配信数ベースで表示する
      var t = searchCache.authorTotals;
      setStatus(searchLabel() + ': 全 ' + t.videos.toLocaleString('ja-JP') + ' 配信 / '
        + t.hits.toLocaleString('ja-JP') + ' 発言 — 新しい方から ' + groups.length + ' 配信を表示'
        + (t.perVideo ? '（各配信 最大' + t.perVideo + '件を抜粋）' : ''));
    } else {
      var fbNote = '';
      if (searchCache.fallbackInfo && searchCache.fallbackInfo.fallback) {
        if (searchCache.fallbackInfo.effectiveMode === 'keyword') {
          fbNote = '（意味検索が一時利用不可のためキーワード検索のみで表示）';
        } else if (searchCache.fallbackInfo.effectiveMode === 'semantic') {
          fbNote = '（キーワード検索が一時利用不可のため AI 要約検索のみで表示）';
        }
      }
      var partialNote = isPartial
        ? '（一部の検索' + (pendingLabel ? '（' + pendingLabel + '）' : '') + 'が未完了です。少し待って再検索すると残りの結果が表示されます）'
        : '';
      setStatus(searchLabel() + ': ' + groups.length + ' 本の動画で ' + searchCache.totalHits + ' 件ヒット'
        + fbNote + partialNote + (searchCache.hasMore ? ' — まだ続きがあります' : ''));
    }
    syncLoadMore();
  }

  /** 1回分の /api/archive/search を取得し、searchCache にマージする */
  function fetchSearchPage(offset, done) {
    // ユーザー名検索は「配信単位」でページングする（1配信あたり数件のサンプルが返る）
    var isAuthor = !!state.author;
    var reqMode = effectiveRequestMode();
    return apiGet('/api/archive/search', {
      q: state.q,
      author: state.author || undefined,
      mode: reqMode,
      kind: state.kind,
      category: state.category,
      limit: isAuthor ? AUTHOR_LIMIT : SEARCH_LIMIT,
      offset: offset,
    }).then(function (data) {
      var meta = data.videos || {};
      var titleCount = (data.title || []).length;
      var hitCounts = {};
      HIT_KINDS.forEach(function (k) { hitCounts[k] = (data[k] || []).length; });

      // サーバが limit ちょうどを返してきた種別が1つでもあれば「まだ続きがある」とみなす
      var hasMore = false;
      if (isAuthor) {
        // author 検索はサーバが正確な has_more / 総件数を返す
        hasMore = !!data.has_more;
        searchCache.authorTotals = {
          hits: data.total_hits || 0,
          videos: data.total_videos || 0,
          perVideo: data.per_video || 0,
        };
      } else if (state.kind === 'all') {
        if (titleCount >= SEARCH_LIMIT) hasMore = true;
        HIT_KINDS.forEach(function (k) { if (hitCounts[k] >= SEARCH_LIMIT) hasMore = true; });
      } else if (state.kind === 'title') {
        if (titleCount >= SEARCH_LIMIT) hasMore = true;
      } else {
        if ((hitCounts[state.kind] || 0) >= SEARCH_LIMIT) hasMore = true;
      }

      if (offset === 0) {
        // 初回は作り直し
        var byVideo = new Map();
        var titleHits = new Map();
        var totalHits = 0;
        (data.title || []).forEach(function (hit) {
          totalHits++;
          titleHits.set(hit.video_id, hit.snippet || hit.title);
          if (!byVideo.has(hit.video_id)) byVideo.set(hit.video_id, []);
        });
        HIT_KINDS.forEach(function (kind) {
          (data[kind] || []).forEach(function (hit) {
            hit.kind = kind;
            totalHits++;
            if (!byVideo.has(hit.video_id)) byVideo.set(hit.video_id, []);
            byVideo.get(hit.video_id).push(hit);
          });
        });
        (data.semantic || []).forEach(function (hit) {
          if (!hit || !hit.video_id) return;
          hit.kind = 'minutes';
          totalHits++;
          if (!byVideo.has(hit.video_id)) byVideo.set(hit.video_id, []);
          byVideo.get(hit.video_id).push(hit);
        });
        searchCache.fallbackInfo = {
          fallback: Boolean(data.fallback),
          effectiveMode: data.effective_mode || reqMode,
          semanticStatus: data.semantic_status || null,
        };
        searchCache.partialInfo = {
          partial: Boolean(data.partial),
          pendingKinds: Array.isArray(data.pending_kinds) ? data.pending_kinds : [],
        };
        searchCache.groups = Array.from(byVideo.entries()).map(function (entry) {
          var id = entry[0];
          var hits = entry[1];
          var video = meta[id] || { video_id: id, url: videoUrl(id) };
          video.video_id = id;
          if (!video.title) video.title = (hits[0] && hits[0].title) || titleHits.get(id) || '';
          return { video: video, hits: hits, titleSnippet: titleHits.get(id) || '' };
        });
        searchCache.totalHits = totalHits;
        // titleHits を動画ID→snippetで保持しておくと、追記時に既存カードのタイトル一致が消えない
        searchCache._titleHits = titleHits;
        searchCache._byVideo = byVideo;
      } else {
        // 追記 — 既存の Map にマージ。groups[].hits は _byVideo の配列と同じ参照なので、追加は Map 側へ 1 回だけ行う
        var byVideo2 = searchCache._byVideo;
        var titleHits2 = searchCache._titleHits;
        var meta2 = meta;
        // 新しく得たメタを既存グループにも反映（views/likesなどが欠けていた場合）
        searchCache.groups.forEach(function (g) {
          if (meta2[g.video.video_id]) {
            var m = meta2[g.video.video_id];
            if (!g.video.title && m.title) g.video.title = m.title;
            if (m.view_count != null) g.video.view_count = m.view_count;
            if (m.like_count != null) g.video.like_count = m.like_count;
            if (!g.video.stream_at_jst && m.stream_at_jst) g.video.stream_at_jst = m.stream_at_jst;
            if (!g.video.stream_date_jst && m.stream_date_jst) g.video.stream_date_jst = m.stream_date_jst;
            if (!g.video.categories && Array.isArray(m.categories)) g.video.categories = m.categories;
          }
        });
        (data.title || []).forEach(function (hit) {
          searchCache.totalHits++;
          if (!titleHits2.has(hit.video_id)) titleHits2.set(hit.video_id, hit.snippet || hit.title);
          if (!byVideo2.has(hit.video_id)) {
            byVideo2.set(hit.video_id, []);
            // 新規動画
            var video = meta2[hit.video_id] || { video_id: hit.video_id, url: videoUrl(hit.video_id), title: hit.title || '' };
            video.video_id = hit.video_id;
            searchCache.groups.push({ video: video, hits: byVideo2.get(hit.video_id), titleSnippet: titleHits2.get(hit.video_id) || '' });
          }
          // 既存動画の titleSnippet を補完
          var g2 = searchCache.groups.find(function (x) { return x.video.video_id === hit.video_id; });
          if (g2 && !g2.titleSnippet) g2.titleSnippet = titleHits2.get(hit.video_id) || '';
        });
        HIT_KINDS.forEach(function (kind) {
          (data[kind] || []).forEach(function (hit) {
            hit.kind = kind;
            searchCache.totalHits++;
            if (!byVideo2.has(hit.video_id)) {
              byVideo2.set(hit.video_id, []);
              var video2 = meta2[hit.video_id] || { video_id: hit.video_id, url: videoUrl(hit.video_id), title: hit.title || '' };
              video2.video_id = hit.video_id;
              var th = titleHits2.get(hit.video_id) || '';
              searchCache.groups.push({ video: video2, hits: byVideo2.get(hit.video_id), titleSnippet: th });
            }
            byVideo2.get(hit.video_id).push(hit);
          });
        });
        (data.semantic || []).forEach(function (hit) {
          if (!hit || !hit.video_id) return;
          hit.kind = 'minutes';
          searchCache.totalHits++;
          if (!byVideo2.has(hit.video_id)) {
            byVideo2.set(hit.video_id, []);
            var video3 = meta2[hit.video_id] || { video_id: hit.video_id, url: videoUrl(hit.video_id), title: hit.title || '' };
            video3.video_id = hit.video_id;
            var th3 = titleHits2.get(hit.video_id) || '';
            searchCache.groups.push({ video: video3, hits: byVideo2.get(hit.video_id), titleSnippet: th3 });
          }
          byVideo2.get(hit.video_id).push(hit);
        });
        // 1ページ目が部分応答だった場合、2ページ目以降が完全応答でも先頭100件の欠落は解消されないため未完了表示を維持する（#380 r2 NB2）
        var prevPartial = searchCache.partialInfo || { partial: false, pendingKinds: [] };
        var nextKinds = Array.isArray(data.pending_kinds) ? data.pending_kinds : [];
        var mergedKinds = prevPartial.pendingKinds.slice();
        nextKinds.forEach(function (k) {
          if (mergedKinds.indexOf(k) < 0) mergedKinds.push(k);
        });
        searchCache.partialInfo = {
          partial: Boolean(prevPartial.partial || data.partial),
          pendingKinds: mergedKinds,
        };
      }

      searchCache.offset = offset;
      searchCache.hasMore = hasMore;
      if (typeof done === 'function') done();
    });
  }

  function loadSearch() {
    showSkeleton(4);
    setStatus(searchLabel() + ' を検索中…');
    var key = searchKey();
    var isNewQuery = searchCache.key !== key;
    if (isNewQuery) {
      searchCache.key = key;
      searchCache.groups = [];
      searchCache.totalHits = 0;
      searchCache.offset = 0;
      searchCache.hasMore = false;
      searchCache._byVideo = new Map();
      searchCache._titleHits = new Map();
    }
    searchCache.loadingMore = false;
    return fetchSearchPage(0, function () { renderSearch(); });
  }

  function loadMoreSearch() {
    if (!searchCache.hasMore || searchCache.loadingMore) return;
    searchCache.loadingMore = true;
    syncLoadMore();
    var nextOffset = searchCache.offset + (state.author ? AUTHOR_LIMIT : SEARCH_LIMIT);
    fetchSearchPage(nextOffset, function () {
      searchCache.loadingMore = false;
      renderSearch();
    }).catch(function (err) {
      searchCache.loadingMore = false;
      syncLoadMore();
      if (err && err.name === 'AbortError') return;
      setStatus('追加の読み込みに失敗しました: ' + (err && err.message ? err.message : String(err)), true);
    });
  }

  function load() {
    var run;
    if (!state.q && !state.author) {
      run = loadList();
    } else if (searchCache.key === searchKey() && searchCache.groups.length) {
      renderSearch(); // 並び替えだけなら取得済みの結果を並べ直す（再取得なし）
      return;
    } else {
      run = loadSearch();
    }
    if (!run) return;
    run.catch(function (err) {
      if (err && err.name === 'AbortError') return;
      renderCards('<p class="ar-empty">読み込みに失敗しました。<br>'
        + esc(err && err.message ? err.message : String(err)) + '</p>');
      el.pager.hidden = true;
      if (el.loadMoreWrap) el.loadMoreWrap.hidden = true;
      setStatus('エラー', true);
    });
  }

  function populateCategories(data) {
    var cats = data && data.categories ? data.categories : {};
    var names = Object.keys(cats).sort(function (a, b) { return cats[b] - cats[a]; });
    names.forEach(function (name) {
      var opt = document.createElement('option');
      opt.value = name;
      opt.textContent = name + '（' + cats[name] + '）';
      el.category.appendChild(opt);
    });
    if (state.category) el.category.value = state.category;
  }

  function loadCategories() {
    getSnapshot().then(function (snap) {
      if (snap && snap.stats && snap.stats.categories) {
        populateCategories(snap.stats);
        return;
      }
      return fetch('/api/archive/stats')
        .then(function (r) { return r.json(); })
        .then(populateCategories);
    }).catch(function () { /* カテゴリが取れなくても検索自体は使える */ });
  }

  // ---------------------------------------------------------------- state <-> URL

  function readUrl() {
    var p = new URLSearchParams(location.search);
    state.q = (p.get('q') || '').trim();
    state.author = (p.get('author') || '').trim();
    state.kind = p.get('kind') || 'all';
    var urlMode = (p.get('mode') || '').trim();
    state.mode = VALID_MODES.indexOf(urlMode) >= 0 ? urlMode : 'hybrid';
    state.category = p.get('category') || '';
    state.sort = p.get('sort') || DEFAULT_SORT;
    state.page = Math.max(0, parseInt(p.get('page'), 10) - 1 || 0);
    normalizeSort();
    // 検索語付きのページは検索エンジンに載せない（以前は archive.php がサーバー側で noindex を出していた。
    // 静的 HTML になったので JS で付ける。canonical は常に /archive/）
    if (state.q) {
      var robots = document.querySelector('meta[name="robots"]');
      if (robots) robots.setAttribute('content', 'noindex, follow');
    }
  }

  function writeUrl() {
    var p = new URLSearchParams();
    if (state.q) p.set('q', state.q);
    if (state.author) p.set('author', state.author);
    if (state.kind !== 'all') p.set('kind', state.kind);
    if (state.mode !== 'hybrid') p.set('mode', state.mode);
    if (state.category) p.set('category', state.category);
    if (state.sort !== DEFAULT_SORT) p.set('sort', state.sort);
    if (!state.q && !state.author && state.page > 0) p.set('page', String(state.page + 1));
    var url = location.pathname + (p.toString() ? '?' + p.toString() : '');
    history.pushState(null, '', url);
  }

  function syncForm() {
    el.q.value = state.q;
    el.author.value = state.author;
    el.kind.value = state.kind;
    if (el.mode) {
      // 実際に使われる方式を表示する（選んだ方式は state.mode に残り、固定が外れれば元へ戻る）
      var forced = isKeywordForced();
      el.mode.value = forced ? 'keyword' : state.mode;
      el.mode.disabled = forced;
    }
    if (!state.category || el.category.querySelector('option[value="' + CSS.escape(state.category) + '"]')) {
      el.category.value = state.category;
    }
    // ヒット件数順は検索時のみ選べる
    var hasQuery = !!(state.q || state.author);
    el.sortHits.hidden = !hasQuery;
    el.sortHits.disabled = !hasQuery;
    el.sort.value = state.sort;
    el.kindWrap.hidden = !hasQuery;
    // AI 要約の意味検索は要約だけを見るので、検索対象の指定は使われない
    var semanticOnly = !isKeywordForced() && state.mode === 'semantic';
    el.kind.disabled = semanticOnly;
    if (el.modeNote) {
      el.modeNote.textContent = isKeywordForced()
        ? (state.author ? 'ユーザー名' : KIND_LABEL[state.kind]) + 'の検索は「キーワード一致」で行います。'
        : (semanticOnly && hasQuery ? '「AI 要約（意味検索）」では、検索対象の指定は使われません。' : '');
      el.modeNote.hidden = !el.modeNote.textContent;
    }
    el.clearWrap.hidden = !hasQuery && !state.category;
  }

  function apply() {
    normalizeSort();
    writeUrl();
    syncForm();
    load();
  }

  function goToPage(page) {
    if (page === state.page || page < 0) return;
    state.page = page;
    apply();
    scrollToForm();
  }

  function scrollToForm() {
    var top = el.form.getBoundingClientRect().top + window.scrollY - 12;
    window.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  }

  // ---------------------------------------------------------------- 左右の立ち絵（スクロール連動）

  function initDeco() {
    var nodes = Array.prototype.slice.call(document.querySelectorAll('.ar-deco'));
    if (!nodes.length) return;

    var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce) {
      nodes.forEach(function (n) { n.classList.add('is-in'); });
      return;
    }

    var ticking = false;

    function update() {
      ticking = false;
      var y = window.scrollY || window.pageYOffset || 0;

      nodes.forEach(function (n) {
        // スクロール量の一部だけ下へずらす → 本文より遅れて流れる（＝スクロールが鈍い）
        var speed = parseFloat(n.dataset.speed);
        if (!isFinite(speed)) speed = 0.2;
        n.style.setProperty('--dy', (y * speed).toFixed(1) + 'px');
      });
    }

    function onScroll() {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(update);
    }

    // .ar-deco は 1560px 以上でのみ表示される（archive.css）。
    // モバイル等の狭い画面では初期 scrollY 読み取りによる強制リフローを避け、表示幅になった時だけ有効化する。
    var mq = window.matchMedia && window.matchMedia('(min-width: 1560px)');
    var active = false;
    function activate() {
      if (active) return;
      active = true;
      window.addEventListener('scroll', onScroll, { passive: true });
      window.addEventListener('resize', onScroll);
      var show = function () {
        nodes.forEach(function (n) { n.classList.add('is-in'); });
        if ((window.scrollY || window.pageYOffset || 0) > 0) update();
      };
      if (document.readyState === 'complete') {
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(show);
        else show();
      } else {
        window.addEventListener('load', function () {
          if (typeof requestAnimationFrame === 'function') requestAnimationFrame(show);
          else show();
        }, { once: true });
      }
    }
    if (!mq || mq.matches) {
      activate();
    } else if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', function (e) { if (e.matches) activate(); });
    }
  }

  // ---------------------------------------------------------------- init

  function init() {
    initDeco();

    el.form = document.getElementById('ar-form');
    el.q = document.getElementById('ar-q');
    el.author = document.getElementById('ar-author');
    el.authorWrap = document.getElementById('ar-author-wrap');
    el.kind = document.getElementById('ar-kind');
    el.kindWrap = document.getElementById('ar-kind-wrap');
    el.mode = document.getElementById('ar-mode');
    el.modeNote = document.getElementById('ar-mode-note');
    el.category = document.getElementById('ar-category');
    el.sort = document.getElementById('ar-sort');
    el.sortHits = document.getElementById('ar-sort-hits');
    el.clear = document.getElementById('ar-clear');
    el.clearWrap = document.getElementById('ar-clear-wrap');
    el.results = document.getElementById('ar-results');
    el.status = document.getElementById('ar-status');
    el.pager = document.getElementById('ar-pager');
    el.loadMore = document.getElementById('ar-load-more');
    el.loadMoreWrap = document.getElementById('ar-load-more-wrap');
    if (!el.form || !el.results) return;

    el.form.addEventListener('submit', function (e) {
      e.preventDefault();
      state.q = el.q.value.trim();
      state.author = el.author.value.trim();
      if (state.author) {
        // ユーザー名検索はライブチャット対象に固定
        state.kind = 'chat';
        if (el.kind) el.kind.value = 'chat';
      }
      state.page = 0;
      apply();
    });

    el.clear.addEventListener('click', function () {
      state.q = '';
      state.author = '';
      state.kind = 'all'; // ユーザー名検索で「ライブチャット」に固定された分も戻す
      state.category = '';
      state.page = 0;
      el.q.value = '';
      el.author.value = '';
      searchCache.key = '';
      apply();
    });

    el.kind.addEventListener('change', function () {
      state.kind = el.kind.value;
      apply();
    });

    if (el.mode) {
      el.mode.addEventListener('change', function () {
        state.mode = el.mode.value;
        apply();
      });
    }

    el.category.addEventListener('change', function () {
      state.category = el.category.value;
      state.page = 0;
      apply();
    });

    el.sort.addEventListener('change', function () {
      state.sort = el.sort.value;
      if (!state.q && !state.author) state.page = 0;
      apply();
    });

    el.pager.addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-page]');
      if (!btn || btn.disabled) return;
      goToPage(parseInt(btn.dataset.page, 10));
    });

    bindBadgeClick();

    if (el.loadMore) el.loadMore.addEventListener('click', function () { loadMoreSearch(); });

    window.addEventListener('popstate', function () {
      readUrl();
      syncForm();
      load();
    });

    readUrl();
    loadCategories();
    syncForm();
    load();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
