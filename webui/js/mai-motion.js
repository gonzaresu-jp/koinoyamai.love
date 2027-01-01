// mai-motion.js - 統一ブラーフェードイン・スクロールリビール・ページ上部へ戻るボタン（全ページ共通）

(() => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const prefersReducedMotion = () =>
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

  /**
   * スクロール連動ブラーリビール（画面外の要素のみ対象にし、ファーストビューを隠さない）
   */
  function initScrollReveal() {
    if (prefersReducedMotion() || typeof IntersectionObserver === 'undefined') return;

    const selector = [
      '.dl-card',
      '.dl-req-card',
      '.dl-help-card',
      '.dl-pwa-callout',
      '.logs-timeline .log-card:not(.hidden-log)',
      '.service-intro',
      '.future-section',
    ].join(', ');

    const nodes = Array.from(document.querySelectorAll(selector));
    if (!nodes.length) return;

    const foldY = window.innerHeight * 0.96;
    const targets = nodes.filter(el => {
      const rect = el.getBoundingClientRect();
      return rect.height > 0 && rect.top > foldY;
    });
    if (!targets.length) return;

    targets.forEach((el, idx) => {
      el.classList.add('mai-reveal');
      el.style.transitionDelay = `${Math.min((idx % 3) * 60, 120)}ms`;
    });

    const io = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        if (!entry.isIntersecting) return;
        entry.target.classList.add('is-revealed');
        setTimeout(() => { entry.target.style.transitionDelay = ''; }, 700);
        io.unobserve(entry.target);
      });
    }, {
      rootMargin: '0px 0px -24px 0px',
      threshold: 0.04,
    });

    targets.forEach(el => io.observe(el));
  }

  /**
   * ページ上部へ戻るボタン（恋乃夜まい専用透過素材）
   */
  function initScrollTopButton() {
    if (document.querySelector('.mai-scroll-top')) return;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mai-scroll-top';
    btn.setAttribute('aria-label', 'ページ上部へ戻る');
    btn.title = 'ページ上部へ戻る';

    const circle = document.createElement('span');
    circle.className = 'mai-scroll-top-circle';
    circle.setAttribute('aria-hidden', 'true');

    const clip = document.createElement('span');
    clip.className = 'mai-scroll-top-clip';
    clip.setAttribute('aria-hidden', 'true');

    const img = document.createElement('img');
    img.className = 'mai-scroll-top-img';
    img.src = '/scroll-top-mai.webp';
    img.alt = '';
    img.width = 208;
    img.height = 280;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.draggable = false;
    img.addEventListener('error', () => { img.hidden = true; });
    clip.appendChild(img);

    const arrow = document.createElement('span');
    arrow.className = 'mai-scroll-top-arrow';
    arrow.setAttribute('aria-hidden', 'true');
    arrow.innerHTML = '<svg viewBox="0 0 48 30" focusable="false"><polyline points="8,23 24,7 40,23" /></svg>';

    btn.append(circle, arrow, clip);

    document.body.appendChild(btn);

    let ticking = false;
    let lastLift = '0px';
    let cachedFooter = null;
    const updateVisibility = () => {
      const y = window.scrollY || window.pageYOffset || 0;
      const visible = y > 320;
      btn.classList.toggle('is-visible', visible);

      // 非表示の間（スクロール量が小さい初期表示など）はフッター位置のレイアウト計測を省く
      if (!visible) {
        if (lastLift !== '0px') {
          lastLift = '0px';
          btn.style.setProperty('--mai-top-lift', '0px');
        }
        ticking = false;
        return;
      }

      // フッターが画面内に収まる高さ（主にPC）ではフッター上端の上へ押し上げて重なりを防ぐ。
      // フッター自体が画面高さを超える環境（スマホ1列等）では画面外へ押し出さず右下へ留め、
      // フッター下部の専用余白（padding-bottom）で最下部の重なりを防ぐ。
      if (!cachedFooter || !cachedFooter.isConnected) {
        cachedFooter = document.getElementById('siteFooter') || document.querySelector('footer');
      }
      let nextLift = '0px';
      if (cachedFooter) {
        const rect = cachedFooter.getBoundingClientRect();
        const btnH = btn.offsetHeight || 112;
        const baseBottom = window.innerWidth <= 600 ? 12 : 18;
        const maxLift = Math.max(0, window.innerHeight - btnH - baseBottom - 16);
        const overlap = window.innerHeight - rect.top;
        if (overlap > 0 && rect.height <= maxLift) {
          nextLift = `${Math.round(Math.min(overlap, maxLift))}px`;
        }
      }
      if (nextLift !== lastLift) {
        lastLift = nextLift;
        btn.style.setProperty('--mai-top-lift', nextLift);
      }
      ticking = false;
    };

    const onScroll = () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(updateVisibility);
    };

    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
    updateVisibility();

    btn.addEventListener('click', () => {
      window.scrollTo({
        top: 0,
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      });
    });
  }

  let initialized = false;
  function initAll() {
    if (initialized) return;
    initialized = true;
    window.removeEventListener('scroll', onEarlyScroll);
    initScrollReveal();
    initScrollTopButton();
  }

  function onEarlyScroll() {
    initAll();
  }

  function scheduleInit() {
    // 初期描画と非同期CSS適用の直後に同期リフローを起こさないよう、アイドル時（または次タスク）に初期化する
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(initAll, { timeout: 1000 });
    } else {
      window.setTimeout(initAll, 0);
    }
  }

  if (document.readyState === 'complete') {
    scheduleInit();
  } else {
    window.addEventListener('scroll', onEarlyScroll, { passive: true, once: true });
    window.addEventListener('load', scheduleInit, { once: true });
  }
})();
