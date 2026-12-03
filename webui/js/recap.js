// 1 年のまとめ（/recap/<年>/）。データは GET /api/recap/<年>（services/year-recap.js）
// 年は URL の /recap/2026/ か ?year=2026。無ければ今年（JST）。
// 「画像で保存」は Canvas に 1080×1560 のまとめ画像を描いて保存する（外部ライブラリなし。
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

  // ---- 配信カレンダー（ヒートマップ）: 画面と画像で同じ計算を使う ----
  var HEAT_LEVELS = [
    { max: 2 * 3600, label: '〜2時間' },
    { max: 3 * 3600, label: '〜3時間' },
    { max: 4 * 3600, label: '〜4時間' },
    { max: Infinity, label: '4時間〜' }
  ];
  /** その日の配信時間 → 0（配信なし）〜 4 */
  function heatLevel(day) {
    if (!day || !day.count) return 0;
    for (var i = 0; i < HEAT_LEVELS.length; i++) if (day.sec < HEAT_LEVELS[i].max) return i + 1;
    return HEAT_LEVELS.length;
  }
  /**
   * 1 年分のマス（列 = 週・日曜はじまり、行 = 曜日）。
   * @returns {{cols:number, cells:Array<{date:string,col:number,row:number,day:any,level:number,future:boolean}>, months:Array<{month:number,col:number}>}}
   */
  function calendar(year, daily, rangeEnd) {
    var byDate = {};
    (daily || []).forEach(function (x) { byDate[x.date] = x; });
    var start = Date.UTC(year, 0, 1), end = Date.UTC(year + 1, 0, 1);
    var offset = new Date(start).getUTCDay();
    var cells = [], months = [];
    for (var t = start, i = 0; t < end; t += 86400000, i++) {
      var dt = new Date(t), date = dt.toISOString().slice(0, 10);
      var col = Math.floor((i + offset) / 7), row = dt.getUTCDay();
      if (dt.getUTCDate() === 1) months.push({ month: dt.getUTCMonth() + 1, col: col });
      var day = byDate[date] || null;
      cells.push({ date: date, col: col, row: row, day: day, level: heatLevel(day), future: !!rangeEnd && date > rangeEnd });
    }
    return { cols: cells[cells.length - 1].col + 1, cells: cells, months: months };
  }

  function renderHeat(d) {
    var cal = calendar(d.year, d.streams.daily, d.rangeEnd);
    var el = $('recap-heat');
    el.style.setProperty('--cols', cal.cols);
    var html = cal.months.map(function (m) {
      return '<span class="recap-heat-month" data-gc="' + (m.col + 2) + '">' + m.month + '月</span>';
    }).join('');
    html += ['', '月', '', '水', '', '金', ''].map(function (t, r) {
      return '<span class="recap-heat-dow" data-gr="' + (r + 2) + '">' + t + '</span>';
    }).join('');
    html += cal.cells.map(function (c) {
      var tip = jpDate(c.date) + '（' + DOW[c.row] + '）' + (c.day ? ' ' + c.day.count + '回・' + hm(c.day.sec) : c.future ? '' : ' 配信なし');
      return '<span class="recap-heat-cell lv' + c.level + (c.future ? ' is-future' : '') + '" data-gc="' + (c.col + 2) + '" data-gr="' + (c.row + 2) + '" title="' + esc(tip) + '"></span>';
    }).join('');
    el.innerHTML = html;
    // マスの位置は style 属性ではなく CSSOM で入れる（CSP の style-src を締めても崩れない）
    Array.prototype.forEach.call(el.querySelectorAll('[data-gc]'), function (n) { n.style.gridColumn = n.getAttribute('data-gc'); });
    Array.prototype.forEach.call(el.querySelectorAll('[data-gr]'), function (n) { n.style.gridRow = n.getAttribute('data-gr'); });
    var days = (d.streams.daily || []).length;
    el.setAttribute('role', 'img');
    el.setAttribute('aria-label', d.year + '年の配信カレンダー。配信した日は ' + days + '日');
    $('recap-heat-legend').innerHTML = '<span>短い</span>' + [0, 1, 2, 3, 4].map(function (lv) {
      return '<span class="recap-heat-cell lv' + lv + '" title="' + esc(lv ? HEAT_LEVELS[lv - 1].label : '配信なし') + '"></span>';
    }).join('') + '<span>長い</span>';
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

  function render(d) {
    var s = d.streams;
    document.title = d.year + '年のまとめ | まいちゃん通知';
    $('recap-year').textContent = d.year;
    $('recap-range').innerHTML = esc(d.rangeStart.replace(/-/g, '.') + ' 〜 ' + d.rangeEnd.replace(/-/g, '.')) +
      (d.final ? '' : '<span class="recap-badge">' + esc(jpDate(d.rangeEnd)) + '時点・年末まで更新</span>');

    // 年の切り替え
    $('recap-years').innerHTML = (d.availableYears || []).slice().reverse().map(function (y) {
      return '<a href="/recap/' + y + '/"' + (y === d.year ? ' aria-current="page"' : '') + '>' + y + '</a>';
    }).join('');

    var views = short(s.totalViews), likes = short(s.totalLikes);
    $('recap-numbers').innerHTML = [
      numTile('YouTube の配信', fmt(s.count), '回', s.days ? s.days + '日 配信した' : ''),
      numTile('YouTube の配信時間', fmt(hours(s.totalSec)), '時間', s.count ? '1回 平均 ' + hm(s.avgSec) : ''),
      numTile('YouTube の再生', views.v, views.u + '回', 'アーカイブの再生数'),
      numTile('YouTube の高評価', likes.v, likes.u, ''),
      numTile('X のポスト', d.posts ? fmt(d.posts.x) : '—', d.posts ? '件' : '', ''),
      numTile('YouTube の動画', fmt(d.uploads.count), '本', d.uploads.shorts ? 'うちショート ' + d.uploads.shorts + '本' : '')
    ].join('');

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
  function loadBg() {
    return new Promise(function (resolve) {
      var img = new Image();
      img.onload = function () { resolve(img.naturalWidth ? img : null); };
      img.onerror = function () { resolve(null); };
      img.src = BG_SRC;
    });
  }

  function drawImage(d, bg) {
    var W = 1080, H = 1560, ACC = '#B11E7C', TEXT = '#2c2c3e', MUTED = '#6b6b7b', SOFT = '#fbf6fa', LINE = '#ececf2';
    var c = document.createElement('canvas');
    c.width = W; c.height = H;
    var ctx = c.getContext('2d');
    var s = d.streams;

    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, W, H);
    if (bg) {
      // イラストは右側に置き（タイトルは左寄せ）、文字が読めるよう薄くする
      var bgH = 1300, bgW = bg.naturalWidth * (bgH / bg.naturalHeight);
      ctx.save();
      ctx.globalAlpha = 0.3;
      ctx.drawImage(bg, W - bgW * 0.72, 24, bgW, bgH);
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
    var tiles = [
      ['YouTube の配信', fmt(s.count), '回'],
      ['YouTube の配信時間', fmt(hours(s.totalSec)), '時間'],
      ['YouTube の再生', views.v, views.u + '回'],
      ['YouTube の高評価', likes.v, likes.u],
      ['X のポスト', d.posts ? fmt(d.posts.x) : '—', d.posts ? '件' : ''],
      ['YouTube で配信した日', fmt(s.days), '日']
    ];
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

    // 月ごとの配信
    var cy = 770;
    heading('月ごとの配信（YouTube）', cy);
    var chartTop = cy + 40, chartH = 140, bw = 60, bgap = (W - 120 - bw * 12) / 11;
    var max = 0;
    s.monthly.forEach(function (m) { if (m.count > max) max = m.count; });
    s.monthly.forEach(function (m, i) {
      var x = 60 + i * (bw + bgap);
      var h = max ? Math.max(m.count ? 8 : 3, Math.round((m.count / max) * chartH)) : 3;
      ctx.fillStyle = m.count ? ACC : LINE;
      roundRect(ctx, x, chartTop + chartH - h, bw, h, 8);
      ctx.fill();
      ctx.textAlign = 'center';
      if (m.count) {
        ctx.fillStyle = TEXT;
        ctx.font = font(700, 22);
        ctx.fillText(String(m.count), x + bw / 2, chartTop + chartH - h - 10);
      }
      ctx.fillStyle = MUTED;
      ctx.font = font(400, 20);
      ctx.fillText(m.month + '月', x + bw / 2, chartTop + chartH + 30);
    });

    // 配信カレンダー（ヒートマップ）
    var hy = 1050;
    heading('配信カレンダー（YouTube）', hy);
    var cal = calendar(d.year, s.daily, d.rangeEnd);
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
    ctx.fillText('長い', lx, ly2);
    lx -= ctx.measureText('長い').width + 8;
    for (var lv = 4; lv >= 0; lv--) {
      lx -= 18;
      roundRect(ctx, lx, ly2 - 16, 18, 18, 3);
      ctx.fillStyle = HEAT[lv];
      ctx.fill();
      lx -= 4;
    }
    ctx.fillStyle = MUTED;
    ctx.fillText('短い', lx - 4, ly2);

    // 今年の流行語（チップを横に並べ、3 行に収まるだけ）
    if (d.buzzwords.length) {
      var by = 1290;
      heading('今年の流行語', by);
      var x0 = 60, xr = W - 60, rowH = 52, rowGap = 12, maxRows = 3;
      var bx = x0, row = 0;
      for (var i = 0; i < d.buzzwords.length; i++) {
        var top3 = i < 3;
        // 順位（小さめの数字）＋言葉
        var rank = String(i + 1);
        ctx.font = font(800, top3 ? 22 : 20);
        var rw = ctx.measureText(rank).width + 10;
        ctx.font = font(700, top3 ? 28 : 24);
        var label = fit(ctx, d.buzzwords[i].word, 360);
        var lw = ctx.measureText(label).width;
        var cw = rw + lw + 40;
        if (bx + cw > xr) {
          row++;
          bx = x0;
          if (row >= maxRows) break;
        }
        var y = by + 28 + row * (rowH + rowGap);
        ctx.fillStyle = top3 ? ACC : (bg ? 'rgba(247,224,239,0.92)' : '#f7e0ef');
        roundRect(ctx, bx, y, cw, rowH, rowH / 2);
        ctx.fill();
        var base = y + rowH / 2 + (top3 ? 10 : 9);
        ctx.textAlign = 'left';
        ctx.font = font(800, top3 ? 22 : 20);
        ctx.fillStyle = top3 ? 'rgba(255,255,255,0.85)' : ACC;
        ctx.fillText(rank, bx + 20, base - 1);
        ctx.font = font(700, top3 ? 28 : 24);
        ctx.fillStyle = top3 ? '#fff' : TEXT;
        ctx.fillText(label, bx + 20 + rw, base);
        bx += cw + 12;
      }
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

  function showError(msg) {
    var el = $('recap-error');
    el.textContent = msg;
    el.hidden = false;
    $('recap-range').textContent = '';
    $('recap').setAttribute('aria-busy', 'false');
  }

  var year = pickYear();
  $('recap-year').textContent = year;
  fetch('/api/recap/' + year, { credentials: 'omit' })
    .then(function (r) {
      if (r.status === 404) throw new Error(year + '年のまとめはありません。');
      if (!r.ok) throw new Error('読み込みに失敗しました。時間をおいて開き直してください。');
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
    .catch(function (e) { showError(e.message || '読み込みに失敗しました。'); });
})();
