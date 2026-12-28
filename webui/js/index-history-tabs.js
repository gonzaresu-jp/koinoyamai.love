
    (function () {
      function init() {
        const sec = document.querySelector('.log-section');
        if (!sec) return;
        const rList = document.getElementById('histtab-list');
        const rHeat = document.getElementById('histtab-heat');
        let heatmapLoaded = false;
        // add/remove で冪等に（classList.toggleの第2引数forceは古いWebViewで無視されるため使わない。
        // click と change の二重発火でも結果が反転しない）
        const tabs = sec.querySelectorAll('.hist-tab');
        const syncTabAttrs = (isHeat) => {
          tabs.forEach(tab => {
            const selected = (tab.dataset.for === 'histtab-heat') ? isHeat : !isHeat;
            tab.setAttribute('aria-selected', selected ? 'true' : 'false');
            tab.setAttribute('tabindex', selected ? '0' : '-1');
          });
        };
        const apply = () => {
          const isHeat = Boolean(rHeat && rHeat.checked);
          syncTabAttrs(isHeat);
          if (isHeat) {
            sec.classList.add('hist-heat');
            // 詳細統計はヒートマップタブを開いた時に初回だけ取得。
            // 表示直後に幅が確定してから描画（非表示中はcanvas幅0のため）
            if (!heatmapLoaded && typeof loadNotificationHeatmap === 'function') {
              heatmapLoaded = true;
              loadNotificationHeatmap('notification-heatmap');
            }
            if (typeof loadNotificationStats === 'function') {
              requestAnimationFrame(() => loadNotificationStats('notification-stats'));
            }
          } else {
            sec.classList.remove('hist-heat');
          }
        };
        [rList, rHeat].forEach(r => { if (r) r.addEventListener('change', apply); });
        // タブ（span[role=tab]。label に role=tab は付けられないため span にした #178）の
        // タップ・キーボード操作で対応する radio を切り替える
        tabs.forEach(label => {
          const activate = () => {
            const r = document.getElementById(label.dataset.for);
            if (r) { r.checked = true; apply(); }
          };
          label.addEventListener('click', activate);
          label.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              activate();
              return;
            }
            // 矢印キー・Home / End でタブを切り替える（非選択タブは tabindex=-1 なので、これが唯一の移動手段）
            const list = Array.from(tabs);
            const from = list.indexOf(label);
            let next = -1;
            if (e.key === 'ArrowRight') next = (from + 1) % list.length;
            else if (e.key === 'ArrowLeft') next = (from - 1 + list.length) % list.length;
            else if (e.key === 'Home') next = 0;
            else if (e.key === 'End') next = list.length - 1;
            if (next < 0) return;
            e.preventDefault();
            list[next].click();
            list[next].focus();
          });
        });
        apply();
      }
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
      else init();
    })();
    