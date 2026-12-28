// 1 年のまとめ（/recap/<年>/）。データは GET /api/recap/<年>（services/year-recap.js）
// 年は URL の /recap/2026/ か ?year=2026。無ければ今年（JST）。
// 「画像で保存」は Canvas に 1080×1320 のまとめ画像を描いて保存する（外部ライブラリなし。
//  描く画像は同じサイトのイラスト（/recap-illust.webp）だけなので Canvas が汚染されず、どのブラウザでも書き出せる）。
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var DOW = ['日', '月', '火', '水', '木', '金', '土'];
  var BUZZ_FIRST = 20; // 流行語は最初にこの数だけ出す
  var PLATFORM_LABEL = [
    ['x', 'X のポスト'],
    ['xSub', 'X（サブ）'],
    ['twitcasting', 'ツイキャスの配信'],
    ['twitch', 'Twitch の配信'],
    ['fanbox', 'FANBOX'],
    ['bilibili', 'bilibili']
  ];

  function jstYear() {
    return new Date(Date.now() + 9 * 3600 * 1000).getUTCFullYear();
  }
  function pickYear() {
    var m = location.pathname.match(/\/recap\/(\d{4})\/?/);
    if (m) return Number(m[1]);
    var q = new URLSearchParams(location.search).get('year');
    if (q && /^\d{4}$/.test(q)) return Number(q);
    return jstYear();
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmt(n) { return Number(n || 0).toLocaleString('ja-JP'); }
  /** 大きな数を「92.4万」のように短くする */
  function short(n) {
    n = Number(n || 0);
    if (n >= 1e8) return { v: (n / 1e8).toFixed(n >= 1e9 ? 0 : 1).replace(/\.0$/, ''), u: '億' };
    if (n >= 1e4) return { v: (n / 1e4).toFixed(n >= 1e5 ? 0 : 1).replace(/\.0$/, ''), u: '万' };
    return { v: fmt(n), u: '' };
  }
  function hours(sec) { return Math.round((sec || 0) / 3600); }
  function hm(sec) {
    // 先に分へ丸めてから時間と分に分ける（「2時間60分」にならないように）
    var total = Math.round((sec || 0) / 60), h = Math.floor(total / 60), m = total % 60;
    return h ? h + '時間' + (m ? m + '分' : '') : m + '分';
  }
  function jpDate(d) {
    if (!d) return '';
    return Number(d.slice(5, 7)) + '月' + Number(d.slice(8, 10)) + '日';
  }

  function numTile(label, value, unit, sub) {
    return '<div class="recap-num"><span class="recap-num-label">' + esc(label) + '</span>' +
      '<span class="recap-num-value">' + esc(value) + (unit ? '<span class="recap-num-unit">' + esc(unit) + '</span>' : '') + '</span>' +
      (sub ? '<span class="recap-num-sub">' + esc(sub) + '</span>' : '') + '</div>';
  }

  function bars(el, items, opts) {
    var max = 0;
    items.forEach(function (it) { if (it.value > max) max = it.value; });
    el.innerHTML = items.map(function (it) {
      var pct = max ? Math.round((it.value / max) * 100) : 0;
      return '<div class="recap-bar" title="' + esc(it.title || '') + '">' +
        (opts.showCount ? '<span class="recap-bar-count">' + (it.value || '') + '</span>' : '') +
        '<div class="recap-bar-track"><div class="recap-bar-fill' + (it.value ? '' : ' is-zero') + '" data-h="' + Math.max(pct, it.value ? 4 : 2) + '"></div></div>' +
        '<span class="recap-bar-label">' + esc(it.label) + '</span>' +
        (it.sub != null ? '<span class="recap-bar-sub">' + esc(it.sub) + '</span>' : '') +
        '</div>';
    }).join('');
    applySizes(el);
    el.setAttribute('role', 'img');
    el.setAttribute('aria-label', items.map(function (it) { return it.title || (it.label + ' ' + it.value); }).join('、'));
  }

  /** data-h / data-w（%）を style に反映する */
  function applySizes(root) {
    Array.prototype.forEach.call(root.querySelectorAll('[data-h]'), function (n) { n.style.height = n.getAttribute('data-h') + '%'; });
    Array.prototype.forEach.call(root.querySelectorAll('[data-w]'), function (n) { n.style.width = n.getAttribute('data-w') + '%'; });
  }
  /** 外部リンクは https:// だけ（それ以外は # にする） */
  function safeUrl(u) { return /^https:\/\//.test(String(u || '')) ? u : '#'; }

  // ---- 通知の量（ヒートマップ）: 画面と画像で同じ計算を使う ----
  /** その日の通知の数 → 0（通知なし）〜 4（その年でいちばん多い日を 4 とした 4 段階） */
  function heatLevel(day, max) {
    if (!day || !day.count || !max) return 0;
    return Math.min(4, Math.max(1, Math.ceil((day.count / max) * 4)));
  }
  /** 通知のある年か（記録を始める前の年はヒートマップを出さない） */
  function hasHeat(d) { return !!(d.notifyDaily && d.notifyDaily.length); }
  /**
   * 1 年分のマス（列 = 週・日曜はじまり、行 = 曜日）。
   * @returns {{cols:number, cells:Array<{date:string,col:number,row:number,day:any,level:number,future:boolean}>, months:Array<{month:number,col:number}>}}
   */
  function calendar(year, daily, rangeEnd) {
    var byDate = {}, max = 0;
    (daily || []).forEach(function (x) { byDate[x.date] = x; if (x.count > max) max = x.count; });
    var start = Date.UTC(year, 0, 1), end = Date.UTC(year + 1, 0, 1);
    var offset = new Date(start).getUTCDay();
    var cells = [], months = [];
    for (var t = start, i = 0; t < end; t += 86400000, i++) {
      var dt = new Date(t), date = dt.toISOString().slice(0, 10);
      var col = Math.floor((i + offset) / 7), row = dt.getUTCDay();
      if (dt.getUTCDate() === 1) months.push({ month: dt.getUTCMonth() + 1, col: col });
      var day = byDate[date] || null;
      cells.push({ date: date, col: col, row: row, day: day, level: heatLevel(day, max), future: !!rangeEnd && date > rangeEnd });
    }
    return { cols: cells[cells.length - 1].col + 1, cells: cells, months: months, max: max };
  }

  /** 通知で見る 1 年（通知の記録がある年だけ。総数・最長の連続は「数字で見る 1 年」に出す） */
  function renderNotify(n) {
    if (!n) return;
    // 「X（メイン）」のような表示名は、括弧の中を下の行へ（大きな文字で折り返さないように）
    var tl = n.topType ? n.topType.label.match(/^(.+?)（(.+)）$/) : null;
    $('recap-notify').innerHTML = [
      numTile('通知のあった日', fmt(n.days), '日', ''),
      numTile('1 日平均', String(n.perDay), '件', ''),
      numTile('いちばん多い日', fmt(n.maxDay.count), '件', jpDate(n.maxDay.date)),
      n.topType ? numTile('いちばん多い種類', tl ? tl[1] : n.topType.label, '', (tl ? tl[2] + ' ' : '') + fmt(n.topType.count) + '件') : '',
      n.topDow ? numTile('いちばん多い曜日', DOW[n.topDow.dow] + '曜', '', fmt(n.topDow.count) + '件') : '',
      n.topHour ? numTile('いちばん多い時間', n.topHour.hour + '時台', '', fmt(n.topHour.count) + '件') : ''
    ].join('');
  }

  function renderHeat(d) {
    $('recap-heat-wrap').hidden = !hasHeat(d);
    if (!hasHeat(d)) return;
    var cal = calendar(d.year, d.notifyDaily, d.rangeEnd);
    var el = $('recap-heat');
    el.style.setProperty('--cols', cal.cols);
    var html = cal.months.map(function (m) {
      return '<span class="recap-heat-month" data-gc="' + (m.col + 2) + '">' + m.month + '月</span>';
    }).join('');
    html += ['', '月', '', '水', '', '金', ''].map(function (t, r) {
      return '<span class="recap-heat-dow" data-gr="' + (r + 2) + '">' + t + '</span>';
    }).join('');
    html += cal.cells.map(function (c) {
      var tip = jpDate(c.date) + '（' + DOW[c.row] + '）' + (c.day ? ' 通知 ' + fmt(c.day.count) + '件' : c.future ? '' : ' 通知なし');
      return '<span class="recap-heat-cell lv' + c.level + (c.future ? ' is-future' : '') + '" data-gc="' + (c.col + 2) + '" data-gr="' + (c.row + 2) + '" title="' + esc(tip) + '"></span>';
    }).join('');
    el.innerHTML = html;
    // マスの位置は style 属性ではなく CSSOM で入れる（CSP の style-src を締めても崩れない）
    Array.prototype.forEach.call(el.querySelectorAll('[data-gc]'), function (n) { n.style.gridColumn = n.getAttribute('data-gc'); });
    Array.prototype.forEach.call(el.querySelectorAll('[data-gr]'), function (n) { n.style.gridRow = n.getAttribute('data-gr'); });
    var total = d.notifyDaily.reduce(function (a, x) { return a + x.count; }, 0);
    el.setAttribute('role', 'img');
    el.setAttribute('aria-label', d.year + '年の通知の量。通知した日は ' + d.notifyDaily.length + '日、合計 ' + total + '件、いちばん多い日は ' + cal.max + '件');
    $('recap-heat-legend').innerHTML = '<span>少ない</span>' + [0, 1, 2, 3, 4].map(function (lv) {
      return '<span class="recap-heat-cell lv' + lv + '"></span>';
    }).join('') + '<span>多い（最大 ' + fmt(cal.max) + '件/日）</span>';
    // 狭い画面で横にスクロールするときは、集計中の年なら最近の週が見えるようにしておく
    if (!d.final) {
      var sc = el.parentNode;
      sc.scrollLeft = sc.scrollWidth;
    }
  }

  function thumb(id) {
    return id ? 'https://i.ytimg.com/vi/' + encodeURIComponent(id) + '/mqdefault.jpg' : '';
  }
  function videoCard(v, rank, meta) {
    return '<a class="recap-video" href="' + esc(safeUrl(v.url)) + '" target="_blank" rel="noopener noreferrer">' +
      (rank ? '<span class="recap-video-rank">' + rank + '</span>' : '') +
      '<img src="' + esc(thumb(v.video_id)) + '" alt="" loading="lazy" width="160" height="90">' +
      '<span><span class="recap-video-title">' + esc(v.title) + '</span>' +
      '<span class="recap-video-meta">' + esc(meta) + '</span></span></a>';
  }

  /** 年の切り替え */
  function renderYears(years, current) {
    $('recap-years').innerHTML = (years || []).map(Number).filter(Number.isInteger).reverse().map(function (y) {
      return '<a href="/recap/' + y + '/"' + (y === current ? ' aria-current="page"' : '') + '>' + y + '</a>';
    }).join('');
  }

  /** X の投稿画面を、本文とこの年の URL を入れて開くリンク */
  function renderShare(d) {
    var text = '恋乃夜まいの' + d.year + '年のまとめ';
    if (d.streams.count) text += '\nYouTube の配信 ' + fmt(d.streams.count) + '回・' + fmt(hours(d.streams.totalSec)) + '時間';
    var a = $('recap-share');
    a.href = 'https://x.com/intent/post?text=' + encodeURIComponent(text + '\n') +
      '&url=' + encodeURIComponent('https://koinoyamai.love/recap/' + d.year + '/');
    a.hidden = false;
  }

  function render(d) {
    var s = d.streams;
    document.title = d.year + '年のまとめ | まいちゃん通知';
    $('recap-year').textContent = d.year;
    $('recap-range').innerHTML = esc(d.rangeStart.replace(/-/g, '.') + ' 〜 ' + d.rangeEnd.replace(/-/g, '.')) +
      (d.final ? '' : '<span class="recap-badge">' + esc(jpDate(d.rangeEnd)) + '時点・年末まで更新</span>');

    renderYears(d.availableYears, d.year);
    renderShare(d);

    var views = short(s.totalViews), likes = short(s.totalLikes);
    var n = d.notify || null;
    var md = function (x) { return Number(x.slice(5, 7)) + '/' + Number(x.slice(8, 10)); };
    $('recap-numbers').innerHTML = [
      numTile('YouTube の配信', fmt(s.count), '回', s.days ? s.days + '日 配信した' : ''),
      numTile('YouTube の配信時間', fmt(hours(s.totalSec)), '時間', s.count ? '1回 平均 ' + hm(s.avgSec) : ''),
      numTile('YouTube の再生', views.v, views.u + '回', n ? '高評価 ' + likes.v + likes.u : 'アーカイブの再生数'),
      // YouTube だけに偏らないよう、通知の数字も並べる（通知の記録が無い年は YouTube の動画・X のポスト）
      n ? numTile('通知の総数', fmt(n.total), '件', n.days + '日 通知があった') : numTile('YouTube の動画', fmt(d.uploads.count), '本', d.uploads.shorts ? 'うちショート ' + d.uploads.shorts + '本' : ''),
      n ? numTile('最長の連続', fmt(n.longestStreak.days), '日', '毎日通知 ' + md(n.longestStreak.from) + '〜' + md(n.longestStreak.to)) : numTile('YouTube の高評価', likes.v, likes.u, ''),
      numTile('X のポスト', d.posts ? fmt(d.posts.x) : '—', d.posts ? '件' : '', n && d.uploads.count ? 'YouTube の動画 ' + d.uploads.count + '本' : '')
    ].join('');
    renderNotify(n);

    bars($('recap-monthly'), s.monthly.map(function (m) {
      return { label: m.month + '月', value: m.count, sub: m.sec ? hours(m.sec) + 'h' : '', title: m.month + '月 ' + m.count + '回 ' + hours(m.sec) + '時間' };
    }), { showCount: true });
    bars($('recap-dow'), s.byDow.map(function (n, i) { return { label: DOW[i], value: n, title: DOW[i] + '曜日 ' + n + '回' }; }), { showCount: true });
    // 時間帯は 3 時間ごとにまとめる（24 本だと細かすぎる）
    var slots = [];
    for (var h = 0; h < 24; h += 3) {
      slots.push({ label: h + '時', value: s.byHour[h] + s.byHour[h + 1] + s.byHour[h + 2], title: h + '〜' + (h + 2) + '時台 ' + (s.byHour[h] + s.byHour[h + 1] + s.byHour[h + 2]) + '回' });
    }
    bars($('recap-hour'), slots, { showCount: true });
    renderHeat(d);

    var catMax = s.categories.length ? s.categories[0].count : 0;
    $('recap-categories').innerHTML = s.categories.length ? s.categories.map(function (c) {
      return '<li><span class="recap-rank-name">' + esc(c.name) + '</span>' +
        '<span class="recap-rank-track"><span class="recap-rank-fill" data-w="' + Math.round((c.count / catMax) * 100) + '"></span></span>' +
        '<span class="recap-rank-count">' + c.count + '回</span></li>';
    }).join('') : '<li class="recap-empty">この年の配信はまだありません</li>';
    applySizes($('recap-categories'));

    $('recap-top').innerHTML = s.topViewed.length ? s.topViewed.map(function (v, i) {
      return '<li>' + videoCard(v, i + 1, jpDate(v.date) + '・' + fmt(v.views) + '回再生・高評価 ' + fmt(v.likes)) + '</li>';
    }).join('') : '<li class="recap-empty">—</li>';

    $('recap-longest-wrap').hidden = !s.longest;
    if (s.longest) {
      $('recap-longest').className = 'recap-longest';
      $('recap-longest').innerHTML = videoCard(s.longest, 0, jpDate(s.longest.date) + '・' + hm(s.longest.sec));
    }

    var tags = function (list) {
      return list.length ? list.map(function (g) {
        return '<li>' + esc(g.name) + (g.count > 1 ? '<span class="recap-tag-n">×' + g.count + '</span>' : '') + '</li>';
      }).join('') : '<li class="recap-empty">なし</li>';
    };
    $('recap-games').innerHTML = tags(s.games);
    $('recap-games-wrap').hidden = !s.games.length;

    // コラボは配信ごとに出す（相手の名前は分かるときだけ）
    var collabs = s.collabStreams || [];
    $('recap-collab-wrap').hidden = !collabs.length;
    $('recap-collab').innerHTML = collabs.map(function (v) {
      return '<li>' + videoCard(v, 0, jpDate(v.date) + (v.with && v.with.length ? '・' + v.with.join('、') + ' さんと' : '')) + '</li>';
    }).join('');

    $('recap-buzz-wrap').hidden = !d.buzzwords.length;
    $('recap-buzz').innerHTML = d.buzzwords.map(function (b, i) {
      var li = i < BUZZ_FIRST ? '<li>' : '<li class="is-more" hidden>';
      // 順位は「その年らしさ」の点数で決まり、出てきた回数の順ではないので回数は出さない
      var vids = b.videos || [];
      if (!vids.length) return li + '<span class="recap-buzz-word">' + esc(b.word) + '</span></li>';
      // 押すとその言葉が出てきた配信が開く
      return li + '<details><summary><span class="recap-buzz-word">' + esc(b.word) + '</span></summary><ul class="recap-buzz-videos">' +
        vids.map(function (v) {
          return '<li><a href="' + esc(safeUrl(v.url)) + '" target="_blank" rel="noopener noreferrer">' + esc(v.title || 'YouTube で見る') + '</a>' +
            (v.date ? '<span class="recap-buzz-date">' + esc(jpDate(v.date)) + '</span>' : '') + '</li>';
        }).join('') + '</ul></details></li>';
    }).join('');
    // 最初は BUZZ_FIRST 語だけ。残りは「もっと見る」で開く
    var more = $('recap-buzz-more'), rest = d.buzzwords.length - BUZZ_FIRST;
    more.hidden = rest <= 0;
    if (rest > 0) {
      more.textContent = 'もっと見る（あと ' + rest + ' 語）';
      more.onclick = function () {
        Array.prototype.forEach.call($('recap-buzz').querySelectorAll('li.is-more'), function (n) { n.hidden = false; });
        more.hidden = true;
        more.setAttribute('aria-expanded', 'true');
      };
    }

    var p = d.posts;
    var postTiles = p ? PLATFORM_LABEL.filter(function (pl) { return p[pl[0]] > 0; }).map(function (pl) {
      return numTile(pl[1], fmt(p[pl[0]]), '件', '');
    }) : [];
    $('recap-posts-wrap').hidden = !postTiles.length;
    $('recap-posts').innerHTML = postTiles.join('');

    $('recap-generated').textContent = (d.final ? 'この年は終わりました（再生数などは、その後の数字に合わせて少しずつ変わります）。' : '年末まで自動で更新しています。') +
      '（集計: ' + new Date(d.generatedAt).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }) + '）';
    $('recap').setAttribute('aria-busy', 'false');
  }

  // ---------------- 画像で保存 ----------------
  var FONT = getComputedStyle(document.body).fontFamily || 'sans-serif';
  function font(weight, size) { return weight + ' ' + size + 'px ' + FONT; }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }
  /** 幅に収まらなければ末尾を「…」で切る */
  function fit(ctx, text, maxW) {
    if (ctx.measureText(text).width <= maxW) return text;
    while (text.length > 1 && ctx.measureText(text + '…').width > maxW) text = text.slice(0, -1);
    return text + '…';
  }

  // 画像の背景イラスト（同じサイトのファイル。読めなければ背景なしで描く）
  var BG_SRC = '/recap-illust.webp';
  // イラストの置き方: 高さ(px)・上端(px)・右端から見せる幅の割合（1 で全部見える）・濃さ（0〜1）
  var ILLUST = { height: 1300, top: 24, visible: 0.72, alpha: 0.45 };
  function loadBg() {
    return new Promise(function (resolve) {
      var img = new Image();
      img.onload = function () { resolve(img.naturalWidth ? img : null); };
      img.onerror = function () { resolve(null); };
      img.src = BG_SRC;
    });
  }

  function drawImage(d, bg) {
    var heat = hasHeat(d);
    var W = 1080, H = heat ? 1320 : 1060, ACC = '#B11E7C', TEXT = '#2c2c3e', MUTED = '#6b6b7b', SOFT = '#fbf6fa', LINE = '#ececf2';
    var c = document.createElement('canvas');
    c.width = W; c.height = H;
    var ctx = c.getContext('2d');
    var s = d.streams;

    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, W, H);
    if (bg) {
      // イラストは右側に置き（タイトルは左寄せ）、文字が読めるよう薄くする
      var bgH = ILLUST.height, bgW = bg.naturalWidth * (bgH / bg.naturalHeight);
      ctx.save();
      ctx.globalAlpha = ILLUST.alpha;
      ctx.drawImage(bg, W - bgW * ILLUST.visible, ILLUST.top, bgW, bgH);
      ctx.restore();
    }
    ctx.fillStyle = ACC;
    ctx.fillRect(0, 0, W, 14);

    // タイトルは左寄せ（右側はイラスト）
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = ACC;
    ctx.font = font(700, 34);
    ctx.fillText('恋乃夜まい', 60, 96);
    ctx.fillStyle = TEXT;
    ctx.font = font(800, 150);
    ctx.fillText(String(d.year), 52, 240);
    ctx.fillStyle = MUTED;
    ctx.font = font(700, 40);
    ctx.fillText('年のまとめ', 60, 300);
    ctx.font = font(400, 26);
    ctx.fillText(d.rangeStart.replace(/-/g, '.') + ' 〜 ' + d.rangeEnd.replace(/-/g, '.') + (d.final ? '' : '（' + jpDate(d.rangeEnd) + '時点）'), 60, 346);

    // 数字のタイル（3 × 2）
    var views = short(s.totalViews), likes = short(s.totalLikes);
    var nt = d.notify || null;
    var tiles = [
      ['YouTube の配信', fmt(s.count), '回'],
      ['YouTube の配信時間', fmt(hours(s.totalSec)), '時間'],
      ['YouTube の再生', views.v, views.u + '回']
    ].concat(nt ? [
      ['通知の総数', fmt(nt.total), '件'],
      ['通知のあった日', fmt(nt.days), '日'],
      ['最長の連続', fmt(nt.longestStreak.days), '日']
    ] : [
      ['YouTube の高評価', likes.v, likes.u],
      ['X のポスト', d.posts ? fmt(d.posts.x) : '—', d.posts ? '件' : ''],
      ['YouTube で配信した日', fmt(s.days), '日']
    ]);
    var tx = 60, ty = 390, tw = 304, th = 150, gap = 24;
    tiles.forEach(function (t, i) {
      var x = tx + (i % 3) * (tw + gap), y = ty + Math.floor(i / 3) * (th + gap);
      ctx.fillStyle = bg ? 'rgba(251,246,250,0.88)' : SOFT;
      roundRect(ctx, x, y, tw, th, 20);
      ctx.fill();
      ctx.textAlign = 'center';
      ctx.fillStyle = MUTED;
      ctx.font = font(400, 24);
      ctx.fillText(t[0], x + tw / 2, y + 44);
      ctx.font = font(800, 60);
      var vw = ctx.measureText(t[1]).width;
      ctx.font = font(700, 26);
      var uw = t[2] ? ctx.measureText(t[2]).width + 4 : 0;
      var startX = x + tw / 2 - (vw + uw) / 2;
      ctx.textAlign = 'left';
      ctx.fillStyle = ACC;
      ctx.font = font(800, 60);
      ctx.fillText(t[1], startX, y + 116);
      if (t[2]) {
        ctx.fillStyle = TEXT;
        ctx.font = font(700, 26);
        ctx.fillText(t[2], startX + vw + 4, y + 116);
      }
    });

    function heading(text, y) {
      ctx.textAlign = 'left';
      ctx.fillStyle = ACC;
      ctx.fillRect(60, y - 26, 8, 30);
      ctx.fillStyle = TEXT;
      ctx.font = font(700, 30);
      ctx.fillText(text, 80, y);
    }

    // 通知の量（ヒートマップ）。通知の記録が無い年は描かず、流行語を上に詰める
    var hy = 790;
    if (heat) {
    heading('通知の量（1 日ごと）', hy);
    var cal = calendar(d.year, d.notifyDaily, d.rangeEnd);
    var step = Math.floor((W - 120) / cal.cols), cell = step - 3;
    var gx = 60 + Math.floor((W - 120 - step * cal.cols) / 2), gy = hy + 52;
    var HEAT = [LINE, '#f4cfe5', '#e58cc2', '#c94a99', ACC];
    ctx.textAlign = 'left';
    ctx.fillStyle = MUTED;
    ctx.font = font(400, 18);
    cal.months.forEach(function (m) { ctx.fillText(m.month + '月', gx + m.col * step, gy - 8); });
    cal.cells.forEach(function (c) {
      var x = gx + c.col * step, y = gy + c.row * step;
      roundRect(ctx, x, y, cell, cell, 3);
      if (c.future) {
        ctx.strokeStyle = LINE;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      } else {
        ctx.fillStyle = HEAT[c.level];
        ctx.fill();
      }
    });
    // 凡例（見出しの右）
    var lx = W - 60, ly2 = hy - 4;
    ctx.textAlign = 'right';
    ctx.fillStyle = MUTED;
    ctx.font = font(400, 18);
    ctx.fillText('多い', lx, ly2);
    lx -= ctx.measureText('多い').width + 8;
    for (var lv = 4; lv >= 0; lv--) {
      lx -= 18;
      roundRect(ctx, lx, ly2 - 16, 18, 18, 3);
      ctx.fillStyle = HEAT[lv];
      ctx.fill();
      lx -= 4;
    }
    ctx.fillStyle = MUTED;
    ctx.fillText('少ない', lx - 4, ly2);
    }

    // 今年の流行語（順位つきの一覧。3 列 × 4 行、列ごとに上から 1〜4・5〜8・9〜12）
    if (d.buzzwords.length) {
      var by = heat ? 1050 : 790;
      heading('今年の流行語', by);
      var COLS = 3, ROWS = 4, colW = (W - 120) / COLS;
      d.buzzwords.slice(0, COLS * ROWS).forEach(function (b, i) {
        var x = 60 + Math.floor(i / ROWS) * colW, y = by + 52 + (i % ROWS) * 44;
        ctx.textAlign = 'left';
        ctx.fillStyle = ACC;
        ctx.font = font(800, 26);
        ctx.fillText(String(i + 1), x + 4, y);
        ctx.fillStyle = TEXT;
        ctx.font = font(700, 26);
        ctx.fillText(fit(ctx, b.word, colW - 64), x + 44, y);
      });
    }

    ctx.textAlign = 'center';
    ctx.fillStyle = MUTED;
    ctx.font = font(400, 22);
    ctx.fillText('配信・再生・高評価は YouTube のアーカイブから集計　koinoyamai.love/recap/' + d.year + '/', W / 2, H - 30);
    return c;
  }

  /** 画像を作っておく（フォントの読み込みを待ってから描く）。Promise<Blob|null> */
  function prepareImage(d) {
    var ready = document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve();
    return Promise.all([ready, loadBg()]).then(function (r) {
      var bg = r[1];
      return new Promise(function (resolve) {
        try { drawImage(d, bg).toBlob(function (b) { resolve(b || null); }, 'image/png'); } catch (e) { resolve(null); }
      });
    });
  }

  function download(blob, name) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
  }

  /** 作っておいた画像を、タップの直後に共有（スマホ）かダウンロード（PC）する */
  function saveImage(d, blob) {
    var name = 'mai-recap-' + d.year + '.png';
    var file = typeof File === 'function' ? new File([blob], name, { type: 'image/png' }) : null;
    // 指で操作する端末だけ共有シート（「画像を保存」で写真に入る）。タッチ対応の PC はダウンロード
    var phone = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
    if (phone && file && navigator.canShare && navigator.canShare({ files: [file] })) {
      navigator.share({ files: [file], title: d.year + '年のまとめ' }).catch(function (e) {
        // 利用者が閉じただけなら何もしない。それ以外の失敗はダウンロードに切り替える
        if (!e || e.name !== 'AbortError') download(blob, name);
      });
      return;
    }
    download(blob, name);
  }

  /** @param {string} msg @param {number[]} [years] まとめのある年（分かるときだけ） */
  function showError(msg, years) {
    var el = $('recap-error');
    var validYears = (years || []).map(Number).filter(Number.isInteger);
    var latest = validYears.length ? Math.max.apply(null, validYears) : 0;
    el.innerHTML = '<p>' + esc(msg) + '</p><div class="recap-error-links">' +
      (latest ? '<a href="/recap/' + latest + '/">最新の年（' + latest + '年）を見る</a>' : '<a href="' + esc(location.pathname + location.search) + '">もう一度読み込む</a>') +
      '<a href="/">トップへ戻る</a></div>';
    el.hidden = false;
    renderYears(years, year);
    $('recap').classList.add('is-error');
    $('recap-range').textContent = '';
    $('recap').setAttribute('aria-busy', 'false');
  }

  /** そのまま画面に出してよい文のエラー */
  function fail(msg, years) {
    var err = new Error(msg);
    err.shown = true;
    err.years = years;
    return err;
  }

  var year = pickYear();
  $('recap-year').textContent = year;
  fetch('/api/recap/' + year, { credentials: 'omit' })
    .catch(function () { throw fail('読み込めませんでした。通信状況を確認してください。'); })
    .then(function (r) {
      if (r.status === 404) {
        return r.json().catch(function () { return {}; }).then(function (body) {
          throw fail(year + '年のまとめはありません。', body.availableYears);
        });
      }
      if (!r.ok) throw fail('読み込みに失敗しました。時間をおいて開き直してください。');
      return r.json();
    })
    .then(function (d) {
      render(d);
      var btn = $('recap-save');
      return prepareImage(d).then(function (blob) {
        if (!blob) return;
        btn.disabled = false;
        btn.addEventListener('click', function () { saveImage(d, blob); });
      });
    })
    .catch(function (e) {
      if (!e.shown) console.error('[recap]', e);
      showError(e.shown ? e.message : '読み込みに失敗しました。時間をおいて開き直してください。', e.years);
    });
})();
