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
 * holdMs 以上で armed にし action は copy。fired はコピー成功の ack（type:"copied"）まで立てない。
 * 押下中の tick は userActivation が無いタッチで失敗し得るので、未成功の up は再コピーする。
 * @param {{id:number,x:number,y:number,t:number,fired:boolean,armed?:boolean}|null} pending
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
      pending: { id: ev.pointerId, x: ev.x, y: ev.y, t: ev.now, fired: false, armed: false },
      action: "wait",
    };
  }
  if (!pending || ev.pointerId !== pending.id) return { pending, action: "ignore" };

  if (ev.type === "copied") {
    return { pending: { ...pending, armed: true, fired: true }, action: "ignore" };
  }

  if (ev.type === "move") {
    if (pointerDistance(pending, ev) > movePx) return { pending: null, action: "cancel" };
    return { pending, action: "wait" };
  }
  if (ev.type === "cancel") return { pending: null, action: "cancel" };
  if (ev.type === "up") {
    if (pending.fired) return { pending: null, action: "ignore" };
    if (pending.armed || ev.now - pending.t >= holdMs) return { pending: null, action: "copy" };
    return { pending: null, action: "cancel" };
  }
  if (ev.type === "tick") {
    if (pending.fired) return { pending, action: "ignore" };
    if (ev.now - pending.t >= holdMs) {
      return { pending: { ...pending, armed: true }, action: "copy" };
    }
    return { pending, action: "wait" };
  }
  return { pending, action: "ignore" };
}

/** クリップボードの成否。成功したときだけ成功表示と読み上げを出す。 */
function buttonCopyView(ok) {
  if (ok === true) return { copied: true, announce: "コピーしました" };
  return { copied: false, announce: null };
}

/**
 * aria-live は同じ文字列の再代入を読み上げないことがある。一度空にしてから入れ直す。
 * @param {{textContent:string}} el
 * @param {string} message
 * @param {(fn: () => void) => void} [schedule]
 */
function commitLiveAnnounce(el, message, schedule) {
  el.textContent = "";
  const run = () => {
    el.textContent = message;
  };
  if (typeof schedule === "function") schedule(run);
  else run();
}

/**
 * 長押しのタイマーとコピー試行。tick が早いときは待ち、コピー失敗時は pointerup でやり直す。
 * 成功したときだけ onSuccess を呼ぶ。
 */
function createStatHoldSession(deps) {
  const step = deps.step || stepLongPress;
  const holdMs = deps.holdMs != null ? deps.holdMs : HOLD_MS;
  let active = null;
  let timer = null;

  function clearTimer() {
    if (timer != null) {
      deps.clearTimeout(timer);
      timer = null;
    }
  }

  function drop() {
    clearTimer();
    active = null;
  }

  async function attempt(item) {
    if (!item) return { ok: false, showed: false };
    while (item.inflight) {
      const prev = await item.inflight;
      if (prev || item.copied) return { ok: true, showed: false };
    }
    if (item.copied) return { ok: true, showed: false };

    let finish = () => {};
    const job = new Promise((resolve) => {
      finish = resolve;
    });
    item.inflight = job;
    let ok = false;
    try {
      const text = await deps.readText(item);
      if (text) ok = (await deps.write(text)) === true;
      if (ok) {
        item.copied = true;
        if (active && active.item === item && active.pending) {
          const acked = step(active.pending, {
            type: "copied",
            pointerId: active.pending.id,
            x: active.pending.x,
            y: active.pending.y,
            now: deps.now(),
          });
          active.pending = acked.pending;
        }
        deps.onSuccess(item);
      }
    } finally {
      item.inflight = null;
      finish(ok);
    }
    return { ok, showed: ok };
  }

  function schedule(delay) {
    clearTimer();
    const pointerId = active && active.pointerId;
    timer = deps.setTimeout(() => {
      timer = null;
      if (!active || active.pointerId !== pointerId) return;
      const tick = step(active.pending, {
        type: "tick",
        pointerId,
        x: active.pending.x,
        y: active.pending.y,
        now: deps.now(),
      });
      active.pending = tick.pending;
      if (tick.action === "copy") {
        void attempt(active.item);
        return;
      }
      if (tick.action === "wait" && active && active.pending) {
        const remain = active.pending.t + holdMs - deps.now();
        schedule(Math.max(1, remain));
      }
    }, Math.max(0, delay));
  }

  return {
    pointerDown(ev) {
      drop();
      const down = step(null, {
        type: "down",
        pointerId: ev.pointerId,
        x: ev.x,
        y: ev.y,
        now: deps.now(),
      });
      active = { pointerId: ev.pointerId, pending: down.pending, item: ev.item };
      schedule(holdMs);
    },
    pointerMove(ev) {
      if (!active || ev.pointerId !== active.pointerId) return { action: "ignore" };
      const stepped = step(active.pending, {
        type: "move",
        pointerId: ev.pointerId,
        x: ev.x,
        y: ev.y,
        now: deps.now(),
      });
      active.pending = stepped.pending;
      if (stepped.action === "cancel") drop();
      return stepped;
    },
    async pointerUp(ev) {
      if (!active || ev.pointerId !== active.pointerId) {
        return { action: "ignore", ok: false, showed: false };
      }
      const item = active.item;
      const stepped = step(active.pending, {
        type: ev.type || "up",
        pointerId: ev.pointerId,
        x: ev.x,
        y: ev.y,
        now: deps.now(),
      });
      active.pending = stepped.pending;
      if (stepped.action !== "copy") {
        drop();
        return { action: stepped.action, ok: false, showed: false };
      }
      const result = await attempt(item);
      if (active && active.pointerId === ev.pointerId) drop();
      return { action: "copy", ok: result.ok, showed: result.showed };
    },
    isActive() {
      return active != null;
    },
    activePointerId() {
      return active ? active.pointerId : null;
    },
  };
}

const StatCopyGesture = {
  HOLD_MS,
  MOVE_CANCEL_PX,
  statCopyText,
  stepLongPress,
  buttonCopyView,
  commitLiveAnnounce,
  createStatHoldSession,
};
globalThis.StatCopyGesture = StatCopyGesture;
if (typeof module !== "undefined" && module.exports) module.exports = StatCopyGesture;
