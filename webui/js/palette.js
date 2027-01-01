// palette.js - コマンドパレット (Ctrl+K / Cmd+K)
//   通常入力: アーカイブ全文検索 (/archive/?q=)
//   /xxx    : ページジャンプ (候補表示あり。未入力のときも候補にページ一覧を出す)
//   ヘッダーの検索ボタン（data-palette-open）のクリックでも開く
//   /admin  : 管理画面へ遷移するが候補には出さない (隠しコマンド)
// main.js から side-effect import され main.bundle.min.js に同梱される。
import './modal-focus.js';

(function () {
  if (window.__maiPaletteInit) return;
  window.__maiPaletteInit = true;

  var PAGES = [
    { path: '/', name: 'トップページ', keys: ['top', 'home', 'トップ', 'ほーむ', 'とっぷ'] },
    { path: '/archive/', name: '配信アーカイブ検索', keys: ['archive', 'アーカイブ', '検索', '動画', 'はいしん', 'けんさく', 'どうが'] },
    { path: '/recap/', name: '1年のまとめ', keys: ['recap', 'まとめ', '年間', '振り返り', '流行語', 'ふりかえり', 'ねんかん'] },
    { path: '/logs/', name: 'アップデート履歴', keys: ['logs', 'log', 'ログ', '履歴', '更新', 'りれき', 'こうしん'] },
    { path: '/status/', name: 'ステータス', keys: ['status', 'ステータス', '稼働', 'かどう'] },
    { path: '/twitter-media/', name: 'メディアアーカイブ', keys: ['media', 'メディア', '画像', 'がぞう'] },
    { path: '/download/', name: 'アプリをダウンロード（Android / Windows）', keys: ['download', 'ダウンロード', 'アプリ', 'apk', 'windows', 'win', 'ウィンドウズ', 'android', 'アンドロイド', 'あぷり'] },
    { path: '/future/', name: '今後の開発予定', keys: ['future', '予定', '開発', '計画', 'こんご', 'かいはつ', 'よてい', 'けいかく'] },
    { path: '/guide/', name: '使い方・このサービスについて', keys: ['guide', 'ガイド', '使い方', '対応', 'つかいかた', 'たいおう', 'info', 'について', 'サービス', 'さーびす'] },
    { path: '/report/', name: '不具合報告', keys: ['report', 'bug', '不具合', '報告', 'ばぐ', 'ふぐあい', 'ほうこく', 'お問い合わせ'] },
    { path: '/privacy/', name: 'プライバシーポリシー', keys: ['privacy', 'プライバシー', '個人情報'] },
  ];
  // 候補に出さない隠しコマンド: 完全一致のみ遷移
  var HIDDEN_PATH = '/admin.html';

  // カタカナ→ひらがな正規化 (あーかいぶ → アーカイブ に一致させる)
  function kana(s) {
    return String(s || '').replace(/[ァ-ヶ]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) - 0x60);
    });
  }

  var overlay = null;
  var box = null;
  var input = null;
  var list = null;
  var rows = []; // {kind, url, label, sub} 選択可能行
  var selIdx = 0;
  var releaseFocus = null;

  // スタイルは webui/style.css（#mai-palette-*）。CSP の style-src から 'unsafe-inline' を外せるよう style 要素の動的注入はしない

  function buildDom() {
    overlay = document.createElement('div');
    overlay.id = 'mai-palette-overlay';
    overlay.style.display = 'none';

    box = document.createElement('div');
    box.id = 'mai-palette-box';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-label', '検索とページ移動');

    input = document.createElement('input');
    input.id = 'mai-palette-input';
    input.type = 'text';
    input.setAttribute('aria-label', '検索キーワード、または / に続けてページ名');
    input.placeholder = '検索 / ページ移動は / から (例: /archive)';
    input.autocomplete = 'off';

    list = document.createElement('div');
    list.id = 'mai-palette-list';

    box.appendChild(input);
    box.appendChild(list);
    overlay.appendChild(box);
    document.body.appendChild(overlay);

    overlay.addEventListener('mousedown', function (e) {
      if (e.target === overlay) close();
    });
    input.addEventListener('input', function () { selIdx = 0; render(); });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown') { e.preventDefault(); moveSel(1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); moveSel(-1); }
      else if (e.key === 'Enter') {
        if (e.isComposing) return;
        e.preventDefault();
        activate();
      } else if (e.key === 'Escape') { e.preventDefault(); close(); }
    });
    list.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('.mai-palette-row[data-idx]') : null;
      if (!btn) return;
      var idx = parseInt(btn.dataset.idx, 10);
      if (idx >= 0 && idx < rows.length) go(rows[idx].url);
    });
    list.addEventListener('mousemove', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('.mai-palette-row[data-idx]') : null;
      if (!btn) return;
      var idx = parseInt(btn.dataset.idx, 10);
      if (idx >= 0 && idx < rows.length && idx !== selIdx) { selIdx = idx; paintSel(); }
    });
  }

  function matchPages(term) {
    term = kana(term.toLowerCase());
    return PAGES.filter(function (p) {
      if (!term) return true;
      if (kana(p.name.toLowerCase()).indexOf(term) !== -1) return true;
      if (p.path.toLowerCase().indexOf(term) !== -1) return true;
      return p.keys.some(function (k) { return kana(k.toLowerCase()).indexOf(term) !== -1; });
    });
  }

  function currentRows() {
    var q = input.value;
    if (q.charAt(0) === '/') {
      var term = q.slice(1).trim().toLowerCase();
      return matchPages(term).map(function (p) {
        return { kind: 'page', url: p.path, label: p.name, sub: p.path };
      });
    }
    var t = q.trim();
    // 未入力: ページ一覧だけ見せる（何も選ばずに Enter を押しても移動しない）
    if (!t) return matchPages('').map(function (p) {
      return { kind: 'page', url: p.path, label: p.name, sub: p.path };
    });
    return [{ kind: 'search', url: '/archive/?q=' + encodeURIComponent(t), label: '「' + t + '」をアーカイブ検索', sub: '' }];
  }

  function makeHintRow(text) {
    var div = document.createElement('div');
    div.className = 'mai-palette-row hint';
    div.textContent = text;
    return div;
  }

  function render() {
    rows = currentRows();
    if (!input.value.trim()) selIdx = -1;
    else if (selIdx < 0) selIdx = 0;
    if (selIdx >= rows.length) selIdx = Math.max(0, rows.length - 1);
    while (list.firstChild) list.removeChild(list.firstChild);
    if (!rows.length) {
      list.appendChild(makeHintRow('一致するページがありません'));
      return;
    }
    var frag = document.createDocumentFragment();
    if (!input.value.trim()) {
      frag.appendChild(makeHintRow('キーワードを入力して Enter でアーカイブ検索'));
    }
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mai-palette-row' + (i === selIdx ? ' selected' : '');
      btn.dataset.idx = String(i);

      var tag = document.createElement('span');
      tag.className = r.kind === 'search' ? 'tag search' : 'tag page';
      tag.textContent = r.kind === 'search' ? '検索' : 'ページ';
      btn.appendChild(tag);

      var labelSpan = document.createElement('span');
      labelSpan.textContent = r.label;
      btn.appendChild(labelSpan);

      if (r.sub) {
        var subSpan = document.createElement('span');
        subSpan.className = 'path';
        subSpan.textContent = r.sub;
        btn.appendChild(subSpan);
      }
      frag.appendChild(btn);
    }
    list.appendChild(frag);
  }

  function paintSel() {
    var btns = list.querySelectorAll('.mai-palette-row[data-idx]');
    for (var i = 0; i < btns.length; i++) {
      if (i === selIdx) {
        btns[i].classList.add('selected');
        if (btns[i].scrollIntoView) btns[i].scrollIntoView({ block: 'nearest' });
      } else {
        btns[i].classList.remove('selected');
      }
    }
  }

  function moveSel(d) {
    if (!rows.length) return;
    selIdx = selIdx < 0 ? (d > 0 ? 0 : rows.length - 1) : (selIdx + d + rows.length) % rows.length;
    paintSel();
  }

  function isSafeInternalUrl(url) {
    return typeof url === 'string'
      && url.charAt(0) === '/'
      && url.charAt(1) !== '/'
      && url.charAt(1) !== '\\'
      && !/[\u0000-\u001f\u007f]/.test(url);
  }

  function go(url) {
    if (!isSafeInternalUrl(url)) return;
    close();
    location.href = url;
  }

  function activate() {
    var q = input.value;
    if (rows.length) {
      if (selIdx < 0) return;
      go(rows[Math.min(selIdx, rows.length - 1)].url);
      return;
    }
    // 候補なし + /admin 完全一致 → 隠し遷移
    if (q.charAt(0) === '/' && q.slice(1).trim().toLowerCase() === 'admin') {
      go(HIDDEN_PATH);
    }
  }

  function open() {
    if (!overlay) buildDom();
    if (isOpen()) return;
    overlay.style.display = 'flex';
    input.value = '';
    render();
    releaseFocus = window.maiModalFocus(box, { initialFocus: input });
  }

  function close() {
    if (overlay) overlay.style.display = 'none';
    if (releaseFocus) { releaseFocus(); releaseFocus = null; }
  }

  function isOpen() {
    return !!overlay && overlay.style.display !== 'none';
  }

  function inEditable(el) {
    if (!el) return false;
    var tag = (el.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
    return !!(el.isContentEditable);
  }

  document.addEventListener('keydown', function (e) {
    var hotkey = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey
      && (e.key === 'k' || e.key === 'K');
    if (hotkey) {
      e.preventDefault();
      if (isOpen()) close();
      else open();
      return;
    }
    if (e.key === 'Escape' && isOpen() && !inEditable(document.activeElement)) close();
  });
  document.addEventListener('click', function (e) {
    if (e.target && e.target.closest && e.target.closest('[data-palette-open]')) open();
  });
})();
