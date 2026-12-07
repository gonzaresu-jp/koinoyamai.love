// admin「訪問者統計」タブ: GET /api/admin/visitor-stats?days=N を描画する
// グラフは外部ライブラリを使わず SVG で描く。流入元ドメインなど外部由来の文字列は必ず esc() を通す。
(function () {
  const root = document.getElementById("visitors");
  const panel = document.querySelector('.admin-panel[data-panel="visitors"]');
  if (!root || !panel) return;

  const COLOR = { uniques: "#B11E7C", pageviews: "#8a4fff", webPush: "#B11E7C", android: "#1a9e8f", total: "#2c2c3e" };
  const DIM_TITLE = {
    country: "国・地域", device: "端末", os: "OS", browser: "ブラウザ",
    mode: "表示形態", referrer: "流入元", path: "よく見られたページ（PV）",
  };
  const PATH_LABEL = {
    "/": "トップ", "/archive/": "配信アーカイブ", "/logs/": "アップデート履歴", "/info/": "このサービスについて",
    "/guide/": "使い方", "/future/": "今後の開発予定", "/status/": "稼働状況", "/download/": "ダウンロード",
    "/twitter-media/": "メディアアーカイブ", "/wiki/": "Wiki", "/wave/": "揺れるまいちゃん",
  };
  let regionNames = null;
  try { regionNames = new Intl.DisplayNames(["ja"], { type: "region" }); } catch (e) { regionNames = null; }

  let days = 30;
  let loaded = false;
  let loading = false;

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  const fmt = (n) => (n == null ? "—" : Number(n).toLocaleString("ja-JP"));
  const md = (day) => { const p = String(day).split("-"); return `${Number(p[1])}/${Number(p[2])}`; };

  function flag(cc) {
    if (!/^[A-Z]{2}$/.test(String(cc || ""))) return "🏳️";
    return String.fromCodePoint(...[...cc].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
  }

  function dimLabel(dim, key) {
    if (dim === "country") {
      if (key === "??") return "🏳️ 不明";
      if (key === "T1") return "🧅 Tor";
      let name = key;
      try { name = (regionNames && regionNames.of(key)) || key; } catch (e) { name = key; }
      return `${flag(key)} ${name}`;
    }
    if (dim === "path") return PATH_LABEL[key] ? `${PATH_LABEL[key]}（${key}）` : key;
    return key;
  }

  // ---- 折れ線グラフ（SVG） ----
  // series: [{ key, label, color, values: (number|null)[], dashedFrom?: boolean[] }]
  function lineChart(labels, series, opt) {
    const W = 720, H = 220, L = 44, R = 12, T = 12, B = 26;
    const n = labels.length;
    const all = [];
    series.forEach((s) => s.values.forEach((v) => { if (v != null) all.push(v); }));
    let max = Math.max(1, ...all);
    let min = opt && opt.zeroBased === false && all.length ? Math.min(...all) : 0;
    if (min === max) min = Math.max(0, max - 1);
    // きりの良い目盛り
    const span = max - min;
    const step = Math.pow(10, Math.floor(Math.log10(span))) * ([1, 2, 5, 10].find((m) => span / (Math.pow(10, Math.floor(Math.log10(span))) * m) <= 5) || 10);
    max = Math.ceil(max / step) * step;
    min = Math.floor(min / step) * step;
    const x = (i) => L + (n <= 1 ? (W - L - R) / 2 : (i * (W - L - R)) / (n - 1));
    const y = (v) => T + (H - T - B) * (1 - (v - min) / (max - min || 1));

    let svg = `<svg class="vs-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(opt && opt.aria || "推移グラフ")}">`;
    for (let v = min; v <= max + 1e-9; v += step) {
      svg += `<line class="vs-grid" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/>`;
      svg += `<text class="vs-axis" x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${fmt(Math.round(v))}</text>`;
    }
    const every = Math.max(1, Math.ceil(n / 8));
    labels.forEach((d, i) => {
      // 端の日付は枠からはみ出さないよう寄せる。最終日の直前のラベルは重なるので省く
      if (i === n - 1 || (i % every === 0 && n - 1 - i >= every / 2)) {
        const anchor = n > 1 && i === n - 1 ? "end" : n > 1 && i === 0 ? "start" : "middle";
        svg += `<text class="vs-axis" x="${x(i)}" y="${H - 6}" text-anchor="${anchor}">${esc(md(d))}</text>`;
      }
    });
    series.forEach((s) => {
      // 値の無い日で線を切る。推定値（dashed）の区間は破線
      let seg = [];
      let segDashed = null;
      const flush = () => {
        if (seg.length > 1) svg += `<polyline fill="none" stroke="${s.color}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"${segDashed ? ' stroke-dasharray="5 4" opacity="0.75"' : ""} points="${seg.join(" ")}"/>`;
        else if (seg.length === 1) svg += `<circle cx="${seg[0].split(",")[0]}" cy="${seg[0].split(",")[1]}" r="2.6" fill="${s.color}"/>`;
      };
      s.values.forEach((v, i) => {
        const dashed = !!(s.dashed && s.dashed[i]);
        if (v == null) { flush(); seg = []; segDashed = null; return; }
        const pt = `${x(i).toFixed(1)},${y(v).toFixed(1)}`;
        if (segDashed !== null && dashed !== segDashed) {
          // 推定→実測の境目は同じ点から線をつなぐ
          const last = seg[seg.length - 1];
          flush();
          seg = last ? [last] : [];
        }
        segDashed = dashed;
        seg.push(pt);
      });
      flush();
    });
    // ホバー用の透明な列
    const colW = n <= 1 ? W : (W - L - R) / (n - 1);
    labels.forEach((d, i) => {
      svg += `<rect class="vs-hit" data-i="${i}" x="${x(i) - colW / 2}" y="${T}" width="${colW}" height="${H - T - B}"/>`;
    });
    svg += `<line class="vs-cursor u-hidden" x1="0" x2="0" y1="${T}" y2="${H - B}"/>`;
    svg += "</svg>";
    return svg;
  }

  function attachTooltip(wrap, labels, series, extra) {
    const svg = wrap.querySelector("svg");
    const tip = wrap.querySelector(".vs-tip");
    const cursor = svg.querySelector(".vs-cursor");
    const show = (i, ev) => {
      const rect = svg.querySelector(`.vs-hit[data-i="${i}"]`);
      const cx = Number(rect.getAttribute("x")) + Number(rect.getAttribute("width")) / 2;
      cursor.setAttribute("x1", cx); cursor.setAttribute("x2", cx); cursor.classList.remove("u-hidden");
      let html = `<b>${esc(labels[i])}</b>`;
      series.forEach((s) => {
        html += `<div><span class="vs-dot" data-bg="${esc(s.color)}"></span>${esc(s.label)}: <b>${fmt(s.values[i])}</b></div>`;
      });
      if (extra) html += extra(i);
      tip.innerHTML = html;
      tip.querySelectorAll(".vs-dot[data-bg]").forEach((el) => { el.style.background = el.dataset.bg; });
      tip.hidden = false;
      const box = wrap.getBoundingClientRect();
      const px = (ev.clientX - box.left);
      tip.style.left = Math.min(Math.max(8, px + 12), box.width - tip.offsetWidth - 8) + "px";
      tip.style.top = "8px";
    };
    svg.querySelectorAll(".vs-hit").forEach((r) => {
      r.addEventListener("mousemove", (ev) => show(Number(r.dataset.i), ev));
      r.addEventListener("click", (ev) => show(Number(r.dataset.i), ev));
    });
    svg.addEventListener("mouseleave", () => { tip.hidden = true; cursor.classList.add("u-hidden"); });
  }

  function legend(series) {
    return `<div class="vs-legend">${series.map((s) => `<span><span class="vs-dot" data-bg="${esc(s.color)}"></span>${esc(s.label)}</span>`).join("")}</div>`;
  }

  function dimCard(dim, rows) {
    const total = rows.reduce((a, r) => a + r.n, 0);
    const top = rows.slice(0, dim === "referrer" || dim === "country" || dim === "path" ? 12 : 8);
    const body = top.length
      ? top.map((r) => {
        const pct = total ? (r.n * 100) / total : 0;
        return `<div class="vs-bar-row">
            <div class="vs-bar-label" title="${esc(r.key)}">${esc(dimLabel(dim, r.key))}</div>
            <div class="vs-bar-track"><div class="vs-bar-fill" data-w="${pct.toFixed(1)}%"></div></div>
            <div class="vs-bar-num">${fmt(r.n)}<small>${pct.toFixed(pct < 10 ? 1 : 0)}%</small></div>
          </div>`;
      }).join("")
      : `<div class="vs-empty">まだデータがありません</div>`;
    return `<div class="vs-card"><h3>${esc(DIM_TITLE[dim] || dim)}</h3>${body}</div>`;
  }

  // ---- 表示速度（実際の利用者の Core Web Vitals。75 パーセンタイル）----
  const VITAL_COLS = [
    { k: "lcp", label: "LCP", hint: "メインが表示されるまで" },
    { k: "inp", label: "INP", hint: "操作への反応" },
    { k: "cls", label: "CLS", hint: "表示のずれ" },
    { k: "fcp", label: "FCP", hint: "最初に何か表示されるまで" },
    { k: "ttfb", label: "TTFB", hint: "サーバーの応答" },
  ];
  const RATING_LABEL = { good: "良好", "needs-improvement": "要改善", poor: "不良" };
  function vitalText(k, v) {
    if (v == null) return "—";
    if (k === "cls") return (v / 1000).toFixed(2);
    return v >= 1000 ? `${(v / 1000).toFixed(1)} 秒` : `${v} ms`;
  }
  function vitalsCard(vt) {
    if (!vt) return "";
    const items = Array.isArray(vt.items) ? vt.items : [];
    if (!items.length) {
      return `<div class="vs-card"><h3>表示速度（実際の利用者）</h3><div class="vs-empty">まだデータがありません。デプロイ後に開かれたページから記録されます。</div></div>`;
    }
    const th = vt.thresholds || {};
    const head = VITAL_COLS.map((c) => {
      const t = th[c.k] || [];
      const tip = c.k === "cls" ? `良好 ≤ ${(t[0] / 1000).toFixed(2)} / 不良 > ${(t[1] / 1000).toFixed(2)}` : `良好 ≤ ${vitalText(c.k, t[0])} / 不良 > ${vitalText(c.k, t[1])}`;
      return `<th scope="col" title="${esc(c.hint + "（" + tip + "）")}">${c.label}<br><small>${esc(c.hint)}</small></th>`;
    }).join("");
    const rows = items.slice(0, 40).map((it) => {
      const page = it.path == null ? "全ページ" : (PATH_LABEL[it.path] || it.path);
      const cells = VITAL_COLS.map((c) => {
        const x = it[c.k] || {};
        const r = x.rating ? ` vs-vital-${x.rating}` : "";
        const title = x.rating ? `${RATING_LABEL[x.rating]}（${Number(x.n || 0).toLocaleString("ja-JP")} 件）` : "データなし";
        return `<td class="vs-vital${r}" title="${esc(title)}">${esc(vitalText(c.k, x.p75))}</td>`;
      }).join("");
      return `<tr class="${it.path == null ? "vs-vital-total" : ""}"><th scope="row">${esc(page)}</th><td>${esc(it.device)}</td><td>${fmt(it.n)}</td>${cells}</tr>`;
    }).join("");

    // LCP の推移（端末別）
    const trend = vt.trend || {};
    const devices = Object.keys(trend).filter((d) => trend[d].some((x) => x.lcp != null));
    const DEV_COLOR = { "スマホ": COLOR.uniques, "PC": COLOR.android, "タブレット": COLOR.pageviews };
    let chart = "";
    if (devices.length) {
      const labels = trend[devices[0]].map((x) => x.day);
      const series = devices.map((d) => ({ key: "lcp-" + d, label: d, color: DEV_COLOR[d] || COLOR.total, values: trend[d].map((x) => x.lcp) }));
      chart = `<h4 class="vs-subhead">LCP の推移（75 パーセンタイル・ミリ秒。2,500 以下が良好）</h4>${legend(series)}<div class="vs-chart-wrap" id="vs-vital-chart">${lineChart(labels, series, { aria: "端末別の LCP の推移" })}<div class="vs-tip" hidden></div></div>`;
      vitalsChart = { labels, series };
    }
    return `<div class="vs-card">
      <h3>表示速度（実際の利用者・75 パーセンタイル）</h3>
      <div class="vs-table-wrap"><table class="vs-vitals">
        <thead><tr><th scope="col">ページ</th><th scope="col">端末</th><th scope="col">件数</th>${head}</tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
      ${chart}
      <p class="vs-note">利用者のブラウザがページを離れるときに送った実測値（Lighthouse の計算値ではない）。75 パーセンタイル = 4 人中 3 人がこの値以内。色は Google の基準（緑: 良好 / 黄: 要改善 / 赤: 不良）。値は区間に丸めて集計しているため、1 秒未満は 50ms 単位の近似です。件数が少ないうちは参考値。</p>
    </div>`;
  }
  let vitalsChart = null;

  function kpi(label, value, sub) {
    return `<div class="vs-kpi"><div class="vs-kpi-label">${esc(label)}</div><div class="vs-kpi-value">${value}</div>${sub ? `<div class="vs-kpi-sub">${sub}</div>` : ""}</div>`;
  }

  function render(data) {
    vitalsChart = null;
    const labels = data.daily.map((d) => d.day);
    const cur = data.currentSubscribers || { webPush: 0, android: 0 };
    const curTotal = cur.webPush + cur.android;
    const firstSub = data.subscribers.find((s) => s.webPush != null);
    const firstTotal = firstSub ? firstSub.webPush + firstSub.android : null;
    const diff = firstTotal == null ? null : curTotal - firstTotal;
    const diffHtml = diff == null ? "" : `期間内 <b class="${diff >= 0 ? "vs-up" : "vs-down"}">${diff >= 0 ? "+" : ""}${fmt(diff)}</b>`;
    const avgU = data.daily.length ? Math.round(data.totals.uniques / data.daily.length) : 0;

    const visitSeries = [
      { key: "uniques", label: "ユニーク", color: COLOR.uniques, values: data.daily.map((d) => d.uniques) },
      { key: "pageviews", label: "ページビュー", color: COLOR.pageviews, values: data.daily.map((d) => d.pageviews) },
    ];
    const est = data.subscribers.map((s) => s.estimated);
    const subSeries = [
      { key: "total", label: "合計", color: COLOR.total, values: data.subscribers.map((s) => (s.webPush == null ? null : s.webPush + s.android)), dashed: est },
      { key: "webPush", label: "Web Push", color: COLOR.webPush, values: data.subscribers.map((s) => s.webPush), dashed: est },
      { key: "android", label: "Android アプリ", color: COLOR.android, values: data.subscribers.map((s) => s.android), dashed: est },
    ];
    const hasEst = est.some(Boolean);

    root.innerHTML = `
      <div class="vs-kpis">
        ${kpi("今日のユニーク", fmt(data.today.uniques), `PV ${fmt(data.today.pageviews)}`)}
        ${kpi(`${data.range.days} 日間のユニーク（延べ）`, fmt(data.totals.uniques), `1 日平均 ${fmt(avgU)}`)}
        ${kpi(`${data.range.days} 日間のページビュー`, fmt(data.totals.pageviews), "")}
        ${kpi("購読者数（現在）", fmt(curTotal), `Web Push ${fmt(cur.webPush)} ／ Android ${fmt(cur.android)}${diffHtml ? "<br>" + diffHtml : ""}`)}
      </div>

      <div class="vs-card vs-chart-card">
        <h3>訪問者の推移</h3>
        ${legend(visitSeries)}
        <div class="vs-chart-wrap" id="vs-visit-chart">${lineChart(labels, visitSeries, { aria: "日別のユニーク訪問者数とページビュー" })}<div class="vs-tip" hidden></div></div>
      </div>

      <div class="vs-card vs-chart-card">
        <h3>購読者数の推移</h3>
        ${legend(subSeries)}
        <div class="vs-chart-wrap" id="vs-sub-chart">${lineChart(labels, subSeries, { aria: "日別の購読者数", zeroBased: false })}<div class="vs-tip" hidden></div></div>
        ${hasEst ? `<p class="vs-note">破線は、記録を始める前の日を「今ある購読の登録日」から推定した値です（解除された購読は含まれないため、実際より少なめ）。</p>` : ""}
      </div>

      ${vitalsCard(data.vitals)}

      <div class="vs-grid">
        ${["country", "device", "os", "browser", "referrer", "path", "mode"].map((k) => dimCard(k, data.dims[k] || [])).join("")}
      </div>

      <p class="vs-note">
        IP アドレスや Cookie は保存していません。ユニーク数は「その日ごと」に数えるため、期間の値は日ごとの合計（延べ）です。
        国は Cloudflare の判定、端末・OS・ブラウザは User-Agent からの推定です。ボットと、追跡拒否（GPC / Do Not Track）を有効にしたブラウザは含みません。
      </p>`;

    root.querySelectorAll(".vs-dot[data-bg]").forEach((el) => { el.style.background = el.dataset.bg; });
    root.querySelectorAll(".vs-bar-fill[data-w]").forEach((el) => { el.style.width = el.dataset.w; });
    attachTooltip(root.querySelector("#vs-visit-chart"), labels, visitSeries);
    attachTooltip(root.querySelector("#vs-sub-chart"), labels, subSeries, (i) => (est[i] ? `<div class="vs-tip-note">推定値</div>` : ""));
    const vc = root.querySelector("#vs-vital-chart");
    if (vc && vitalsChart) attachTooltip(vc, vitalsChart.labels, vitalsChart.series);
  }

  async function load() {
    if (loading) return;
    loading = true;
    rangeBar.querySelectorAll("button").forEach((b) => b.classList.toggle("is-active", Number(b.dataset.days) === days));
    try {
      const res = await fetch(`/api/admin/visitor-stats?days=${days}`, { credentials: "include", cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      render(await res.json());
      loaded = true;
    } catch (e) {
      root.innerHTML = `<div class="vs-error">統計を読み込めませんでした（${esc(e.message)}）</div>`;
    } finally {
      loading = false;
    }
  }

  // 期間の切り替え
  const rangeBar = document.getElementById("visitors-range");
  rangeBar.querySelectorAll("button").forEach((b) => {
    b.addEventListener("click", () => { days = Number(b.dataset.days) || 30; load(); });
  });
  const reload = document.getElementById("visitors-reload");
  if (reload) reload.addEventListener("click", load);

  // タブを開いたときに初めて読み込む
  const maybeLoad = () => { if (!loaded && panel.classList.contains("is-active")) load(); };
  new MutationObserver(maybeLoad).observe(panel, { attributes: true, attributeFilter: ["class"] });
  maybeLoad();
})();
