// carousel.js - カルーセル制御（高さ可変・スワイプ・ラベル付きタブ）

const carousel = document.querySelector('.stats-carousel');
const inner = document.querySelector('.stats-carousel-inner');
const dotsWrap = document.querySelector('.carousel-dots');

if (!carousel || !inner || !dotsWrap) {
  console.warn('[carousel] required element missing');
}

let current = 0;
let startX = 0;
let startY = 0;
let tracking = false;
let updateRafId = 0;
let lastTransform = '';
let lastHeight = '';

const pages = inner ? inner.querySelectorAll('.stats-page') : [];
const maxPage = pages.length - 1;
const threshold = 60;
const tabs = [];

/** スライド位置・高さ・タブをまとめて更新（読み取り先行で forced reflow 回避） */
function update() {
  if (!inner || !carousel) return;

  const activePage = pages[current];
  const nextHeight = activePage ? (activePage.scrollHeight + 'px') : '';
  const nextTransform = `translateX(calc(-${current * 100}% - ${current * 48}px))`;

  if (nextTransform !== lastTransform) {
    lastTransform = nextTransform;
    inner.style.transform = nextTransform;
  }

  if (nextHeight && nextHeight !== lastHeight) {
    lastHeight = nextHeight;
    carousel.style.height = nextHeight;
  }

  // 画面外のスライドへ Tab キーや読み上げで入れないようにする
  pages.forEach((page, i) => {
    if (i === current) {
      page.removeAttribute('inert');
      page.removeAttribute('aria-hidden');
    } else {
      page.setAttribute('inert', '');
      page.setAttribute('aria-hidden', 'true');
    }
  });

  tabs.forEach((tab, i) => {
    tab.setAttribute('aria-selected', i === current ? 'true' : 'false');
    tab.tabIndex = i === current ? 0 : -1;
  });

  if (arrowPrev) arrowPrev.disabled = current === 0;
  if (arrowNext) arrowNext.disabled = current === maxPage;
}

/** 同一フレーム内の複数更新を 1 回にまとめる */
function scheduleUpdate() {
  if (updateRafId) return;
  updateRafId = requestAnimationFrame(() => {
    updateRafId = 0;
    update();
  });
}

/** 何が見られるか分かるラベル付きタブと左右矢印を生成（ラベルは各ページの aria-label） */
let arrowPrev = null;
let arrowNext = null;

function initTabs() {
  if (!dotsWrap) return;

  dotsWrap.innerHTML = '';
  tabs.length = 0;

  // 左矢印
  arrowPrev = document.createElement('button');
  arrowPrev.type = 'button';
  arrowPrev.className = 'carousel-arrow carousel-arrow-prev';
  arrowPrev.setAttribute('aria-label', '前のページへ');
  arrowPrev.innerHTML = '<i class="fa-solid fa-angle-left" aria-hidden="true"></i>';
  arrowPrev.addEventListener('click', () => {
    if (current > 0) {
      current--;
      scheduleUpdate();
    }
  });
  dotsWrap.appendChild(arrowPrev);

  // タブ
  const tablist = document.createElement('div');
  tablist.className = 'carousel-tabs';
  tablist.setAttribute('role', 'tablist');
  tablist.setAttribute('aria-label', 'カウント・予定表・登録者推移の切り替え');
  pages.forEach((page, i) => {
    if (!page.id) page.id = `stats-panel-${i + 1}`;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'carousel-tab';
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-controls', page.id);
    b.textContent = page.getAttribute('aria-label') || `ページ ${i + 1}`;
    b.addEventListener('click', () => {
      current = i;
      scheduleUpdate();
    });
    tablist.appendChild(b);
    tabs.push(b);
  });
  tablist.addEventListener('keydown', e => {
    const from = tabs.indexOf(e.target);
    if (from < 0) return;
    let next = -1;
    if (e.key === 'ArrowRight') next = (from + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') next = (from - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    if (next < 0) return;
    e.preventDefault();
    current = next;
    update();
    tabs[next].focus({ preventScroll: true });
  });
  dotsWrap.appendChild(tablist);

  // 右矢印
  arrowNext = document.createElement('button');
  arrowNext.type = 'button';
  arrowNext.className = 'carousel-arrow carousel-arrow-next';
  arrowNext.setAttribute('aria-label', '次のページへ');
  arrowNext.innerHTML = '<i class="fa-solid fa-angle-right" aria-hidden="true"></i>';
  arrowNext.addEventListener('click', () => {
    if (current < maxPage) {
      current++;
      scheduleUpdate();
    }
  });
  dotsWrap.appendChild(arrowNext);
}

// ===== Touch swipe =====

carousel?.addEventListener('touchstart', e => {
  const t = e.touches[0];
  startX = t.clientX;
  startY = t.clientY;
  tracking = true;
}, { passive: true });

carousel?.addEventListener('touchmove', e => {
  if (!tracking) return;

  const t = e.touches[0];
  const dx = t.clientX - startX;
  const dy = t.clientY - startY;

  if (Math.abs(dy) > Math.abs(dx)) {
    tracking = false;
  }
}, { passive: true });

carousel?.addEventListener('touchend', e => {
  if (!tracking) return;
  tracking = false;

  const t = e.changedTouches[0];
  const dx = t.clientX - startX;

  if (Math.abs(dx) > threshold) {
    if (dx < 0 && current < maxPage) current++;
    if (dx > 0 && current > 0) current--;
  }

  scheduleUpdate();
});

// ネイティブ側にジェスチャを奪われた時（WebView の親レイアウトが intercept した等）の
// 状態リセット。無いと tracking が残ったまま次の指上げで誤判定する
carousel?.addEventListener('touchcancel', () => {
  tracking = false;
});

// ===== Mouse swipe =====

let mouseDragging = false;

carousel?.addEventListener('mousedown', e => {
  startX = e.clientX;
  startY = e.clientY;
  mouseDragging = true;
  tracking = true;

  // テキスト選択防止
  document.body.style.userSelect = "none";
});

carousel?.addEventListener('mousemove', e => {
  if (!mouseDragging || !tracking) return;

  const dx = e.clientX - startX;
  const dy = e.clientY - startY;

  // 縦スクロール優先
  if (Math.abs(dy) > Math.abs(dx)) {
    tracking = false;
  }
});

window.addEventListener('mouseup', e => {
  if (!mouseDragging || !tracking) {
    mouseDragging = false;
    tracking = false;
    document.body.style.userSelect = "";
    return;
  }

  const dx = e.clientX - startX;

  if (Math.abs(dx) > threshold) {
    if (dx < 0 && current < maxPage) current++;
    if (dx > 0 && current > 0) current--;
  }

  mouseDragging = false;
  tracking = false;
  document.body.style.userSelect = "";

  scheduleUpdate();
});

// 親パネルへの伝播遮断
['pointerdown', 'pointermove', 'pointerup', 'pointercancel']
  .forEach(type => {
    carousel?.addEventListener(type, e => e.stopPropagation());
  });

// ===== ResizeObserver（高さ自動追従） =====

if (window.ResizeObserver) {
  const ro = new ResizeObserver((entries) => {
    const activePage = pages[current];
    if (!activePage || entries.some((entry) => entry.target === activePage)) {
      scheduleUpdate();
    }
  });

  pages.forEach(p => ro.observe(p));
}

// ===== 初期化 =====

document.addEventListener('DOMContentLoaded', () => {
  initTabs();
  scheduleUpdate();
});

window.addEventListener('load', scheduleUpdate);
window.addEventListener('resize', scheduleUpdate);
