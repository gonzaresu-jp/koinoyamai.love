(function () {
  "use strict";

  const MAX_FILES = 2;
  const MAX_FILE_BYTES = 4 * 1024 * 1024;
  const ALLOWED_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

  const form = document.getElementById("report-form");
  const statusBanner = document.getElementById("status-banner");
  const categoryEl = document.getElementById("field-category");
  const titleEl = document.getElementById("field-title");
  const descEl = document.getElementById("field-description");
  const stepsEl = document.getElementById("field-steps");
  const contactEl = document.getElementById("field-contact");
  const filesEl = document.getElementById("field-screenshots");
  const previewList = document.getElementById("screenshot-preview");
  const includeDiagEl = document.getElementById("field-include-diag");
  const diagPreviewEl = document.getElementById("diag-preview");
  const titleCountEl = document.getElementById("title-count");
  const descCountEl = document.getElementById("desc-count");
  const submitBtn = document.getElementById("submit-btn");
  const turnstileContainer = document.getElementById("turnstile-container");

  let selectedFiles = [];
  let cachedDiagnostics = "";
  let turnstileWidgetId = null;

  function showBanner(kind, message, issueUrl) {
    statusBanner.className = `report-banner ${kind === "ok" ? "is-ok" : "is-error"}`;
    statusBanner.replaceChildren();
    const p = document.createElement("p");
    p.textContent = message;
    statusBanner.appendChild(p);

    if (issueUrl) {
      const linkP = document.createElement("p");
      linkP.append("公開トラッカー: ");
      const a = document.createElement("a");
      a.href = issueUrl;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = issueUrl;
      linkP.appendChild(a);
      statusBanner.appendChild(linkP);
    }
    statusBanner.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function clearBanner() {
    statusBanner.className = "report-banner is-hidden";
    statusBanner.replaceChildren();
  }

  // 専用アプリの判定は、サイト本体（webui/js/header-app-info.js）と同じ手がかりを使う
  function detectApp(ua) {
    const uaVersion = (ua.match(/MaiApp\/v?([0-9]+(?:\.[0-9]+){1,2})/i) || [])[1] || "";
    const isAndroidApp = (() => {
      try {
        return !!window.MaiApp?.isAndroidApp?.();
      } catch {
        return false;
      }
    })();
    if (isAndroidApp || uaVersion) {
      let version = uaVersion;
      try {
        const raw = window.MaiApp?.getAppVersion?.();
        const info = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (info?.versionName) version = `${info.versionName}${info.versionCode ? ` / code ${info.versionCode}` : ""}`;
      } catch {
        // UA から読めたバージョンを使う
      }
      return `Androidアプリ (${version || "バージョン不明"})`;
    }
    if (window.__WEBVIEW2_HOST__) {
      return `Windowsアプリ (${window.__WEBVIEW2_APP_VERSION__ || "バージョン不明"})`;
    }
    return "";
  }

  async function collectDiagnostics() {
    const lines = [];
    const ua = navigator.userAgent || "unknown";
    const isStandalone =
      (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) ||
      window.navigator.standalone === true;

    lines.push(`日時(JST): ${new Date().toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })}`);
    lines.push(`アプリ判定: ${detectApp(ua) || (isStandalone ? "PWA(スタンドアロン)" : "通常ブラウザ")}`);
    lines.push(`画面サイズ: ${window.innerWidth}x${window.innerHeight} (dpr=${window.devicePixelRatio || 1})`);

    if (typeof Notification !== "undefined") {
      lines.push(`通知権限(Notification.permission): ${Notification.permission}`);
    } else {
      lines.push("通知権限(Notification.permission): 非対応");
    }

    lines.push(`オンライン状態: ${navigator.onLine ? "online" : "offline"}`);

    if (navigator.serviceWorker && typeof navigator.serviceWorker.getRegistrations === "function") {
      try {
        const regs = await navigator.serviceWorker.getRegistrations();
        if (regs.length === 0) {
          lines.push("ServiceWorker: 未登録");
        } else {
          const summary = regs.map((r) => {
            const state = r.active ? "active" : r.waiting ? "waiting" : r.installing ? "installing" : "unknown";
            let scriptPath = "";
            try {
              const target = r.active || r.waiting || r.installing;
              scriptPath = target ? new URL(target.scriptURL).pathname : "";
            } catch {
              scriptPath = "";
            }
            return `${scriptPath || "sw"}(${state})`;
          });
          lines.push(`ServiceWorker: ${summary.join(", ")}`);
        }
      } catch {
        lines.push("ServiceWorker: 取得不可");
      }
    } else {
      lines.push("ServiceWorker: 非対応");
    }

    if (document.referrer) {
      try {
        const ref = new URL(document.referrer);
        if (ref.origin === window.location.origin) {
          lines.push(`遷移元パス: ${ref.pathname}`);
        }
      } catch {
        // 無視
      }
    }

    lines.push(`UserAgent: ${ua.slice(0, 260)}`);
    return lines.join("\n");
  }

  function renderScreenshots() {
    previewList.replaceChildren();
    selectedFiles.forEach((item, index) => {
      const li = document.createElement("li");
      li.className = "screenshot-item";

      const canvas = document.createElement("canvas");
      canvas.className = "screenshot-thumb";
      canvas.width = 56;
      canvas.height = 56;
      canvas.setAttribute("aria-label", `添付画像 ${index + 1}`);
      if (typeof createImageBitmap === "function") {
        createImageBitmap(item.file)
          .then((bmp) => {
            const ctx2d = canvas.getContext("2d");
            if (ctx2d) {
              ctx2d.drawImage(bmp, 0, 0, canvas.width, canvas.height);
            }
            if (typeof bmp.close === "function") bmp.close();
          })
          .catch(() => {});
      }
      li.appendChild(canvas);

      const meta = document.createElement("div");
      meta.className = "screenshot-meta";
      const nameSpan = document.createElement("span");
      nameSpan.textContent = `${item.file.name} (${Math.ceil(item.file.size / 1024)} KB)`;
      meta.appendChild(nameSpan);

      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "screenshot-remove";
      rmBtn.textContent = "削除";
      rmBtn.addEventListener("click", () => {
        selectedFiles = selectedFiles.filter((_, i) => i !== index);
        renderScreenshots();
      });
      meta.appendChild(rmBtn);
      li.appendChild(meta);
      previewList.appendChild(li);
    });
  }

  function initTurnstile() {
    const meta = document.querySelector('meta[name="turnstile-site-key"]');
    const siteKey = meta ? meta.getAttribute("content").trim() : "";
    if (!siteKey) return;

    const renderWidget = () => {
      if (window.turnstile && turnstileContainer && turnstileWidgetId === null) {
        turnstileWidgetId = window.turnstile.render(turnstileContainer, {
          sitekey: siteKey,
          theme: "auto",
        });
      }
    };

    window.onReportTurnstileLoad = renderWidget;
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?onload=onReportTurnstileLoad&render=explicit";
    script.async = true;
    script.defer = true;
    document.head.appendChild(script);
  }

  titleEl.addEventListener("input", () => {
    titleCountEl.textContent = String(titleEl.value.length);
  });

  descEl.addEventListener("input", () => {
    descCountEl.textContent = String(descEl.value.length);
  });

  filesEl.addEventListener("change", () => {
    const picked = Array.from(filesEl.files || []);
    filesEl.value = "";
    if (!picked.length) return;

    for (const file of picked) {
      if (selectedFiles.length >= MAX_FILES) {
        showBanner("error", `スクリーンショットは最大 ${MAX_FILES} 枚まで添付できます。`);
        break;
      }
      if (!ALLOWED_MIMES.has(file.type)) {
        showBanner("error", "PNG / JPEG / WebP / GIF の画像ファイルのみ選択できます。");
        continue;
      }
      if (file.size <= 0 || file.size > MAX_FILE_BYTES) {
        showBanner("error", "画像は 1 枚あたり 4MB 以下にしてください。");
        continue;
      }
      selectedFiles.push({ file });
    }
    renderScreenshots();
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    clearBanner();

    const category = categoryEl.value.trim();
    const title = titleEl.value.trim();
    const description = descEl.value.trim();

    if (!category) {
      showBanner("error", "カテゴリを選択してください。");
      categoryEl.focus();
      return;
    }
    if (title.length < 3 || title.length > 100) {
      showBanner("error", "タイトルは 3〜100 文字で入力してください。");
      titleEl.focus();
      return;
    }
    if (description.length < 10 || description.length > 3000) {
      showBanner("error", "詳しい内容は 10〜3000 文字で入力してください。");
      descEl.focus();
      return;
    }

    const fd = new FormData();
    fd.append("category", category);
    fd.append("title", title);
    fd.append("description", description);
    fd.append("steps", stepsEl.value.trim());
    fd.append("contact", contactEl.value.trim());
    const honeypotEl = document.getElementById("field-website");
    if (honeypotEl) fd.append("website", honeypotEl.value);

    if (includeDiagEl.checked) {
      if (!cachedDiagnostics) {
        cachedDiagnostics = await collectDiagnostics();
      }
      fd.append("diagnostics", cachedDiagnostics);
    }

    for (const item of selectedFiles) {
      fd.append("screenshots", item.file, item.file.name);
    }

    if (window.turnstile && turnstileWidgetId !== null) {
      const token = window.turnstile.getResponse(turnstileWidgetId) || "";
      if (!token) {
        showBanner("error", "「私はロボットではありません」の確認を完了してください。");
        return;
      }
      fd.append("cf-turnstile-response", token);
    }

    submitBtn.disabled = true;
    submitBtn.textContent = "送信中...";

    try {
      const res = await fetch("/report/api/submit", {
        method: "POST",
        body: fd,
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.ok) {
        showBanner("error", body.error || `送信に失敗しました（HTTP ${res.status}）。`);
        if (window.turnstile && turnstileWidgetId !== null) {
          window.turnstile.reset(turnstileWidgetId);
        }
        return;
      }

      showBanner("ok", "ご報告ありがとうございました！運営チームへ送信しました。", body.issueUrl || "");
      form.reset();
      titleCountEl.textContent = "0";
      descCountEl.textContent = "0";
      selectedFiles = [];
      renderScreenshots();
      if (window.turnstile && turnstileWidgetId !== null) {
        window.turnstile.reset(turnstileWidgetId);
      }
    } catch {
      showBanner("error", "通信エラーが発生しました。時間をおいて再度お試しください。");
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = "不具合を報告する";
    }
  });

  collectDiagnostics().then((text) => {
    cachedDiagnostics = text;
    diagPreviewEl.textContent = text;
  });
  initTurnstile();
})();
