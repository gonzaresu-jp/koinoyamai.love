// カウント表示のコピー文言と、長押し判定（DOM なし）。
// スマホはボタンを出さず、この判定が成立したときだけ従来と同じ文言をコピーする。
const HOLD_MS = 500;
const MOVE_CANCEL_PX = 10;

function statCopyText(label, value) {
  return `${String(label ?? "").trim()} ${String(value ?? "").trim()}`.trim();
}

function pointerDistance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * 長押しの状態遷移。指が MOVE_CANCEL_PX を超えて動いたらキャンセル（スクロールと競合しない）。
 * holdMs 以上その場に留まると copy。tick で一度コピーしたあとの up は ignore。
 * @param {{id:number,x:number,y:number,t:number,fired:boolean}|null} pending
 * @param {{type:string,pointerId:number,x:number,y:number,now:number}} ev
 * @param {{holdMs?:number,movePx?:number}} [opts]
 * @returns {{pending: object|null, action: "wait"|"cancel"|"copy"|"ignore"}}
 */
function stepLongPress(pending, ev, opts) {
  const holdMs = opts && opts.holdMs != null ? opts.holdMs : HOLD_MS;
  const movePx = opts && opts.movePx != null ? opts.movePx : MOVE_CANCEL_PX;
  if (!ev || typeof ev.type !== "string") return { pending, action: "ignore" };

  if (ev.type === "down") {
    return {
      pending: { id: ev.pointerId, x: ev.x, y: ev.y, t: ev.now, fired: false },
      action: "wait",
    };
  }
  if (!pending || ev.pointerId !== pending.id) return { pending, action: "ignore" };

  if (ev.type === "move") {
    if (pointerDistance(pending, ev) > movePx) return { pending: null, action: "cancel" };
    return { pending, action: "wait" };
  }
  if (ev.type === "cancel") return { pending: null, action: "cancel" };
  if (ev.type === "up") {
    if (pending.fired) return { pending: null, action: "ignore" };
    if (ev.now - pending.t >= holdMs) return { pending: null, action: "copy" };
    return { pending: null, action: "cancel" };
  }
  if (ev.type === "tick") {
    if (pending.fired) return { pending, action: "ignore" };
    if (ev.now - pending.t >= holdMs) {
      return { pending: { ...pending, fired: true }, action: "copy" };
    }
    return { pending, action: "wait" };
  }
  return { pending, action: "ignore" };
}

const StatCopyGesture = { HOLD_MS, MOVE_CANCEL_PX, statCopyText, stepLongPress };
globalThis.StatCopyGesture = StatCopyGesture;
if (typeof module !== "undefined" && module.exports) module.exports = StatCopyGesture;
