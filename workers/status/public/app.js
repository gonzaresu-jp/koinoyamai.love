(function () {
  "use strict";

  const refreshBtn = document.getElementById("status-refresh-btn");
  const lastUpdatedEl = document.getElementById("last-updated-text");
  const overallBanner = document.getElementById("overall-banner");
  const overallTitle = document.getElementById("overall-title");
  const overallDetail = document.getElementById("overall-detail");
  const uptimeMetricsEl = document.getElementById("uptime-metrics");
  const uptimeBarsEl = document.getElementById("uptime-bars");
  const uptimeDailyEl = document.getElementById("uptime-daily");
  const resourceGrid = document.getElementById("resource-grid");
  const aiGrid = document.getElementById("ai-grid");
  const statusGrid = document.getElementById("status-grid");

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function timeAgo(date) {
    if (!date) return "不明";
    const timestamp = new Date(date).getTime();
    if (!Number.isFinite(timestamp)) return "不明";
    const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
    if (seconds >= 86400) return `${Math.floor(seconds / 86400)} 日前`;
    if (seconds >= 3600) return `${Math.floor(seconds / 3600)} 時間前`;
    if (seconds >= 60) return `${Math.floor(seconds / 60)} 分前`;
    return `${seconds} 秒前`;
  }

  function fmtBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1073741824) return `${(n / 1073741824).toFixed(1)} GB`;
    if (n >= 1048576) return `${(n / 1048576).toFixed(0)} MB`;
    return `${(n / 1024).toFixed(0)} KB`;
  }

  function fmtUptime(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  }

  function fmtNum(n) {
    if (n == null || n === "" || Number.isNaN(Number(n))) return String(n ?? "—");
    return Number(n).toLocaleString("ja-JP", { maximumFractionDigits: 1 });
  }

  function fmtDateTime(iso) {
    if (!iso) return "—";
    try {
      return new Date(iso).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
    } catch {
      return String(iso);
    }
  }

  function barClass(pct, baseClass) {
    if (pct >= 90) return "crit";
    if (pct >= 70) return "warn";
    return baseClass;
  }

  function clampPct(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return 0;
    return Math.max(0, Math.min(100, v));
  }

  function hdrBlock(headers) {
    if (!headers || !Object.keys(headers).length) {
      return '<div class="ai-muted">ヘッダ未取得（次回のAI呼び出し以降に記録）</div>';
    }
    return (
      '<div class="ai-kv">' +
      Object.entries(headers)
        .map(
          ([k, v]) =>
            `<div class="ai-kv-row"><span class="ai-kv-key">${esc(k)}</span><span class="ai-kv-val">${esc(v)}</span></div>`
        )
        .join("") +
      "</div>"
    );
  }

  function dailyBars(daily) {
    if (!daily || !daily.length) return "";
    const max = Math.max(1, ...daily.map((d) => Number(d.count) || 0));
    return (
      '<div class="ai-daily">' +
      daily
        .map((d) => {
          const n = Number(d.count) || 0;
          const step = n > 0 ? Math.max(1, Math.min(10, Math.round((n / max) * 10))) : 0;
          return `<div class="ai-daily-cell" title="${esc(d.date)}: ${n} 件">
            <div class="ai-daily-count${n ? "" : " is-zero"}">${n}</div>
            <div class="ai-daily-barwrap"><div class="ai-daily-bar bar-h-${step}"></div></div>
            <div class="ai-daily-date">${esc(String(d.date).slice(5))}</div>
          </div>`;
        })
        .join("") +
      "</div>"
    );
  }

  function renderOverallBanner(summary) {
    overallBanner.classList.remove(
      "is-loading", "is-operational", "is-degraded", "is-outage", "is-maintenance"
    );
    overallDetail.replaceChildren();

    const maintenance = summary.maintenance;
    if (maintenance?.state === "active") {
      overallBanner.classList.add("is-maintenance");
      overallTitle.textContent = "メンテナンス中です";
      overallDetail.textContent =
        `${maintenance.message} 終了予定は ${fmtDateTime(maintenance.end)} です。` +
        "終了まではサービスをご利用いただけません。";
      return;
    }
    const scheduledNote =
      maintenance?.state === "scheduled"
        ? ` なお、${fmtDateTime(maintenance.start)}〜${fmtDateTime(maintenance.end)} に` +
          "サーバーメンテナンスを予定しており、全サービスを停止します。"
        : "";

    const latText = Number.isFinite(summary.latencyMs) ? `（応答 ${summary.latencyMs} ms）` : "";
    if (summary.overallStatus === "operational") {
      overallBanner.classList.add("is-operational");
      overallTitle.textContent = `全システム正常稼働中 ${latText}`;
      overallDetail.textContent =
        "本体サーバーおよびバックグラウンド監視プロセスは正常に動作しています。" + scheduledNote;
      return;
    }

    if (summary.overallStatus === "degraded") {
      overallBanner.classList.add("is-degraded");
      overallTitle.textContent = `一部サービスに遅延・注意があります ${latText}`;
      const detail = summary.snapshotAt
        ? `${summary.originError || "一部の監視プロセスまたは API で異常を検知しました。"}（最終正常スナップショット: ${fmtDateTime(summary.snapshotAt)}）`
        : summary.originError || "一部の監視プロセスまたは API で異常を検知しています。";
      overallDetail.textContent = detail;
      return;
    }

    overallBanner.classList.add("is-outage");
    overallTitle.textContent = "本体サーバーが応答していません";
    const span = document.createElement("span");
    const snapText = summary.snapshotAt
      ? `現在本体サーバーに接続できないため、最終正常時（${fmtDateTime(summary.snapshotAt)}）のスナップショットを表示しています。`
      : `現在本体サーバーに接続できません（${summary.originError || "接続エラー"}）。`;
    span.textContent = `${snapText} お急ぎの場合は `;
    const link = document.createElement("a");
    link.href = "https://koinoyamai.love/report/";
    link.textContent = "不具合報告フォーム（/report/）";
    const endSpan = document.createElement("span");
    endSpan.textContent = " からお知らせください。";
    overallDetail.append(span, link, endSpan);
  }

  function renderUptime(history) {
    const recent = Array.isArray(history?.recent) ? history.recent : [];
    const checks = Number(history?.checks) || 0;
    const uptimePct = history?.uptimePct;
    const avgMs = history?.avgLatencyMs;

    if (checks === 0) {
      uptimeMetricsEl.textContent = "定期計測データ蓄積中（5分ごと）";
    } else {
      const upStr = uptimePct == null ? "—" : `${uptimePct}%`;
      const latStr = avgMs == null ? "—" : `${avgMs} ms`;
      uptimeMetricsEl.textContent = `直近稼働率 ${upStr}（${checks} 回計測 / 平均応答 ${latStr}）`;
    }

    const padded = [];
    const missing = Math.max(0, 48 - recent.length);
    for (let i = 0; i < missing; i++) padded.push(null);
    for (const item of recent.slice(-48)) padded.push(item);

    uptimeBarsEl.innerHTML = padded
      .map((entry) => {
        if (!entry) {
          return '<span class="uptime-bar is-empty" title="未計測"></span>';
        }
        const st =
          entry.status === "operational" || entry.status === "degraded" || entry.status === "outage" || entry.status === "maintenance"
            ? entry.status
            : "empty";
        const label =
          st === "operational" ? "正常" : st === "degraded" ? "一部注意" : st === "outage" ? "停止" : st === "maintenance" ? "メンテナンス" : "不明";
        const ms = Number.isFinite(entry.ms) ? ` (${entry.ms} ms)` : "";
        return `<span class="uptime-bar is-${st}" title="${esc(fmtDateTime(entry.t))} : ${label}${esc(ms)}"></span>`;
      })
      .join("");

    const daily = Array.isArray(history?.daily) ? history.daily.slice(-7) : [];
    if (!daily.length) {
      uptimeDailyEl.innerHTML = '<span class="ai-muted">日別集計は初回 Cron チェック後に表示されます。</span>';
      return;
    }
    uptimeDailyEl.innerHTML = daily
      .map((d) => {
        const cls = d.outage > 0 ? "uptime-day-chip has-outage" : "uptime-day-chip";
        const pct = d.uptimePct == null ? "—" : `${d.uptimePct}%`;
        const maintenance = Number(d.maintenance) || 0;
        const maintenanceText = maintenance > 0 ? ` / メンテ ${maintenance}` : "";
        return `<span class="${cls}" title="${esc(d.date)}: 正常 ${d.ok} / 注意 ${d.degraded} / 停止 ${d.outage}${maintenanceText}">${esc(d.date.slice(5))} ${pct}</span>`;
      })
      .join("");
  }

  function renderResources(d, isSnapshot) {
    if (!d) {
      resourceGrid.innerHTML = '<div class="ai-muted">リソース情報を取得できませんでした</div>';
      return;
    }
    const cpu = d.cpu || {};
    const mem = d.memory || {};
    const proc = d.process || {};
    const dOs = d.os || {};

    const cpuPct = clampPct(cpu.usagePercent ?? 0);
    const memPct = clampPct(mem.usagePercent ?? 0);
    const procPctRaw = mem.total ? Math.round((proc.rss / mem.total) * 100) : 0;
    const procBarVal = clampPct(procPctRaw * 5);

    resourceGrid.innerHTML = `
      <div class="resource-card">
        <div class="resource-card-top">
          <div class="resource-label">CPU 使用率</div>
          <div class="resource-value">${cpuPct}<span class="resource-unit">%</span></div>
        </div>
        <progress class="resource-progress ${barClass(cpuPct, "cpu")}" max="100" value="${cpuPct}"></progress>
        <div class="resource-sub">
          <span>${esc(cpu.count ?? "?")} vCPU</span>
          ${isSnapshot ? "<span>※ スナップショット</span>" : ""}
        </div>
        <div class="loadavg-row">
          <div class="loadavg-item">
            <div class="lv">${esc(cpu.loadavg?.["1m"] ?? "-")}</div>
            <div class="lt">1m avg</div>
          </div>
          <div class="loadavg-item">
            <div class="lv">${esc(cpu.loadavg?.["5m"] ?? "-")}</div>
            <div class="lt">5m avg</div>
          </div>
          <div class="loadavg-item">
            <div class="lv">${esc(cpu.loadavg?.["15m"] ?? "-")}</div>
            <div class="lt">15m avg</div>
          </div>
        </div>
      </div>

      <div class="resource-card">
        <div class="resource-card-top">
          <div class="resource-label">メモリ</div>
          <div class="resource-value">${memPct}<span class="resource-unit">%</span></div>
        </div>
        <progress class="resource-progress ${barClass(memPct, "mem")}" max="100" value="${memPct}"></progress>
        <div class="resource-sub">
          <span>使用: ${fmtBytes(mem.used ?? 0)}</span>
          <span>合計: ${fmtBytes(mem.total ?? 0)}</span>
        </div>
      </div>

      <div class="resource-card">
        <div class="resource-card-top">
          <div class="resource-label">Node.js プロセス</div>
          <div class="resource-value">${fmtBytes(proc.rss ?? 0)}</div>
        </div>
        <progress class="resource-progress ${barClass(procPctRaw, "proc")}" max="100" value="${procBarVal}"></progress>
        <div class="resource-sub">
          <span>Heap: ${fmtBytes(proc.heapUsed ?? 0)} / ${fmtBytes(proc.heapTotal ?? 0)}</span>
          <span>起動: ${fmtUptime(proc.uptimeSec ?? 0)}</span>
        </div>
      </div>

      <div class="resource-card">
        <div class="resource-card-top">
          <div class="resource-label">OS 稼働時間</div>
          <div class="resource-value resource-value--uptime">${fmtUptime(dOs.uptimeSec ?? 0)}</div>
        </div>
        <div class="resource-sub">
          <span>稼働: ${fmtUptime(dOs.uptimeSec ?? 0)}</span>
        </div>
      </div>
    `;
  }

  function renderAiUsage(d) {
    if (!d) {
      aiGrid.innerHTML = '<div class="ai-muted">AI 使用量を取得できませんでした</div>';
      return;
    }
    const cf = d.cloudflare || {};
    const gm = d.gemini || {};
    const gq = d.groq || {};
    const chat = d.chat || {};
    const mn = d.minutes || {};
    const wh = d.whisper || {};

    const cfPct = clampPct(cf.pct ?? 0);
    const cfUsed = fmtNum(cf.used ?? 0);
    const cfRemain = cf.remaining == null ? "—" : fmtNum(cf.remaining);
    const e429 = Number(gm.errors429) || 0;

    aiGrid.innerHTML = `
      <div class="resource-card">
        <div class="resource-card-top">
          <div class="resource-label">Cloudflare AI</div>
          <div class="resource-value">${cfUsed}</div>
        </div>
        <progress class="resource-progress ${barClass(cfPct, "cpu")}" max="100" value="${cfPct}"></progress>
        <div class="resource-sub">
          <span>残り <b>${cfRemain}</b> neurons（${cfPct}% 使用）</span>
          <span>上限 ${fmtNum(cf.budget)} ・ 無料枠 ${fmtNum(cf.freeTier ?? 10000)} / 日</span>
        </div>
        <div class="ai-muted">用途: 要約生成 ・ ${cf.stale ? (cf.day ? `※ ${esc(cf.day)} 時点の値（以降使用なし・UTC日次リセット）` : "※ 使用記録なし") : `日次: ${esc(cf.day || "—")}`}</div>
      </div>

      <div class="resource-card">
        <div class="resource-card-top">
          <div class="resource-label">Gemini（ツイート解析）</div>
          <div class="resource-value">${fmtNum(gm.calls ?? 0)}<span class="resource-unit">回</span></div>
        </div>
        <div class="resource-sub">
          <span>429（上限超過）: <b class="${e429 > 0 ? "ai-alert" : "ai-ok"}">${e429} 回</b></span>
          <span>予備モデル切替: ${gm.fallback ?? 0} 回</span>
        </div>
        ${hdrBlock(gm.headers)}
        ${gm.usage ? `<div class="ai-mono">usage: ${esc(JSON.stringify(gm.usage))}</div>` : ""}
        ${dailyBars(gm.daily)}
      </div>

      <div class="resource-card">
        <div class="resource-card-top">
          <div class="resource-label">Groq（予備 / Whisper）</div>
          <div class="resource-value">${fmtNum(gq.calls ?? 0)}<span class="resource-unit">回記録</span></div>
        </div>
        <div class="resource-sub">
          <span>レスポンス: <span class="ai-mono">${gq.statuses ? esc(JSON.stringify(gq.statuses)) : "—"}</span></span>
        </div>
        <div class="resource-sub">
          <span>無料枠: <b>20</b> req/分 ・ <b>2,000</b> req/日</span>
          <span>音声 <b>7,200</b> 秒/時 ・ <b>28,800</b> 秒/日</span>
        </div>
        ${hdrBlock(gq.headers)}
        <div class="resource-sub">
          <span>Whisper 字幕（本番）: <b>${fmtNum(wh.segments ?? 0)}</b> セグメント / <b>${fmtNum(Math.round((wh.seconds ?? 0) / 60))}</b> 分</span>
        </div>
      </div>

      <div class="resource-card">
        <div class="resource-card-top">
          <div class="resource-label">まいAI（チャット）</div>
          <div class="resource-value">${fmtNum(chat.total ?? 0)}<span class="resource-unit">件</span></div>
        </div>
        <div class="resource-sub">
          <span>要約: <b>${fmtNum(mn.videos ?? 0)}</b> 本（5分チャンク単位）</span>
        </div>
        ${dailyBars(chat.daily)}
      </div>
    `;
  }

  function renderScrapers(data) {
    const items = Array.isArray(data?.items) ? data.items : [];
    if (!items.length) {
      statusGrid.innerHTML = '<div class="ai-muted">監視プロセス情報がまだありません</div>';
      return;
    }
    statusGrid.innerHTML = items
      .map((item) => {
        const lastRunMs = item.last_run ? new Date(item.last_run).getTime() : 0;
        const staleSec = (Date.now() - lastRunMs) / 1000;
        const isStaleRunning = item.status === "running" && staleSec > 180;
        const effectiveStatus = isStaleRunning ? "success" : item.status || "unknown";
        const statusClass = effectiveStatus === "success" ? "ok" : effectiveStatus;
        const statusText =
          effectiveStatus === "success"
            ? "Healthy"
            : effectiveStatus === "running"
            ? "Active"
            : effectiveStatus === "degraded"
            ? "Degraded"
            : effectiveStatus === "error"
            ? "Critical"
            : "Unknown";

        return `
          <div class="status-card">
            <div class="status-card-top">
              <div class="status-name">${esc(item.name || item.id)}</div>
              <div class="status-badge ${esc(statusClass)}">${esc(statusText)}</div>
            </div>
            <div class="status-info">最終実行: ${esc(timeAgo(item.last_run))}</div>
            <div class="status-time">
              ID: ${esc(item.id)}<br>
              更新: ${esc(fmtDateTime(item.updated_at))}
            </div>
            ${item.message ? `<div class="status-error-msg">${esc(item.message)}</div>` : ""}
          </div>
        `;
      })
      .join("");
  }

  async function loadAll() {
    if (loadAll.inFlight) return;
    loadAll.inFlight = true;
    if (refreshBtn) refreshBtn.disabled = true;
    try {
      const res = await fetch("/api/summary", {
        cache: "no-store",
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const summary = await res.json();

      renderOverallBanner(summary);
      renderUptime(summary.history);
      renderResources(summary.data?.systemInfo, Boolean(summary.usingSnapshot?.systemInfo));
      renderAiUsage(summary.data?.aiUsage);
      renderScrapers(summary.data?.scraperStatus);
      lastUpdatedEl.textContent = `最終確認: ${fmtDateTime(summary.checkedAt)}`;
    } catch {
      overallBanner.classList.remove("is-loading", "is-operational", "is-degraded", "is-maintenance");
      overallBanner.classList.add("is-outage");
      overallTitle.textContent = "稼働状況 API の取得に失敗しました";
      overallDetail.textContent = "時間を置いて再読み込みしてください。";
      lastUpdatedEl.textContent = "取得失敗";
    } finally {
      loadAll.inFlight = false;
      if (refreshBtn) refreshBtn.disabled = false;
    }
  }

  if (refreshBtn) {
    refreshBtn.addEventListener("click", loadAll);
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", loadAll);
  } else {
    loadAll();
  }
  setInterval(loadAll, 30000);
})();
