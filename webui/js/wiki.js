(() => {
  "use strict";

  // 目次のスクロールスパイ（記事本文は静的・API依存なし）
  function setupScrollSpy() {
    const links = [...document.querySelectorAll(".wk-toc-list a")];
    const sections = links
      .map((a) => document.getElementById(a.getAttribute("href").slice(1)))
      .filter(Boolean);
    if (!sections.length || !("IntersectionObserver" in window)) return;

    const visible = new Map();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) visible.set(e.target.id, e.isIntersecting ? e.intersectionRatio : 0);
        let bestId = null;
        let bestRatio = 0;
        for (const [id, ratio] of visible) {
          if (ratio > bestRatio) {
            bestRatio = ratio;
            bestId = id;
          }
        }
        if (!bestId) return;
        links.forEach((a) => a.classList.toggle("is-active", a.getAttribute("href") === "#" + bestId));
      },
      { rootMargin: "-76px 0px -55% 0px", threshold: [0, 0.1, 0.5, 1] }
    );
    sections.forEach((s) => observer.observe(s));
    links[0]?.classList.add("is-active");
  }

  // ---- 衣装画像のライトボックス
  // メディアアーカイブ／通知履歴と共通の #media-lightbox を使う。
  // 背景クリック・右上×・Esc で閉じる／ホールで拡大・ドラッグで移動（慣性つき）・
  // ダブルクリックで1↔3倍・ピンチズーム対応。
  let zoomState = null;
  let lbLastFocus = null;

  function resetZoomState() {
    if (zoomState && zoomState.momentumRaf) cancelAnimationFrame(zoomState.momentumRaf);
    zoomState = null;
  }

  function setupZoomPan(mediaEl) {
    if (!mediaEl || mediaEl.tagName === "VIDEO") return;
    mediaEl.style.transformOrigin = "0 0";
    mediaEl.style.willChange = "transform";
    zoomState = { scale: 1, x: 0, y: 0, dragging: false, startX: 0, startY: 0, vx: 0, vy: 0, history: [], momentumRaf: 0 };

    function apply() {
      if (!zoomState || !mediaEl) return;
      mediaEl.style.transform = zoomState.scale > 1
        ? `translate(${zoomState.x}px, ${zoomState.y}px) scale(${zoomState.scale})`
        : "";
    }

    function runMomentum() {
      if (!zoomState || (Math.abs(zoomState.vx) < 0.5 && Math.abs(zoomState.vy) < 0.5)) return;
      zoomState.vx *= 0.94;
      zoomState.vy *= 0.94;
      zoomState.x += zoomState.vx;
      zoomState.y += zoomState.vy;
      apply();
      zoomState.momentumRaf = requestAnimationFrame(runMomentum);
    }

    function stopMomentum() {
      if (zoomState && zoomState.momentumRaf) {
        cancelAnimationFrame(zoomState.momentumRaf);
        zoomState.momentumRaf = 0;
      }
      if (zoomState) { zoomState.vx = 0; zoomState.vy = 0; }
    }

    function onWheel(e) {
      if (!zoomState) return;
      e.preventDefault();
      stopMomentum();
      const rect = mediaEl.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const prev = zoomState.scale;
      const next = Math.max(1, Math.min(20, prev * Math.pow(1.08, -e.deltaY / 100)));
      if (next === 1) {
        zoomState.scale = 1; zoomState.x = 0; zoomState.y = 0;
      } else {
        const r = next / prev;
        zoomState.scale = next;
        zoomState.x = mx * (1 - r) + zoomState.x;
        zoomState.y = my * (1 - r) + zoomState.y;
      }
      apply();
    }

    function onDown(e) {
      if (!zoomState || e.button !== 0 || zoomState.scale <= 1) return;
      stopMomentum();
      zoomState.dragging = true;
      zoomState.startX = e.clientX - zoomState.x;
      zoomState.startY = e.clientY - zoomState.y;
      zoomState.history = [{ t: performance.now(), x: e.clientX, y: e.clientY }];
      mediaEl.style.cursor = "grabbing";
      e.preventDefault();
    }

    function onMove(e) {
      if (!zoomState || !zoomState.dragging) return;
      zoomState.x = e.clientX - zoomState.startX;
      zoomState.y = e.clientY - zoomState.startY;
      zoomState.history.push({ t: performance.now(), x: e.clientX, y: e.clientY });
      if (zoomState.history.length > 10) zoomState.history.shift();
      apply();
    }

    function onUp() {
      if (!zoomState) return;
      zoomState.dragging = false;
      if (mediaEl) mediaEl.style.cursor = zoomState.scale > 1 ? "grab" : "";
      const h = zoomState.history;
      if (h.length >= 2) {
        const recent = h.slice(-5);
        const first = recent[0], last = recent[recent.length - 1];
        const dt = last.t - first.t;
        if (dt > 0 && dt < 150) {
          zoomState.vx = (last.x - first.x) / dt * 16 * 0.8;
          zoomState.vy = (last.y - first.y) / dt * 16 * 0.8;
          zoomState.momentumRaf = requestAnimationFrame(runMomentum);
        }
      }
      zoomState.history = [];
    }

    function onDbl(e) {
      if (!zoomState) return;
      e.preventDefault();
      stopMomentum();
      if (zoomState.scale > 1) {
        zoomState.scale = 1; zoomState.x = 0; zoomState.y = 0;
      } else {
        zoomState.scale = 3; zoomState.x = 0; zoomState.y = 0;
      }
      if (mediaEl) mediaEl.style.cursor = zoomState.scale > 1 ? "grab" : "";
      apply();
    }

    // --- タッチ（モバイル）: ドラッグ移動＋ピンチズーム ---
    let touchId = null;
    let pinchDist = 0;
    const lb = document.getElementById("media-lightbox");
    if (!lb) return;

    function onTouchStart(e) {
      if (!zoomState || !mediaEl) return;
      if (e.touches.length === 1) {
        if (!mediaEl.contains(e.target)) return;
        if (zoomState.scale <= 1) return;
        e.preventDefault();
        touchId = e.touches[0].identifier;
        const t = e.touches[0];
        stopMomentum();
        zoomState.dragging = true;
        zoomState.startX = t.clientX - zoomState.x;
        zoomState.startY = t.clientY - zoomState.y;
        zoomState.history = [{ t: performance.now(), x: t.clientX, y: t.clientY }];
      } else if (e.touches.length >= 2) {
        e.preventDefault();
        stopMomentum();
        touchId = null;
        zoomState.dragging = false;
        const t0 = e.touches[0], t1 = e.touches[1];
        pinchDist = Math.hypot(t0.clientX - t1.clientX, t0.clientY - t1.clientY);
      }
    }

    function onTouchMove(e) {
      if (!zoomState || !mediaEl) return;
      if (e.touches.length === 1 && zoomState.dragging && touchId !== null) {
        e.preventDefault();
        const t = e.touches[0];
        zoomState.x = t.clientX - zoomState.startX;
        zoomState.y = t.clientY - zoomState.startY;
        zoomState.history.push({ t: performance.now(), x: t.clientX, y: t.clientY });
        if (zoomState.history.length > 10) zoomState.history.shift();
        apply();
      } else if (e.touches.length >= 2) {
        e.preventDefault();
        const t0 = e.touches[0], t1 = e.touches[1];
        const d = Math.hypot(t0.clientX - t1.clientX, t0.clientY - t1.clientY);
        const cx = (t0.clientX + t1.clientX) / 2;
        const cy = (t0.clientY + t1.clientY) / 2;
        if (pinchDist === 0) {
          pinchDist = d;
          return;
        }
        const ratio = pinchDist > 0 ? d / pinchDist : 1;
        pinchDist = d;
        const s = Math.max(1, Math.min(20, zoomState.scale * ratio));
        if (s === 1) {
          zoomState.scale = 1; zoomState.x = 0; zoomState.y = 0;
        } else {
          const rect = mediaEl.getBoundingClientRect();
          const mx = cx - rect.left;
          const my = cy - rect.top;
          zoomState.x = mx * (1 - ratio) + zoomState.x;
          zoomState.y = my * (1 - ratio) + zoomState.y;
          zoomState.scale = s;
        }
        apply();
      }
    }

    function onTouchEnd(e) {
      if (!zoomState) return;
      if (e.touches.length === 0 && zoomState.dragging) {
        zoomState.dragging = false;
        const h = zoomState.history;
        if (h.length >= 2) {
          const recent = h.slice(-5);
          const first = recent[0], last = recent[recent.length - 1];
          const dt = last.t - first.t;
          if (dt > 0 && dt < 150) {
            zoomState.vx = (last.x - first.x) / dt * 16 * 0.5;
            zoomState.vy = (last.y - first.y) / dt * 16 * 0.5;
            zoomState.momentumRaf = requestAnimationFrame(runMomentum);
          }
        }
        zoomState.history = [];
        touchId = null;
      } else if (e.touches.length < 2) {
        pinchDist = 0;
      }
    }

    lb.style.touchAction = "none";
    mediaEl.addEventListener("wheel", onWheel, { passive: false });
    mediaEl.addEventListener("mousedown", onDown);
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    mediaEl.addEventListener("dblclick", onDbl);
    lb.addEventListener("touchstart", onTouchStart, { passive: false });
    lb.addEventListener("touchmove", onTouchMove, { passive: false });
    lb.addEventListener("touchend", onTouchEnd, { passive: false });
    lb.addEventListener("touchcancel", onTouchEnd, { passive: false });
  }

  function openLightbox(src, cap) {
    const lb = document.getElementById("media-lightbox");
    const content = document.getElementById("lightbox-content");
    if (!lb || !content) return;
    resetZoomState();
    // Android WebViewはvh単位が0として計算される既知の不具合があるためpxで指定
    const maxW = Math.round(window.innerWidth * 0.9);
    const maxH = Math.round(window.innerHeight * 0.85);
    content.style.maxWidth = maxW + "px";
    content.style.maxHeight = maxH + "px";
    const safeSrc = String(src).replace(/"/g, "&quot;");
    content.innerHTML = `<img src="${safeSrc}"><div class="media-lightbox-info"></div>`;
    const wkImg = content.querySelector("img");
    if (wkImg) {
      wkImg.style.maxWidth = maxW + "px";
      wkImg.style.maxHeight = maxH + "px";
      wkImg.style.objectFit = "contain";
    }
    const info = content.querySelector(".media-lightbox-info");
    if (info) info.textContent = cap || "";
    const img = content.querySelector("img");
    if (img) {
      img.addEventListener("error", () => {
        if (!img.isConnected) return; // もう閉じている
        content.innerHTML = `<div class="lightbox-error">画像を読み込めませんでした<br><a href="${safeSrc}" target="_blank" rel="noopener">別タブで開く</a></div>`;
      }, { once: true });
    }
    lbLastFocus = document.activeElement;
    lb.classList.add("is-open");
    document.body.classList.add("lightbox-open");
    setupZoomPan(content.querySelector("img"));
    const closeBtn = document.getElementById("lightbox-close");
    if (closeBtn) closeBtn.focus();
  }

  function closeLightbox() {
    const lb = document.getElementById("media-lightbox");
    const content = document.getElementById("lightbox-content");
    if (!lb || !lb.classList.contains("is-open")) return;
    lb.classList.remove("is-open");
    lb.style.touchAction = "";
    document.body.classList.remove("lightbox-open");
    if (content) content.innerHTML = "";
    resetZoomState();
    if (lbLastFocus && typeof lbLastFocus.focus === "function") lbLastFocus.focus();
    lbLastFocus = null;
  }

  function initLightbox() {
    const el = document.getElementById("media-lightbox");
    if (el && el.parentNode !== document.body) document.body.appendChild(el);
    // Android WebViewはbackdrop-filterのGPU合成が不安定
    try {
      const isAndroid = !!(window.MaiApp && typeof window.MaiApp.isAndroidApp === "function" && window.MaiApp.isAndroidApp());
      if (el && isAndroid) el.classList.add("no-blur");
    } catch {}
  }

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeLightbox();
    if (e.key !== "Tab") return;
    // 拡大表示中は、Tab でうしろのページへ移らないようにする
    const lb = document.getElementById("media-lightbox");
    if (!lb || !lb.classList.contains("is-open")) return;
    const items = lb.querySelectorAll("button, a[href]");
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (!lb.contains(active) || active === (e.shiftKey ? first : last)) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    }
  });

  document.addEventListener("click", (e) => {
    const lb = document.getElementById("media-lightbox");
    if (lb && lb.classList.contains("is-open")) {
      if (e.target === lb || (e.target && e.target.closest && e.target.closest("#lightbox-close"))) {
        closeLightbox();
        return;
      }
    }
    if (!e.target || typeof e.target.closest !== "function") return;
    const a = e.target.closest(".wk-costume-gallery a");
    if (a) {
      e.preventDefault();
      const img = a.querySelector("img");
      const fig = a.closest("figure");
      const capEl = fig && fig.querySelector("figcaption");
      const cap = (capEl && capEl.textContent) || (img && img.getAttribute("alt")) || "";
      openLightbox(a.getAttribute("href"), cap);
    }
  });

  // YouTube アーカイブへのテキストリンク → リンク位置の近くにサムネ＋タイトルのポップアップ
  // （配信スケジュールのカードのような体験）。カード表示(.wk-video-card)とチャンネルは対象外。
  // タイトルは YouTube oEmbed (CORS許可) から実行時取得し videoId 単位でキャッシュ。
  function setupStreamPopups() {
    const SCROLL_CLOSE_PX = 80; // タップのときの小さなスクロールでは閉じない
    let pop = null;
    let opener = null;
    let openScrollY = 0;
    let openWidth = 0;
    const titleCache = Object.create(null);

    function extractVideoId(href) {
      try {
        const u = new URL(href, location.href);
        if (u.hostname === "youtu.be") return u.pathname.slice(1) || null;
        if (!/^(www\.)?youtube\.com$/.test(u.hostname)) return null;
        const v = u.searchParams.get("v");
        if (v) return v;
        const m = u.pathname.match(/^\/(?:live|embed)\/([A-Za-z0-9_-]{6,})/);
        return m ? m[1] : null;
      } catch (e) {
        return null;
      }
    }

    function ensurePop() {
      if (pop) return pop;
      pop = document.createElement("div");
      pop.className = "wk-sm-pop";
      pop.innerHTML =
        '<div class="wk-sm-card" role="dialog" aria-label="動画プレビュー">' +
        '<button class="wk-sm-close" type="button" aria-label="閉じる">&times;</button>' +
        '<div class="wk-sm-thumb"><img alt="" referrerpolicy="no-referrer"></div>' +
        '<div class="wk-sm-body">' +
        '<p class="wk-sm-title"></p>' +
        '<p class="wk-sm-channel"></p>' +
        '<a class="wk-sm-link" target="_blank" rel="noopener noreferrer">YouTube で開く</a>' +
        "</div></div>";
      document.body.appendChild(pop);
      return pop;
    }

    /** @param {boolean} [returnFocus] 開いたリンクへフォーカスを戻すか */
    function hidePop(returnFocus) {
      if (!pop || !pop.classList.contains("is-open")) return;
      const hadFocus = pop.contains(document.activeElement);
      pop.classList.remove("is-open");
      pop._videoId = "";
      if (returnFocus === true && hadFocus && opener) opener.focus({ preventScroll: true });
      opener = null;
    }

    function positionPop(link) {
      const r = link.getBoundingClientRect();
      const vw = document.documentElement.clientWidth;
      const pw = Math.min(360, Math.max(240, vw - 24));
      pop.style.width = pw + "px";
      pop.style.left = "0px";
      pop.style.top = "0px";
      pop.style.bottom = "auto";
      let left = r.left;
      if (left + pw > vw - 12) left = vw - pw - 12;
      if (left < 12) left = 12;
      pop.style.left = Math.round(left) + "px";
      const ph = pop.offsetHeight || 260;
      const below = r.bottom + 8;
      if (below + ph <= window.innerHeight - 12) {
        pop.style.top = Math.round(below) + "px";
      } else if (r.top - 8 - ph >= 12) {
        pop.style.top = "auto";
        pop.style.bottom = Math.round(window.innerHeight - r.top + 8) + "px";
      } else {
        pop.style.top = Math.round(Math.max(12, Math.min(below, window.innerHeight - ph - 12))) + "px";
      }
    }

    function openPop(link, videoId) {
      const p = ensurePop();
      const go = p.querySelector(".wk-sm-link");
      go.href = link.href;
      p._videoId = videoId;
      const img = p.querySelector(".wk-sm-thumb img");
      img.src = "https://img.youtube.com/vi/" + encodeURIComponent(videoId) + "/hqdefault.jpg";
      img.alt = "";
      const titleEl = p.querySelector(".wk-sm-title");
      const chEl = p.querySelector(".wk-sm-channel");
      const cached = titleCache[videoId];
      if (cached) {
        titleEl.textContent = cached.title;
        chEl.textContent = cached.author;
      } else {
        titleEl.textContent = "読み込み中…";
        chEl.textContent = "";
        const ep = "https://www.youtube.com/oembed?format=json&url=" +
          encodeURIComponent("https://www.youtube.com/watch?v=" + videoId);
        let opts = {};
        try { opts = { signal: AbortSignal.timeout(6000) }; } catch (e) {}
        fetch(ep, opts)
          .then((res) => (res && res.ok ? res.json() : null))
          .then((d) => {
            if (!d || !pop || pop._videoId !== videoId) return;
            titleCache[videoId] = { title: d.title || "", author: d.author_name || "" };
            titleEl.textContent = d.title || "YouTube 動画";
            chEl.textContent = d.author_name || "";
            if (opener) positionPop(opener); // タイトルの行数で高さが変わるので、はみ出さない位置に直す
          })
          .catch(() => {
            if (pop && pop._videoId === videoId && titleEl.textContent === "読み込み中…") {
              titleEl.textContent = "YouTube 動画";
            }
          });
      }
      p.classList.add("is-open");
      positionPop(link);
      opener = link;
      openScrollY = window.scrollY;
      openWidth = window.innerWidth;
      go.focus({ preventScroll: true });
    }

    document.addEventListener("click", (e) => {
      if (!e.target || typeof e.target.closest !== "function") return;
      const inPop = pop && pop.classList.contains("is-open") && e.target.closest(".wk-sm-pop");
      if (pop && pop.classList.contains("is-open") && !inPop) hidePop();
      if (inPop) {
        if (e.target.closest(".wk-sm-close")) {
          hidePop(true);
          return;
        }
        // リンク自体はブラウザの既定動作（新しいタブ）で開く
        if (e.target.closest(".wk-sm-link")) hidePop(true);
        return;
      }
      const link = e.target.closest("a[href]");
      if (!link || link.closest(".wk-video-card")) return;
      const videoId = extractVideoId(link.href);
      if (!videoId) return;
      // 修飾キー付きクリック（新規タブ・コピー等）は既定動作のまま
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      openPop(link, videoId);
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") hidePop(true);
      if (e.key !== "Tab" || !pop || !pop.contains(document.activeElement)) return;
      // ポップアップの端から出たら閉じて、元のリンクの位置から続けられるようにする
      if (e.shiftKey && e.target.closest(".wk-sm-close")) {
        e.preventDefault();
        hidePop(true);
      } else if (!e.shiftKey && e.target.closest(".wk-sm-link")) {
        hidePop(true);
      }
    });
    window.addEventListener("scroll", () => {
      if (Math.abs(window.scrollY - openScrollY) > SCROLL_CLOSE_PX) hidePop(true);
    }, { passive: true });
    // スマホではアドレスバーの出し入れでも resize が起きるので、幅が変わったときだけ閉じる
    window.addEventListener("resize", () => {
      if (window.innerWidth !== openWidth) hidePop(true);
    }, { passive: true });
  }

  // ---- 読み上げボタン（.wk-say）：同梱音声（data-audio）を優先再生し、無ければ Web Speech API で再生
  // OS に中国語音声パックが無い環境でも常に正確な普通話「鱼（yú）」が鳴るように、
  // 同一オリジンの軽量 MP3（data-audio）を最優先で再生する。
  function setupSayButtons() {
    const hasSpeech = "speechSynthesis" in window && typeof SpeechSynthesisUtterance !== "undefined";
    const audioCache = Object.create(null);
    let cachedVoices = [];
    let activeAudio = null;
    let activeUtterance = null;
    let statusTimer = 0;

    function refreshVoices() {
      if (!hasSpeech || !window.speechSynthesis.getVoices) return;
      const list = window.speechSynthesis.getVoices();
      if (list && list.length) cachedVoices = list;
    }

    if (hasSpeech) {
      refreshVoices();
      try {
        window.speechSynthesis.addEventListener("voiceschanged", refreshVoices);
      } catch (err) {}
    }

    function showStatus(btn, text) {
      let badge = btn.nextElementSibling;
      if (!badge || !badge.classList.contains("wk-say-status")) {
        badge = document.createElement("span");
        badge.className = "wk-say-status";
        badge.setAttribute("role", "status");
        badge.setAttribute("aria-live", "polite");
        btn.insertAdjacentElement("afterend", badge);
      }
      badge.textContent = text;
      badge.classList.add("is-visible");
      if (statusTimer) clearTimeout(statusTimer);
      statusTimer = setTimeout(() => {
        badge.classList.remove("is-visible");
      }, 3500);
    }

    function pickVoice(lang) {
      refreshVoices();
      const target = String(lang || "").toLowerCase();
      const prefix = target.slice(0, 2);
      return (
        cachedVoices.find((v) => String(v.lang || "").toLowerCase() === target) ||
        cachedVoices.find((v) => String(v.lang || "").toLowerCase().startsWith(prefix)) ||
        null
      );
    }

    function speakFallback(btn, text, lang, phonetic, fallbackText) {
      if (!hasSpeech) {
        showStatus(btn, phonetic ? `発音: ${phonetic}${fallbackText ? `（${fallbackText}）` : ""}` : "このブラウザは音声再生に非対応です");
        return;
      }

      const nativeVoice = pickVoice(lang);
      const jaVoice = !nativeVoice && fallbackText ? pickVoice("ja-JP") : null;
      const useFallback = !nativeVoice && !!fallbackText;

      const u = new SpeechSynthesisUtterance(useFallback ? fallbackText : text);
      u.lang = useFallback ? "ja-JP" : lang;
      u.rate = useFallback ? 0.9 : 0.85;
      if (nativeVoice) u.voice = nativeVoice;
      else if (jaVoice) u.voice = jaVoice;

      activeUtterance = u;
      btn.classList.add("is-playing");
      if (phonetic) {
        showStatus(btn, useFallback ? `${phonetic}（${fallbackText}）` : phonetic);
      }

      const finish = () => {
        btn.classList.remove("is-playing");
        if (activeUtterance === u) activeUtterance = null;
      };
      u.onend = finish;
      u.onerror = () => {
        finish();
        if (phonetic) showStatus(btn, `発音: ${phonetic}${fallbackText ? `（${fallbackText}）` : ""}`);
      };

      try {
        const ss = window.speechSynthesis;
        const doSpeak = () => {
          try { ss.speak(u); } catch (err) { finish(); }
        };
        if (ss.speaking || ss.pending) {
          ss.cancel();
          setTimeout(doSpeak, 40);
        } else {
          doSpeak();
        }
      } catch (err) {
        finish();
      }
    }

    document.addEventListener("click", (e) => {
      if (!e.target || typeof e.target.closest !== "function") return;
      const btn = e.target.closest(".wk-say");
      if (!btn) return;
      e.preventDefault();

      const audioSrc = btn.getAttribute("data-audio") || "";
      const text = btn.getAttribute("data-text") || "";
      const lang = btn.getAttribute("data-lang") || "zh-CN";
      const phonetic = btn.getAttribute("data-phonetic") || "";
      const fallbackText = btn.getAttribute("data-fallback-text") || "";

      if (audioSrc && /^\/(?!\/)/.test(audioSrc) && typeof Audio === "function") {
        if (activeAudio) {
          try { activeAudio.pause(); activeAudio.currentTime = 0; } catch (err) {}
        }
        let audio = audioCache[audioSrc];
        if (!audio) {
          audio = new Audio(audioSrc);
          audio.preload = "auto";
          audioCache[audioSrc] = audio;
        }
        activeAudio = audio;
        btn.classList.add("is-playing");
        if (phonetic) showStatus(btn, phonetic);

        const finishAudio = () => {
          btn.classList.remove("is-playing");
          if (activeAudio === audio) activeAudio = null;
        };
        audio.onended = finishAudio;
        audio.onerror = () => {
          finishAudio();
          speakFallback(btn, text, lang, phonetic, fallbackText);
        };
        try {
          audio.currentTime = 0;
          const p = audio.play();
          if (p && typeof p.catch === "function") {
            p.catch(() => {
              finishAudio();
              speakFallback(btn, text, lang, phonetic, fallbackText);
            });
          }
          return;
        } catch (err) {
          finishAudio();
        }
      }

      speakFallback(btn, text, lang, phonetic, fallbackText);
    });
  }

  // ---- リアルタイム統計更新（[data-wiki-live]）
  // 静的ビルド時の値を初期表示としつつ、/data/koinoyamaich.txt（日次登録者数）と
  // /api/archive/stats（軽量スナップショット集計）から最新値を取得して上書きする。
  // 取得失敗・異常値の場合は静的表示をそのまま維持する。
  function setupLiveStats() {
    const els = document.querySelectorAll("[data-wiki-live]");
    if (!els.length || typeof fetch !== "function") return;

    function setLive(key, text) {
      if (!text) return;
      for (const el of els) {
        if (el.getAttribute("data-wiki-live") === key) el.textContent = text;
      }
    }

    function fetchWithTimeout(url, ms) {
      let opts = { cache: "no-cache" };
      try { opts.signal = AbortSignal.timeout(ms); } catch (e) {}
      return fetch(url, opts);
    }

    function formatYmJa(year, month) {
      return `${year}年${month}月`;
    }

    const subPromise = fetchWithTimeout("/data/koinoyamaich.txt", 6000)
      .then((res) => (res && res.ok ? res.text() : null))
      .then((txt) => {
        if (!txt) return null;
        let latest = null;
        for (const rawLine of txt.split(/\r?\n/)) {
          const line = rawLine.trim();
          const m = line.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2}):(\d+(?:\.\d+)?)$/);
          if (!m) continue;
          const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]), val = m[4];
          const num = parseFloat(val);
          if (!Number.isFinite(num) || num <= 0) continue;
          const key = y * 10000 + mo * 100 + d;
          if (!latest || key >= latest.key) {
            latest = { key, year: y, month: mo, value: val };
          }
        }
        return latest;
      })
      .catch(() => null);

    const archPromise = fetchWithTimeout("/api/archive/stats", 6000)
      .then((res) => (res && res.ok ? res.json() : null))
      .then((d) => {
        if (!d || typeof d !== "object") return null;
        const total = Number(d.total_videos);
        if (!Number.isFinite(total) || total < 100) return null;
        const totalSec = Number(d.total_duration_sec);
        const totalHours = Number.isFinite(totalSec) && totalSec > 0 ? Math.floor(totalSec / 3600) : 0;
        const asmr = Number(d.categories && d.categories.ASMR);
        const asmrTenths = Number.isFinite(asmr) && asmr > 0 ? Math.round((asmr / total) * 10) : 0;
        let ym = null;
        const genAt = Number(d.generated_at);
        if (Number.isFinite(genAt) && genAt > 0) {
          const jst = new Date((genAt + 9 * 3600) * 1000);
          ym = { key: jst.getUTCFullYear() * 100 + (jst.getUTCMonth() + 1), year: jst.getUTCFullYear(), month: jst.getUTCMonth() + 1 };
        }
        return { total, totalHours, asmrTenths, ym };
      })
      .catch(() => null);

    Promise.all([subPromise, archPromise]).then(([sub, arch]) => {
      let latestYm = null;
      if (sub) {
        const subYmJa = formatYmJa(sub.year, sub.month);
        setLive("subscribersApprox", `約${sub.value}万人`);
        setLive("subscribersValueUnit", `${sub.value}万人`);
        setLive("subscribersAsOf", subYmJa);
        latestYm = { key: sub.year * 100 + sub.month, year: sub.year, month: sub.month };
      }
      if (arch) {
        setLive("archiveCount", `${arch.total.toLocaleString("ja-JP")}本`);
        if (arch.totalHours >= 1000) {
          setLive("archiveHours", `約${arch.totalHours.toLocaleString("ja-JP")}時間`);
        }
        if (arch.asmrTenths >= 1 && arch.asmrTenths <= 9) {
          setLive("asmrRatio", `約${arch.asmrTenths}割`);
        }
        if (arch.ym && (!latestYm || arch.ym.key > latestYm.key)) {
          latestYm = arch.ym;
        }
      }
      if (latestYm) {
        setLive("statsAsOf", formatYmJa(latestYm.year, latestYm.month));
      }
    });
  }

  initLightbox();
  setupScrollSpy();
  setupStreamPopups();
  setupSayButtons();
  setupLiveStats();
})();
