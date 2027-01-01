// panel.js - 左パネルの開閉・スワイプ・画像比率による幅計算

(() => {
  const root = document.querySelector('.left-mai');
  // ===== パネル幅の動的計算 =====
  const maskImg = root ? root.querySelector('.mask img') : document.querySelector('.left-mai .mask img');
  const panelVarTarget = root || document.documentElement;
  let lastPanelWidth = '';
  let panelWidthDirty = true;

  function applyPanelWidth() {
    if (!maskImg) return;
    const nw = maskImg.naturalWidth;
    const nh = maskImg.naturalHeight;
    if (!nw || !nh) return;
    panelWidthDirty = false;
    const nextWidth = `${window.innerHeight * (nw / nh) - 100}px`;
    if (nextWidth !== lastPanelWidth) {
      lastPanelWidth = nextWidth;
      panelVarTarget.style.setProperty('--panel-width', nextWidth);
    }
  }

  function schedulePanelWidth() {
    if (!maskImg) return;
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(applyPanelWidth);
    } else {
      applyPanelWidth();
    }
  }

  if (maskImg) {
    // 初期表示時はパネルが閉じているため、初期スクリプト評価直後の強制リフローと :root 再計算を避ける
    const initPanelWidth = () => {
      if (maskImg.complete && maskImg.naturalWidth) {
        schedulePanelWidth();
      } else {
        maskImg.addEventListener('load', schedulePanelWidth, { once: true });
      }
    };
    if (document.readyState === 'complete') {
      initPanelWidth();
    } else {
      window.addEventListener('load', initPanelWidth, { once: true });
    }
    // resize: 前回値をキャッシュして必要なときだけ反映
    let _rafId = 0;
    window.addEventListener('resize', () => {
      panelWidthDirty = true;
      cancelAnimationFrame(_rafId);
      _rafId = requestAnimationFrame(applyPanelWidth);
    });
  }

  // ===== パネル開閉 =====
  if (!root) return;

  const btn = root.querySelector('button.open');
  const imgbtn = root.querySelector('.mask');

  /** 開閉の状態は必ずここで変える（見た目と読み上げの状態を揃えるため） */
  const setOpen = isOpen => {
    if (isOpen && panelWidthDirty) applyPanelWidth();
    if (isOpen) root.classList.add('is-open');
    else root.classList.remove('is-open');
    btn?.setAttribute('aria-expanded', String(isOpen));
    btn?.setAttribute('aria-label', isOpen ? 'パネルを閉じる' : 'パネルを開く');
  };

  const toggle = e => {
    // カルーセル内のクリックは無視
    if (e.target.closest('.stats-carousel') || e.target.closest('.carousel-dots')) return;
    e.preventDefault();
    setOpen(!root.classList.contains('is-open'));
  };

  btn?.addEventListener('click', toggle, { passive: false });
  imgbtn?.addEventListener('click', toggle, { passive: false });

  // ===== 横スワイプ =====
  let startX = 0;
  let startY = 0;
  let tracking = false;
  const THRESHOLD = 50;

  const onStart = e => {

    if (e.target.closest('.stats-carousel')) return;

    const p = e.touches?.[0] ?? e;
    startX = p.clientX;
    startY = p.clientY;
    tracking = true;
  };

  const onEnd = e => {

    if (e.target.closest('.stats-carousel')) return;

    if (!tracking) return;
    tracking = false;

    const p = e.changedTouches?.[0] ?? e;
    const dx = p.clientX - startX;
    const dy = p.clientY - startY;

    if (Math.abs(dx) < Math.abs(dy)) return;

    if (dx > THRESHOLD) setOpen(true);
    else if (dx < -THRESHOLD) setOpen(false);
  };

  root.addEventListener('touchstart', onStart, { passive: true });
  root.addEventListener('touchend', onEnd, { passive: true });
  root.addEventListener('mousedown', onStart);
  window.addEventListener('mouseup', onEnd);
})();
