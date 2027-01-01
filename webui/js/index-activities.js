
    (function () {
      const PERIOD = { MORNING:'朝', NOON:'昼', EVENING:'夕方', NIGHT:'夜', LATE_NIGHT:'深夜' };
      const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];
      const pad = n => String(n).padStart(2, '0');
      // 端末のタイムゾーンに関係なく日本時間（UTC+9。夏時間なし）の時刻を返す
      function nowNaiveJst() { const d = new Date(Date.now() + 9 * 60 * 60 * 1000);
        return `${d.getUTCFullYear()}-${pad(d.getUTCMonth()+1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`; }
      function fmtWhen(ev) {
        const raw = String(ev.start_time || '');
        // Intl.DateTimeFormat の初期ロード（ICU 初期化）を避け、JST を算術で整形する
        const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?/.exec(raw);
        if (m) {
          const hasSpecificTime = m[4] != null;
          let y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]), hh = Number(m[4] || 0), mm = Number(m[5] || 0);
          let dow = null;
          if (m[7]) {
            const dt = new Date(raw.replace(' ', 'T'));
            if (Number.isFinite(dt.getTime())) {
              const jst = new Date(dt.getTime() + 9 * 60 * 60 * 1000);
              y = jst.getUTCFullYear(); mo = jst.getUTCMonth() + 1; d = jst.getUTCDate();
              hh = jst.getUTCHours(); mm = jst.getUTCMinutes(); dow = jst.getUTCDay();
            }
          }
          if (dow === null) dow = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
          const dstr = `${mo}月${d}日(${WEEKDAYS[dow]})`;
          if (!hasSpecificTime && ev.time_period && PERIOD[ev.time_period]) return `${dstr} ${PERIOD[ev.time_period]}ごろ`;
          return hasSpecificTime ? `${dstr} ${pad(hh)}:${pad(mm)}` : dstr;
        }
        return raw;
      }
      async function loadNext() {
        try {
          const from = encodeURIComponent(nowNaiveJst());
          const r = await fetch(`/api/events?from=${from}&status=scheduled&limit=10`);
          if (!r.ok) return;
          const j = await r.json();
          const items = (j.items||[]).filter(e => e.start_time && e.event_type!=='memo' && e.status!=='cancelled');
          if (!items.length) return; // 予定なし → 枠は出さない
          const ev = items[0];
          document.getElementById('ne-title').textContent = ev.title || '配信予定';
          document.getElementById('ne-when').textContent = fmtWhen(ev);
          document.getElementById('ne-plat').textContent = ev.platform ? `/ ${ev.platform}` : '';
          const card = document.getElementById('next-event');
          const img = document.getElementById('ne-img');
          img.src = ev.thumbnail_url || './icon-192.webp';
          img.alt = ev.title || '';
          if (ev.url) card.href = ev.url; else card.removeAttribute('href');
          card.classList.add('show');
        } catch (e) { /* 失敗時は枠を出さない */ }
      }
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', loadNext);
      else loadNext();
    })();
    