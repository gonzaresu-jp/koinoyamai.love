// modal-focus.js - モーダル表示中のフォーカス管理（main.js から side-effect import）
//
// 使い方（バンドル外のスクリプトからも window 経由で呼べる）:
//   const release = window.maiModalFocus?.(dialogEl, { initialFocus: closeBtn });
//   …閉じるとき… release?.();
//
// - 開いたら initialFocus（無ければ最初の操作できる要素、それも無ければダイアログ自身）へフォーカスを移す
// - 開いている間は Tab / Shift+Tab をダイアログの中で循環させる（重なったときは一番上だけ）
// - 閉じたら、開く前にフォーカスしていた要素へ戻す
const FOCUSABLE = [
  'a[href]', 'button:not([disabled])', 'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])', 'textarea:not([disabled])', 'video[controls]', 'summary',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

const stack = [];

function focusables(dialog) {
  return Array.from(dialog.querySelectorAll(FOCUSABLE))
    .filter((el) => el.tabIndex >= 0 && el.getClientRects().length > 0);
}

function focusQuietly(el) {
  if (!el || typeof el.focus !== 'function') return;
  try { el.focus({ preventScroll: true }); } catch { el.focus(); }
}

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Tab' || !stack.length) return;
  const { dialog } = stack[stack.length - 1];
  const items = focusables(dialog);
  if (!items.length) { e.preventDefault(); focusQuietly(dialog); return; }
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  if (!dialog.contains(active)) { e.preventDefault(); focusQuietly(e.shiftKey ? last : first); }
  else if (e.shiftKey && (active === first || active === dialog)) { e.preventDefault(); focusQuietly(last); }
  else if (!e.shiftKey && active === last) { e.preventDefault(); focusQuietly(first); }
}, true);

export function openModalFocus(dialog, { initialFocus = null, returnFocus = null } = {}) {
  if (!dialog) return () => {};
  const entry = { dialog, returnTo: returnFocus || document.activeElement };
  stack.push(entry);
  if (!dialog.hasAttribute('tabindex')) dialog.setAttribute('tabindex', '-1');
  focusQuietly(initialFocus || focusables(dialog)[0] || dialog);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const idx = stack.indexOf(entry);
    if (idx >= 0) stack.splice(idx, 1);
    const target = entry.returnTo;
    if (target && target !== document.body && target.isConnected) focusQuietly(target);
  };
}

window.maiModalFocus = openModalFocus;
