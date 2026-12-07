// admin「ハニーポット」タブ: 偽の秘密ファイルへのアクセスを可視化する
// GET /api/admin/honeypot?days=7 を描画する（管理画面専用・tailnet 限定）。
// 攻撃者が制御できる値（パス・UA・IP・組織名）を innerHTML に入れるので、必ず esc() を通す。
(function () {
  const root = document.getElementById("honeypot");
  if (!root) return;

  const C = { stolen: "#d93f3f", canary: "#7a1010", probe: "#5b7cfa", sub: "#7F2534" };
  const KIND_LABEL = { stolen: "取得", canary_used: "canary 使用", probe: "偵察" };
  // AGENTS.md §11: 時刻は端末の TZ に依存させない（管理端末が海外でも JST で出す）
  const JST_CLOCK = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const JST_HMS = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });

  let days = 7;
  let loading = false;
  let pendingDays = null;

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function flag(cc) {
    if (!/^[A-Z]{2}$/.test(String(cc || ""))) return "🏳️";
    return String.fromCodePoint(...[...cc].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
  }

  function clock(iso) {
    const s = String(iso || "");
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) return s;
    const p = {};
    for (const part of JST_CLOCK.formatToParts(d)) p[part.type] = part.value;
    return `${p.month}/${p.day} ${p.hour}:${p.minute}`;
  }

  function hms(iso) {
    const d = new Date(String(iso || ""));
    if (Number.isNaN(d.getTime())) return String(iso || "");
    return JST_HMS.format(d);
  }

  function orgShort(org) {
    const s = String(org || "").replace(/,\s*[A-Z]{2}$/, "");
    return s.length > 28 ? s.slice(0, 28) + "…" : s;
  }

  function card(label, icon, value, note, color) {
    return `<div class="adm-kpi-card">
      <div class="adm-kpi-label adm-kpi-label--sm"><i class="fa-solid ${icon}"></i> ${esc(label)}</div>
      <div class="adm-kpi-value adm-kpi-value--num"${color ? ` data-color="${esc(color)}"` : ""}>${esc(value)}</div>
      <div class="adm-kpi-note adm-kpi-note--sm">${esc(note)}</div>
    </div>`;
  }

  function block(title, inner, note) {
    return `<div class="adm-card adm-card--clip">
      <div class="adm-card-title adm-card-title--compact">${esc(title)}</div>
      ${note ? `<div class="adm-card-note adm-card-note--hp">${esc(note)}</div>` : ""}
      ${inner}
    </div>`;
  }

  function notices(d) {
    const s = d.source || {};
    const t = d.totals || {};
    const warn = [];
    if (!s.logPresent) warn.push("honey.log を読めません（nginx の設定・権限を確認してください）");
    if (s.skipped) warn.push(`${s.skipped} 行を解釈できませんでした（ログ形式の変更？）`);
    if (!t.canaryConfigured) warn.push("canary の状態ファイルが無いため、canary 使用は検出できません");
    if (!warn.length) return "";
    return `<div class="hp-notice">
      <i class="fa-solid fa-triangle-exclamation"></i> ${warn.map(esc).join("<br>")}
    </div>`;
  }

  function countryRows(list) {
    if (!list.length) return `<div class="hp-nodata">データがありません</div>`;
    const max = Math.max(1, ...list.map((c) => c.events));
    return list.map((c) => {
      const org = c.orgs && c.orgs[0] ? esc(String(c.orgs[0].org).replace(/,\s*[A-Z]{2}$/, "")) : "";
      const sw = Math.round((c.stolen / max) * 100);
      const cw = Math.round(((c.canaryUsed || 0) / max) * 100);
      const pw = Math.round((c.probe / max) * 100);
      return `<div class="hp-country-row">
        <div class="hp-country-head">
          <span class="hp-flag">${flag(c.cc)}</span>
          <span class="hp-country-name">${esc(c.country)}</span>
          <span class="hp-bar-track">
            <span class="hp-bar-seg--canary" data-w="${cw}%"></span>
            <span class="hp-bar-seg--stolen" data-w="${sw}%"></span>
            <span class="hp-bar-seg--probe" data-w="${pw}%"></span>
          </span>
          <span class="hp-country-count">${esc(c.events)} 件</span>
        </div>
        <div class="hp-country-meta">
          ${esc(c.ips)} IP${c.stolen ? ` ・ <span class="hp-stolen-em">取得 ${esc(c.stolen)}</span>` : ""}${org ? ` ・ ${org}` : ""}
        </div>
      </div>`;
    }).join("");
  }

  function dailyChart(series) {
    const daysArr = (series || []).slice(-14);
    if (!daysArr.length) return `<div class="hp-nodata">データがありません</div>`;
    const max = Math.max(1, ...daysArr.map((d) => d.events));
    const H = 96;
    const bars = daysArr.map((d, i) => {
      const hs = Math.round((d.stolen / max) * H);
      const hp = Math.round((d.probe / max) * H);
      const hc = Math.round((d.canaryUsed / max) * H);
      const label = i % 2 === 0 ? esc(d.date.slice(5)) : "&nbsp;";
      return `<div class="hp-day-col"
          title="${esc(d.date)}: 取得 ${esc(d.stolen)} / 偵察 ${esc(d.probe)}${d.canaryUsed ? ` / canary ${esc(d.canaryUsed)}` : ""}">
        <div class="hp-day-stack" data-h="${H}px">
          ${hc ? `<div class="hp-bar-seg--canary" data-h="${hc}px"></div>` : ""}
          ${hs ? `<div class="hp-bar-seg--stolen" data-h="${hs}px"></div>` : ""}
          ${hp ? `<div class="hp-bar-seg--probe" data-h="${hp}px"></div>` : ""}
        </div>
        <div class="hp-day-label">${label}</div>
      </div>`;
    }).join("");
    return `<div class="hp-daily-bars">${bars}</div>
      <div class="adm-legend adm-legend--sm">
        <span><i class="adm-legend-swatch hp-bar-seg--stolen"></i>取得</span>
        <span><i class="adm-legend-swatch hp-bar-seg--probe"></i>偵察</span>
        <span><i class="adm-legend-swatch hp-bar-seg--canary"></i>canary 使用</span>
      </div>`;
  }

  function pathRows(list) {
    if (!list.length) return `<div class="hp-nodata">データがありません</div>`;
    const max = Math.max(1, ...list.map((p) => p.events));
    return list.map((p) => {
      const w = Math.round((p.events / max) * 100);
      const segCls = p.stolen ? "hp-bar-seg--stolen" : "hp-bar-seg--probe";
      return `<div class="hp-path-row">
        <span class="hp-path-name" title="${esc(p.path)}">${esc(p.path)}</span>
        <span class="hp-path-track">
          <span class="hp-path-fill ${segCls}" data-w="${w}%"></span>
        </span>
        <span class="hp-path-count">${esc(p.events)} 件</span>
      </div>`;
    }).join("");
  }

  function kindBadge(kind) {
    const mod = (kind === "stolen" || kind === "canary_used" || kind === "probe") ? kind : "probe";
    return `<span class="hp-kind-badge hp-kind--${mod}">${esc(KIND_LABEL[kind] || kind)}</span>`;
  }

  function eventTable(rows) {
    if (!rows.length) return `<div class="hp-nodata">データがありません</div>`;
    const body = rows.map((r) => `<tr>
      <td class="hp-td-time">${esc(clock(r.time))}</td>
      <td class="hp-td-country" title="${esc(r.country)}">${flag(r.cc)} <span class="hp-td-cc">${esc(r.cc || "??")}</span></td>
      <td class="hp-td-ip">${esc(r.ip)}</td>
      <td class="hp-td-org" title="${esc(r.org || "")}">${esc(orgShort(r.org))}</td>
      <td>${kindBadge(r.kind)}</td>
      <td class="hp-td-path" title="${esc(r.path)}">${esc(r.path)}</td>
      <td class="hp-td-status">${esc(r.status)}</td>
      <td class="hp-td-ua" title="${esc(r.ua)}">${esc(r.ua)}</td>
    </tr>`).join("");
    return `<div class="hp-table-wrap">
      <table class="hp-table">
        <thead><tr>
          <th>時刻 (JST)</th><th>国</th>
          <th>IP</th><th>組織</th>
          <th>種別</th><th>パス</th>
          <th class="hp-th-right">st</th><th>UA</th>
        </tr></thead>
        <tbody>${body}</tbody>
      </table>
    </div>`;
  }

  function header(d) {
    const hhmm = hms(d.generatedAt);
    const btn = (v, label) => `<button type="button" class="btn-secondary hp-range${days === v ? " is-active" : ""}" data-days="${v}">${label}</button>`;
    return `<div class="hp-toolbar">
      ${btn(1, "24時間")}${btn(7, "7日")}${btn(30, "30日")}${btn(90, "90日")}
      <span class="hp-updated">最終更新 ${esc(hhmm)}（60秒ごと）</span>
      <button type="button" class="btn-secondary hp-reload-btn" id="hp-reload"><i class="fa-solid fa-rotate"></i> 更新</button>
    </div>`;
  }

  function render(d) {
    const t = d.totals || {};
    const s = d.source || {};
    const empty = !t.events;
    const exact = s.firstSeen && s.lastSeen
      ? `期間内 ${clock(s.firstSeen)} 〜 ${clock(s.lastSeen)}`
      : "期間内のアクセスなし";
    const kpis = `<div class="adm-kpi-row">
      ${card("総ヒット", "fa-shield-halved", t.events || 0, exact)}
      ${card("取得（偽物を渡した）", "fa-file-arrow-down", t.stolen || 0, "200 で配信", C.stolen)}
      ${card("canary 使用", "fa-bullseye", t.canaryUsed || 0, t.canaryUsed ? "窃取確定（中身を使った）" : "まだ使用なし", C.canary)}
      ${card("偵察", "fa-magnifying-glass", t.probe || 0, `${t.canaryScans || 0} 件は /_canary/ の探査`)}
      ${card("ユニーク IP", "fa-network-wired", t.ips || 0, `${t.countries || 0} か国（判明分）`)}
    </div>`;

    const main = `<div class="hp-main-grid">
      ${block("どこから来ているか", countryRows(d.byCountry || []), "国・組織は Team Cymru の DNS（30 日キャッシュ）")}
      ${block("日別の推移", dailyChart(d.byDay || []), "赤=取得 / 青=偵察 / 濃赤=canary")}
    </div>`;

    const paths = `<div class="hp-section-mt">${block("よく狙われるパス", pathRows(d.topPaths || []), "上位 15 件")}</div>`;
    const table = `<div class="hp-section-mt">${block(`最近のヒット（${(d.recent || []).length} 件）`, eventTable(d.recent || []), "自機テスト（127.0.0.1 かつ Cloudflare ヘッダ無し）は除外")}</div>`;

    root.innerHTML = header(d) + kpis + notices(d) + (empty
      ? `<div class="hp-empty">この期間のハニーポットへのアクセスはありません。</div>`
      : main + paths + table) +
      (d.note ? `<div class="hp-note">${esc(d.note)}</div>` : "");

    root.querySelectorAll("[data-color]").forEach((el) => { el.style.color = el.dataset.color; });
    root.querySelectorAll("[data-w]").forEach((el) => { el.style.width = el.dataset.w; });
    root.querySelectorAll("[data-h]").forEach((el) => { el.style.height = el.dataset.h; });

    root.querySelectorAll(".hp-range").forEach((b) => {
      b.addEventListener("click", () => requestDays(Number(b.dataset.days)));
    });
    const reload = document.getElementById("hp-reload");
    if (reload) reload.addEventListener("click", () => load());
  }

  function requestDays(v) {
    if (!v || v === days) return;
    if (loading) { pendingDays = v; return; } // 取得中は捨てずに完了後に取り直す
    days = v;
    load();
  }

  function panelActive() {
    const p = document.querySelector('.admin-panel[data-panel="honeypot"]');
    return !!p && p.classList.contains("is-active");
  }

  async function load() {
    if (loading) return;
    loading = true;
    try {
      const res = await fetch(`/api/admin/honeypot?days=${days}`, { credentials: "same-origin" });
      if (!res.ok) {
        root.innerHTML = `<div class="hp-error">
          取得に失敗しました（HTTP ${res.status}）。管理画面の認証・tailnet 接続を確認してください。</div>`;
        return;
      }
      render(await res.json());
    } catch (e) {
      root.innerHTML = `<div class="hp-error">取得に失敗しました: ${esc(e && e.message)}</div>`;
    } finally {
      loading = false;
      if (pendingDays) {
        const v = pendingDays;
        pendingDays = null;
        days = v;
        load();
      }
    }
  }

  // タブを開いたときにも取り直す（60 秒待たない）
  document.querySelectorAll('.admin-tab[data-tab="honeypot"]').forEach((b) => {
    b.addEventListener("click", () => { load(); });
  });

  load();
  // 見ていないタブのために毎分 DNS を引かない（パネルが表示中のときだけ）
  setInterval(() => { if (!document.hidden && panelActive()) load(); }, 60000);
})();
