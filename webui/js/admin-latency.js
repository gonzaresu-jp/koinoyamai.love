// admin「通知遅延」タブ: GET /api/admin/notify-latency?days=N を表で描画する
// 遅延 = 元の投稿・配信開始の時刻 → push を送り終えた時刻（docs/EVALUATION-CRITERIA.md 3.1）
(function () {
  const root = document.getElementById("latency");
  const panel = document.querySelector('.admin-panel[data-panel="latency"]');
  if (!root || !panel) return;

  const LABEL = {
    "twitcasting:live": "ツイキャス（配信開始）",
    "youtube:live": "YouTube（配信開始）",
    "youtube:video": "YouTube（動画）",
    "youtube:planned": "YouTube（配信予定の告知）",
    "twitter:post": "X（ポスト）",
    "fanbox:post": "Fanbox（投稿）",
  };
  let days = 30;
  let loaded = false;
  let loading = false;

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function dur(sec) {
    if (sec == null) return "—";
    const v = Number(sec);
    if (v < 60) return `${v.toFixed(v < 10 ? 1 : 0)}秒`;
    const m = Math.floor(v / 60);
    const s = Math.round(v - m * 60);
    return s ? `${m}分${s}秒` : `${m}分`;
  }
  function when(ms) {
    if (!ms) return "—";
    const d = new Date(ms);
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
  function scoreCell(it) {
    if (it.score == null) return '<span class="nl-score nl-score-na" title="評価基準の対象外">—</span>';
    const t = it.thresholds || [];
    const tip = `5点: ${dur(t[0])}以内 / 4点: ${dur(t[1])}以内 / 3点: ${dur(t[2])}以内 / 2点: ${dur(t[3])}以内`;
    return `<span class="nl-score nl-score-${Number(it.score)}" title="${esc(tip)}">${Number(it.score)}点</span>`;
  }

  function render(data) {
    const items = Array.isArray(data.items) ? data.items : [];
    if (!items.length) {
      root.innerHTML = '<div class="vs-card"><div class="vs-empty">この期間の計測データはまだありません。各スクレイパーが元の時刻を送るようになった通知から記録されます。</div></div>';
      return;
    }
    const rows = items.map((it) => {
      const key = `${it.platform}:${it.kind}`;
      return `<tr>
        <th scope="row">${esc(LABEL[key] || key)}</th>
        <td>${Number(it.count).toLocaleString("ja-JP")}</td>
        <td>${dur(it.p50)}</td>
        <td><strong>${dur(it.p95)}</strong></td>
        <td>${dur(it.max)}</td>
        <td>${dur(it.detectP95)}</td>
        <td>${dur(it.fanoutP95)}</td>
        <td>${scoreCell(it)}</td>
        <td>${when(it.lastAt)}</td>
      </tr>`;
    }).join("");
    root.innerHTML = `<div class="vs-card">
      <h3>直近 ${Number(data.days)} 日の通知遅延</h3>
      <div class="nl-table-wrap"><table class="nl-table">
        <thead><tr>
          <th scope="col">対象</th><th scope="col">件数</th><th scope="col">中央値</th><th scope="col">p95</th><th scope="col">最大</th>
          <th scope="col">うち検知まで<br><small>p95</small></th><th scope="col">うち送信<br><small>p95</small></th><th scope="col">評価</th><th scope="col">最終</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
      <p class="vs-note">遅延は「元の投稿・配信開始の時刻 → 全購読者への送信を終えた時刻」。「検知まで」はポーリングで見つけるまで、「送信」は受信から送り終えるまでの時間。評価は docs/EVALUATION-CRITERIA.md 3.1 の段階表（p95）で、件数が少ないうちは参考値。X のリポストと、元の時刻が 24 時間より前の通知は記録しない。</p>
    </div>`;
  }

  async function load() {
    if (loading) return;
    loading = true;
    try {
      const res = await fetch(`/api/admin/notify-latency?days=${days}`, { credentials: "same-origin", cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      render(await res.json());
      loaded = true;
    } catch (e) {
      root.innerHTML = `<div class="vs-error">集計の取得に失敗しました（${esc(e.message)}）</div>`;
    } finally {
      loading = false;
    }
  }

  const range = document.getElementById("latency-range");
  if (range) range.addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-days]");
    if (!b) return;
    days = Number(b.dataset.days) || 30;
    range.querySelectorAll("button").forEach((x) => x.classList.toggle("is-active", x === b));
    load();
  });
  const reload = document.getElementById("latency-reload");
  if (reload) reload.addEventListener("click", load);

  function maybeLoad() { if (!loaded && panel.classList.contains("is-active")) load(); }
  new MutationObserver(maybeLoad).observe(panel, { attributes: true, attributeFilter: ["class"] });
  maybeLoad();
})();
