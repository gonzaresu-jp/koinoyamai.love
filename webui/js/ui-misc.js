// ui-misc.js - ログ設定メニューの開閉・コピーボタン

// ===== ログ設定メニュー & リンク設定メニュー =====
(() => {
  const logBtn = document.getElementById('btn-log-settings');
  const logMenu = document.getElementById('log-settings-container');
  const linkBtn = document.getElementById('btn-link-settings');
  const linkMenu = document.getElementById('link-settings-container');

  if (logBtn && logMenu) {
    logBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = logMenu.classList.toggle('is-open');
      logBtn.setAttribute('aria-expanded', String(open));
      logMenu.setAttribute('aria-hidden', String(!open));
      
      // リンク設定が開いていたら閉じる
      if (open && linkMenu && linkMenu.classList.contains('is-open')) {
        linkMenu.classList.remove('is-open');
        linkBtn.setAttribute('aria-expanded', 'false');
        linkMenu.setAttribute('aria-hidden', 'true');
      }
    });
  }

  if (linkBtn && linkMenu) {
    linkBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = linkMenu.classList.toggle('is-open');
      linkBtn.setAttribute('aria-expanded', String(open));
      linkMenu.setAttribute('aria-hidden', String(!open));

      // ログ設定が開いていたら閉じる
      if (open && logMenu && logMenu.classList.contains('is-open')) {
        logMenu.classList.remove('is-open');
        logBtn.setAttribute('aria-expanded', 'false');
        logMenu.setAttribute('aria-hidden', 'true');
      }
    });
  }

  // メニュー外クリックで閉じる
  document.addEventListener('click', e => {
    // ログ設定
    if (logBtn && logMenu && !logBtn.contains(e.target) && !logMenu.contains(e.target)) {
      logMenu.classList.remove('is-open');
      logBtn.setAttribute('aria-expanded', 'false');
      logMenu.setAttribute('aria-hidden', 'true');
    }
    // リンク設定
    if (linkBtn && linkMenu && !linkBtn.contains(e.target) && !linkMenu.contains(e.target)) {
      linkMenu.classList.remove('is-open');
      linkBtn.setAttribute('aria-expanded', 'false');
      linkMenu.setAttribute('aria-hidden', 'true');
    }
  });
})();


// ===== stat コピーボタン（PC）／長押しコピー（スマホ幅） =====
(() => {
  const gesture = globalThis.StatCopyGesture;
  const mobileQuery = window.matchMedia('(max-width: 800px)');

  function fallbackCopy(text) {
    const ta = Object.assign(document.createElement('textarea'), {
      value: text,
      readOnly: true,
    });

    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.left = '-1000px';

    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  }

  function copyTextOf(item, btn) {
    const label = item?.querySelector('.label')?.textContent ?? '';
    const id = btn?.dataset.copyTarget;
    const valueText = (id
      ? document.getElementById(id)
      : item?.querySelector('.value')
    )?.textContent ?? '';
    if (gesture) return gesture.statCopyText(label, valueText);
    return `${String(label).trim()} ${String(valueText).trim()}`.trim();
  }

  async function writeStatText(text) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return;
      }
    } catch {
      /* execCommand へフォールバック */
    }
    fallbackCopy(text);
  }

  function ensureStatus() {
    let el = document.getElementById('stat-copy-status');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'stat-copy-status';
    el.className = 'sr-only';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    document.body.appendChild(el);
    return el;
  }

  function announce(message) {
    ensureStatus().textContent = message;
  }

  document.addEventListener('click', async e => {
    const btn = e.target.closest('.stat-copy-btn');
    if (!btn) return;

    const item = btn.closest('.stat-item');
    const text = copyTextOf(item, btn);
    if (!text) return;

    await writeStatText(text);
    announce('コピーしました');

    // UI状態変更（FontAwesome壊さない）
    btn.classList.add('copied');

    // 連打対策
    if (btn._copyTimer) clearTimeout(btn._copyTimer);

    btn._copyTimer = setTimeout(() => {
      btn.classList.remove('copied');
      btn._copyTimer = null;
    }, 900);
  });

  // スマホ幅だけ。ボタンは CSS で非表示。移動したらキャンセルし、500ms 留まったらコピーする。
  let active = null;

  function clearActive() {
    if (!active) return;
    clearTimeout(active.timer);
    active = null;
  }

  async function copyFromItem(item) {
    const btn = item.querySelector('.stat-copy-btn');
    const text = copyTextOf(item, btn);
    if (!text) return;
    await writeStatText(text);
    item.classList.add('is-hold-copied');
    announce('コピーしました');
    if (item._holdTimer) clearTimeout(item._holdTimer);
    item._holdTimer = setTimeout(() => {
      item.classList.remove('is-hold-copied');
      item._holdTimer = null;
    }, 900);
  }

  document.addEventListener('pointerdown', e => {
    if (!gesture || !mobileQuery.matches) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const item = e.target.closest?.('.count-page .stat-item');
    if (!item || !item.querySelector('.stat-copy-btn')) return;
    if (e.target.closest?.('a, button, input, textarea, select')) return;

    clearActive();
    const down = gesture.stepLongPress(null, {
      type: 'down',
      pointerId: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      now: Date.now(),
    });
    const pointerId = e.pointerId;
    const timer = setTimeout(() => {
      if (!active || active.pointerId !== pointerId) return;
      const tick = gesture.stepLongPress(active.pending, {
        type: 'tick',
        pointerId,
        x: active.pending.x,
        y: active.pending.y,
        now: Date.now(),
      });
      active.pending = tick.pending;
      if (tick.action === 'copy') void copyFromItem(item);
    }, gesture.HOLD_MS);
    active = { pointerId, pending: down.pending, timer, item };
  }, true);

  document.addEventListener('pointermove', e => {
    if (!active || e.pointerId !== active.pointerId || !gesture) return;
    const stepped = gesture.stepLongPress(active.pending, {
      type: 'move',
      pointerId: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      now: Date.now(),
    });
    active.pending = stepped.pending;
    if (stepped.action === 'cancel') clearActive();
  }, true);

  function finishPointer(e, type) {
    if (!active || e.pointerId !== active.pointerId || !gesture) return;
    const item = active.item;
    const stepped = gesture.stepLongPress(active.pending, {
      type,
      pointerId: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      now: Date.now(),
    });
    clearActive();
    if (stepped.action === 'copy') void copyFromItem(item);
  }

  document.addEventListener('pointerup', e => finishPointer(e, 'up'), true);
  document.addEventListener('pointercancel', e => finishPointer(e, 'cancel'), true);

  document.addEventListener('contextmenu', e => {
    if (!mobileQuery.matches) return;
    if (e.target.closest?.('.count-page .stat-item')) e.preventDefault();
  });

  mobileQuery.addEventListener?.('change', () => {
    if (!mobileQuery.matches) clearActive();
  });
})();