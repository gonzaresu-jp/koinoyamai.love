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
    let ok = false;
    try {
      ok = document.execCommand('copy') === true;
    } catch {
      ok = false;
    }
    document.body.removeChild(ta);
    return ok;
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
    if (!text) return false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      /* execCommand へフォールバック */
    }
    return fallbackCopy(text);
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
    const el = ensureStatus();
    const schedule = (fn) => {
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(fn);
      else setTimeout(fn, 0);
    };
    if (gesture && gesture.commitLiveAnnounce) gesture.commitLiveAnnounce(el, message, schedule);
    else {
      el.textContent = '';
      schedule(() => {
        el.textContent = message;
      });
    }
  }

  document.addEventListener('click', async e => {
    const btn = e.target.closest('.stat-copy-btn');
    if (!btn) return;

    const item = btn.closest('.stat-item');
    const text = copyTextOf(item, btn);
    if (!text) return;

    const ok = await writeStatText(text);
    const view = gesture && gesture.buttonCopyView
      ? gesture.buttonCopyView(ok)
      : { copied: ok === true, announce: ok === true ? 'コピーしました' : null };
    if (!view.copied) return;
    announce(view.announce);

    // UI状態変更（FontAwesome壊さない）
    btn.classList.add('copied');

    // 連打対策
    if (btn._copyTimer) clearTimeout(btn._copyTimer);

    btn._copyTimer = setTimeout(() => {
      btn.classList.remove('copied');
      btn._copyTimer = null;
    }, 900);
  });

  // スマホ幅だけ長押し。成功したときだけ「コピーしました」を出す。
  // タッチは押下中（pointerdown 由来の tick）に userActivation が無くコピーが失敗するため、
  // 成立は記録して pointerup / touchend で実行・再試行する。マウスの長押しも同じ経路。
  function showHoldCopied(item) {
    item.classList.add('is-hold-copied');
    announce('コピーしました');
    if (item._holdTimer) clearTimeout(item._holdTimer);
    item._holdTimer = setTimeout(() => {
      item.classList.remove('is-hold-copied');
      item._holdTimer = null;
    }, 900);
  }

  const hold = gesture && gesture.createStatHoldSession
    ? gesture.createStatHoldSession({
      now: () => Date.now(),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id),
      readText: (state) => copyTextOf(state.el, state.el.querySelector('.stat-copy-btn')),
      write: (text) => writeStatText(text),
      onSuccess: (state) => showHoldCopied(state.el),
    })
    : null;

  document.addEventListener('pointerdown', e => {
    if (!hold || !mobileQuery.matches) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const item = e.target.closest?.('.count-page .stat-item');
    if (!item || !item.querySelector('.stat-copy-btn')) return;
    if (e.target.closest?.('a, button, input, textarea, select')) return;

    hold.pointerDown({
      pointerId: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      item: { el: item, copied: false, inflight: null },
    });
  }, true);

  document.addEventListener('pointermove', e => {
    if (!hold || !mobileQuery.matches) return;
    hold.pointerMove({ pointerId: e.pointerId, x: e.clientX, y: e.clientY });
  }, true);

  function finishPointer(e, type) {
    if (!hold || !mobileQuery.matches) return;
    void hold.pointerUp({
      type,
      pointerId: e.pointerId,
      x: e.clientX,
      y: e.clientY,
    });
  }

  document.addEventListener('pointerup', e => finishPointer(e, 'up'), true);
  document.addEventListener('pointercancel', e => finishPointer(e, 'cancel'), true);
  document.addEventListener('touchend', e => {
    if (!hold || !hold.isActive()) return;
    const t = e.changedTouches && e.changedTouches[0];
    const pointerId = hold.activePointerId();
    if (pointerId == null) return;
    void hold.pointerUp({
      type: 'up',
      pointerId,
      x: t ? t.clientX : 0,
      y: t ? t.clientY : 0,
    });
  }, true);

  document.addEventListener('contextmenu', e => {
    if (!mobileQuery.matches) return;
    if (e.target.closest?.('.count-page .stat-item')) e.preventDefault();
  });

  mobileQuery.addEventListener?.('change', () => {
    if (!mobileQuery.matches && hold && hold.isActive()) {
      const pointerId = hold.activePointerId();
      void hold.pointerUp({ type: 'cancel', pointerId, x: 0, y: 0 });
    }
  });
})();