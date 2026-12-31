
    (function () {
      const PAGE_SIZE = 30;
      let currentFilter = null; // null = all
      let currentOffset = 0;
      let isLoading = false;
      let hasMore = true;
      let searchText = '';
      let searchMonth = '';
      let requestId = 0; // 条件を変えたら、前の条件の応答は捨てる
      let items = []; // 表示中のメディア（ライトボックスの前後送りに使う）

      const grid = document.getElementById('media-grid');
      const loadMoreBtn = document.getElementById('media-load-more');
      const lightbox = document.getElementById('media-lightbox');
      const lightboxContent = document.getElementById('lightbox-content');
      const lightboxClose = document.getElementById('lightbox-close');
      const lightboxPrev = document.getElementById('lightbox-prev');
      const lightboxNext = document.getElementById('lightbox-next');
      const statusEl = document.getElementById('media-status');

      function setStatus(text, isError) {
        statusEl.textContent = text;
        statusEl.classList.toggle('is-error', !!isError);
      }

      // Android WebViewはbackdrop-filterのGPU合成が不安定で画像が隠れることがあるため無効化
      try {
        const isAndroid = !!(window.MaiApp && typeof window.MaiApp.isAndroidApp === 'function' && window.MaiApp.isAndroidApp());
        if (lightbox && isAndroid) lightbox.classList.add('no-blur');
      } catch {}

      function formatSize(bytes) {
        if (!bytes || bytes === 0) return '0 B';
        if (bytes < 1024) return bytes + ' B';
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
        if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
        return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
      }

      function formatDate(dateStr) {
        if (!dateStr) return '';
        const d = new Date(dateStr);
        if (!isFinite(d.getTime())) return '';
        
        // 日本時間 (JST) でフォーマット
        return new Intl.DateTimeFormat('ja-JP', {
          year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit',
          timeZone: 'Asia/Tokyo'
        }).format(d);
      }

      function escapeHtml(text) {
        return String(text == null ? '' : text)
          .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
      }

      function toSafeHttpUrl(raw) {
        if (raw == null || raw === '') return '';
        try {
          const parsed = new URL(String(raw).trim(), window.location.origin);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
          return parsed.href;
        } catch {
          return '';
        }
      }

      function toSafeCssUrl(raw) {
        const safe = toSafeHttpUrl(raw);
        if (!safe) return '';
        return `url("${safe.replace(/[\\"]/g, '\\$&').replace(/[\r\n]/g, '')}")`;
      }

      function updateStats(stats) {
        document.getElementById('stat-total').textContent = (stats.total || 0).toLocaleString();
        document.getElementById('stat-images').textContent = (stats.images || 0).toLocaleString();
        document.getElementById('stat-videos').textContent = (stats.videos || 0).toLocaleString();
        document.getElementById('stat-size').textContent = formatSize(stats.total_size || 0);
      }

      /** 保存先のファイルを今は出せないときの案内（壊れた画像アイコンの代わり） */
      function unavailableHtml(isVideo) {
        return `<div class="media-unavailable"><i class="fa-regular ${isVideo ? 'fa-file-video' : 'fa-image'}" aria-hidden="true"></i><span>${isVideo ? '動画' : '画像'}を表示できません</span></div>`;
      }

      function renderCard(item, index) {
        const isVideo = item.media_type === 'video';
        const safeFileUrl = toSafeHttpUrl(item.file_url);
        const safeTweetUrl = toSafeHttpUrl(item.tweet_url);
        const altText = escapeHtml((item.tweet_text || '恋乃夜まい メディア').slice(0, 80));
        const card = document.createElement('div');
        card.className = 'media-card';
        card.dataset.id = item.id;
        card.dataset.type = item.media_type;
        card.dataset.fileUrl = safeFileUrl;
        card.dataset.tweetUrl = safeTweetUrl;

        const thumbHtml = item.available === false
          ? unavailableHtml(isVideo)
          : safeFileUrl
          ? (isVideo
              ? `<video src="${escapeHtml(safeFileUrl)}" preload="metadata" muted></video>
             <div class="video-badge"><i class="fa-solid fa-play"></i> 動画</div>`
              : `<img src="${escapeHtml(safeFileUrl)}" alt="${altText}" loading="lazy">`)
          : '';

        card.innerHTML = `
          <div class="media-card-thumb">${thumbHtml}</div>
          <div class="media-card-info">
            <div class="media-card-text">${escapeHtml(item.tweet_text || '')}</div>
            <div class="media-card-meta">
              <span class="media-card-date">${formatDate(item.tweet_date || item.created_at)}</span>
              <span class="media-card-size">${formatSize(item.file_size)}</span>
            </div>
          </div>
        `;

        const thumbEl = card.querySelector('.media-card-thumb');
        thumbEl?.querySelector('img, video')?.addEventListener('error', () => {
          thumbEl.style.removeProperty('--bg-url');
          thumbEl.innerHTML = unavailableHtml(isVideo);
        }, { once: true });
        if (thumbEl && safeFileUrl && item.available !== false) thumbEl.style.setProperty('--bg-url', toSafeCssUrl(safeFileUrl));
        card.setAttribute('role', 'button');
        card.tabIndex = 0;
        card.setAttribute('aria-label', `${isVideo ? '動画' : '画像'}を拡大表示: ${(item.tweet_text || '恋乃夜まい メディア').slice(0, 80)}`);
        card.addEventListener('click', () => openLightbox(index));
        card.addEventListener('keydown', (e) => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault();
          openLightbox(index);
        });
        return card;
      }

      function showSkeleton() {
        grid.innerHTML = '';
        for (let i = 0; i < 6; i++) {
          const sk = document.createElement('div');
          sk.className = 'media-skeleton';
          grid.appendChild(sk);
        }
      }

      async function loadMedia(reset = false) {
        if (isLoading && !reset) return;
        isLoading = true;
        const id = ++requestId;

        if (reset) {
          currentOffset = 0;
          hasMore = true;
          items = [];
          showSkeleton();
        }

        loadMoreBtn.disabled = true;
        loadMoreBtn.textContent = '読み込み中...';
        setStatus('', false);

        try {
          let url = `/api/twitter-media?limit=${PAGE_SIZE}&offset=${currentOffset}`;
          if (currentFilter) url += `&type=${currentFilter}`;
          if (searchText) url += `&q=${encodeURIComponent(searchText)}`;
          if (searchMonth) url += `&month=${encodeURIComponent(searchMonth)}`;

          const res = await fetch(url);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          if (id !== requestId) return;

          if (reset) {
            grid.innerHTML = '';
            updateStats(data.stats || {});
          }

          const loaded = data.media || [];
          if (loaded.length === 0 && currentOffset === 0) {
            grid.innerHTML = `
              <div class="media-empty">
                <i class="fa-regular fa-image"></i>
                <div>${searchText || searchMonth || currentFilter ? '条件に合うメディアはありません' : 'まだメディアがありません'}</div>
              </div>`;
            loadMoreBtn.style.display = 'none';
            return;
          }

          loaded.forEach(item => {
            items.push(item);
            grid.appendChild(renderCard(item, items.length - 1));
          });

          currentOffset += loaded.length;
          hasMore = loaded.length >= PAGE_SIZE;
          loadMoreBtn.style.display = hasMore ? 'block' : 'none';
          loadMoreBtn.textContent = 'もっと読み込む';
          loadMoreBtn.disabled = false;
        } catch (err) {
          if (id !== requestId) return;
          console.error('Media load error:', err);
          if (currentOffset === 0) {
            grid.innerHTML = `
              <div class="media-empty">
                <i class="fa-solid fa-triangle-exclamation"></i>
                <div>読み込みに失敗しました</div>
              </div>`;
          } else {
            setStatus('続きを読み込めませんでした。通信状況を確認して、もう一度お試しください。', true);
          }
          // 押し直せるよう、ボタンは残す
          loadMoreBtn.style.display = 'block';
          loadMoreBtn.textContent = '再試行';
          loadMoreBtn.disabled = false;
        } finally {
          if (id === requestId) isLoading = false;
          syncLightboxNav();
        }
      }

      // Zoom/pan state (image only, not video)
      let zoomState = null;
      let zoomMediaEl = null;
      let disposeZoomPan = () => {};

      function resetZoomState() {
        zoomState = null;
        zoomMediaEl = null;
      }

      function setupZoomPan(mediaEl) {
        if (!mediaEl || mediaEl.tagName === 'VIDEO') return;
        disposeZoomPan();
        zoomMediaEl = mediaEl;
        mediaEl.style.transformOrigin = '0 0';
        mediaEl.style.willChange = 'transform';
        zoomState = { scale: 1, x: 0, y: 0, dragging: false, startX: 0, startY: 0, vx: 0, vy: 0, history: [], momentumRaf: 0 };

        function apply() {
          if (!zoomState || !mediaEl) return;
          mediaEl.style.transform = zoomState.scale > 1
            ? `translate(${zoomState.x}px, ${zoomState.y}px) scale(${zoomState.scale})`
            : '';
        }

        function runMomentum() {
          if (!zoomState || (Math.abs(zoomState.vx) < 0.5 && Math.abs(zoomState.vy) < 0.5)) return;
          zoomState.vx *= 0.92;
          zoomState.vy *= 0.92;
          zoomState.x += zoomState.vx;
          zoomState.y += zoomState.vy;
          apply();
          zoomState.momentumRaf = requestAnimationFrame(runMomentum);
        }

        function stopMomentum() {
          if (zoomState?.momentumRaf) {
            cancelAnimationFrame(zoomState.momentumRaf);
            zoomState.momentumRaf = 0;
          }
          zoomState.vx = 0; zoomState.vy = 0;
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
          mediaEl.style.cursor = 'grabbing';
          e.preventDefault();
        }

        function onMove(e) {
          if (!zoomState?.dragging) return;
          zoomState.x = e.clientX - zoomState.startX;
          zoomState.y = e.clientY - zoomState.startY;
          zoomState.history.push({ t: performance.now(), x: e.clientX, y: e.clientY });
          if (zoomState.history.length > 10) zoomState.history.shift();
          apply();
        }

        function onUp() {
          if (!zoomState) return;
          zoomState.dragging = false;
          if (mediaEl) mediaEl.style.cursor = zoomState.scale > 1 ? 'grab' : '';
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
          if (mediaEl) mediaEl.style.cursor = zoomState.scale > 1 ? 'grab' : '';
          apply();
        }

        // --- Touch handling (mobile) ---
        let touchId = null;
        let pinchDist = 0;

        function onTouchStart(e) {
          if (!zoomState) return;
          if (e.touches.length === 1 && zoomState.scale > 1) {
            touchId = e.touches[0].identifier;
            const t = e.touches[0];
            stopMomentum();
            zoomState.dragging = true;
            zoomState.startX = t.clientX - zoomState.x;
            zoomState.startY = t.clientY - zoomState.y;
            zoomState.history = [{ t: performance.now(), x: t.clientX, y: t.clientY }];
          } else if (e.touches.length === 2) {
            stopMomentum();
            touchId = null;
            const t0 = e.touches[0], t1 = e.touches[1];
            pinchDist = Math.hypot(t0.clientX - t1.clientX, t0.clientY - t1.clientY);
            zoomState.pinchCx = (t0.clientX + t1.clientX) / 2;
            zoomState.pinchCy = (t0.clientY + t1.clientY) / 2;
            zoomState.pinchS = zoomState.scale;
            zoomState.pinchX = zoomState.x;
            zoomState.pinchY = zoomState.y;
          }
        }

        function onTouchMove(e) {
          if (!zoomState) return;
          if (e.touches.length === 1 && zoomState.dragging && touchId !== null) {
            e.preventDefault();
            const t = e.touches[0];
            zoomState.x = t.clientX - zoomState.startX;
            zoomState.y = t.clientY - zoomState.startY;
            zoomState.history.push({ t: performance.now(), x: t.clientX, y: t.clientY });
            if (zoomState.history.length > 10) zoomState.history.shift();
            apply();
          } else if (e.touches.length === 2) {
            e.preventDefault();
            const t0 = e.touches[0], t1 = e.touches[1];
            const d = Math.hypot(t0.clientX - t1.clientX, t0.clientY - t1.clientY);
            if (!pinchDist) return;
            const cx = (t0.clientX + t1.clientX) / 2;
            const cy = (t0.clientY + t1.clientY) / 2;
            const ratio = d / pinchDist;
            const next = Math.max(1, Math.min(20, zoomState.pinchS * ratio));
            if (next === 1) {
              zoomState.scale = 1; zoomState.x = 0; zoomState.y = 0;
            } else {
              const r = next / zoomState.scale;
              zoomState.scale = next;
              const rect = mediaEl.getBoundingClientRect();
              const mx = cx - rect.left;
              const my = cy - rect.top;
              zoomState.x += cx - zoomState.pinchCx + mx * (1 - r);
              zoomState.y += cy - zoomState.pinchCy + my * (1 - r);
            }
            zoomState.pinchCx = cx;
            zoomState.pinchCy = cy;
            apply();
          }
        }

        function onTouchEnd(e) {
          if (!zoomState) return;
          const remaining = e.touches.length;
          if (remaining === 0 && zoomState.dragging) {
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
          } else if (remaining < 2) {
            pinchDist = 0;
          }
        }

        mediaEl.addEventListener('wheel', onWheel, { passive: false });
        mediaEl.addEventListener('mousedown', onDown);
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
        mediaEl.addEventListener('dblclick', onDbl);
        mediaEl.addEventListener('touchstart', onTouchStart, { passive: false });
        mediaEl.addEventListener('touchmove', onTouchMove, { passive: false });
        mediaEl.addEventListener('touchend', onTouchEnd);
        mediaEl.addEventListener('touchcancel', onTouchEnd);
        disposeZoomPan = () => {
          mediaEl.removeEventListener('wheel', onWheel, { passive: false });
          mediaEl.removeEventListener('mousedown', onDown);
          document.removeEventListener('mousemove', onMove);
          document.removeEventListener('mouseup', onUp);
          mediaEl.removeEventListener('dblclick', onDbl);
          mediaEl.removeEventListener('touchstart', onTouchStart, { passive: false });
          mediaEl.removeEventListener('touchmove', onTouchMove, { passive: false });
          mediaEl.removeEventListener('touchend', onTouchEnd);
          mediaEl.removeEventListener('touchcancel', onTouchEnd);
          if (zoomState?.momentumRaf) cancelAnimationFrame(zoomState.momentumRaf);
          if (zoomMediaEl === mediaEl) {
            mediaEl.removeAttribute('style');
            zoomMediaEl = null;
          }
          disposeZoomPan = () => {};
        };
      }

      let currentIndex = -1;
      let releaseFocus = null;

      function isLightboxOpen() {
        return lightbox.classList.contains('is-open');
      }

      function syncLightboxNav() {
        if (!isLightboxOpen()) return;
        lightboxPrev.disabled = currentIndex <= 0;
        lightboxNext.disabled = currentIndex >= items.length - 1 && !hasMore;
      }

      /** 前後のメディアへ送る。読み込み済みの最後まで来たら続きを読み込む */
      async function stepLightbox(delta) {
        const next = currentIndex + delta;
        if (next < 0 || !isLightboxOpen()) return;
        if (next >= items.length) {
          if (!hasMore || isLoading) return;
          const from = currentIndex;
          await loadMedia(false);
          if (!isLightboxOpen() || currentIndex !== from || next >= items.length) return;
        }
        openLightbox(next);
      }

      function openLightbox(index) {
        const item = items[index];
        if (!item) return;
        const wasOpen = isLightboxOpen();
        document.body.classList.add('lightbox-open'); // 背景のスクロールを止める
        currentIndex = index;
        const isVideo = item.media_type === 'video';
        const safeFileUrl = toSafeHttpUrl(item.file_url);
        const safeTweetUrl = toSafeHttpUrl(item.tweet_url);
        const altText = escapeHtml((item.tweet_text || '恋乃夜まい メディア').slice(0, 80));
        // Android WebViewでvh単位が0として計算される既知の不具合があるため、
        // window.innerHeight/innerWidthから直接pxを計算して指定する
        const maxW = Math.round(window.innerWidth * 0.9);
        const maxH = Math.round(window.innerHeight * 0.85);
        lightboxContent.style.maxWidth = maxW + 'px';
        lightboxContent.style.maxHeight = maxH + 'px';
        let html = '';
        const available = item.available !== false;
        if (safeFileUrl && available) {
          if (isVideo) {
            html = `<video src="${escapeHtml(safeFileUrl)}" controls autoplay></video>`;
          } else {
            html = `<img src="${escapeHtml(safeFileUrl)}" alt="${altText}">`;
          }
        } else {
          html = '<div class="lightbox-error">保存したファイルを今は表示できません。下のリンクから元のツイートで見られることがあります。</div>';
        }
        html += `
          <div class="media-lightbox-actions">
            <span class="media-lightbox-count">${index + 1}${hasMore ? '' : ` / ${items.length}`}</span>
            ${safeTweetUrl ? `<a href="${escapeHtml(safeTweetUrl)}" target="_blank" rel="noopener"><i class="fa-brands fa-x-twitter"></i> ツイートを見る</a>` : ''}
            ${safeFileUrl && available ? `<a href="${escapeHtml(safeFileUrl)}" download><i class="fa-solid fa-download"></i> ダウンロード</a>` : ''}
          </div>
        `;
        lightboxContent.innerHTML = html;
        const lbMediaEl = lightboxContent.querySelector('video, img');
        if (lbMediaEl) {
          lbMediaEl.style.maxWidth = maxW + 'px';
          lbMediaEl.style.maxHeight = maxH + 'px';
          if (!isVideo) lbMediaEl.style.objectFit = 'contain';
        }
        if (!isVideo && safeFileUrl) {
          const img = lightboxContent.querySelector('img');
          if (img) {
            img.addEventListener('error', () => {
              if (!img.isConnected) return; // もう次の画像へ送っている
              const failed = document.createElement('div');
              failed.className = 'lightbox-error';
              failed.innerHTML = `画像を読み込めませんでした<br><a href="${escapeHtml(safeFileUrl)}" target="_blank" rel="noopener">別タブで開く</a>`;
              img.replaceWith(failed);
            }, { once: true });
          }
        }
        disposeZoomPan();
        resetZoomState();
        lightbox.classList.add('is-open');
        setupZoomPan(lightboxContent.querySelector('img, video'));
        syncLightboxNav();
        if (!wasOpen) {
          releaseFocus = window.maiModalFocus ? window.maiModalFocus(lightbox, { initialFocus: lightboxClose }) : null;
        } else if (document.activeElement === document.body || document.activeElement.disabled) {
          lightboxClose.focus();
        }
      }

      function closeLightbox() {
        if (!isLightboxOpen()) return;
        lightbox.classList.remove('is-open');
        document.body.classList.remove('lightbox-open');
        // 動画を停止
        const video = lightboxContent.querySelector('video');
        if (video) video.pause();
        disposeZoomPan();
        lightboxContent.innerHTML = '';
        if (zoomState?.momentumRaf) cancelAnimationFrame(zoomState.momentumRaf);
        resetZoomState();
        if (releaseFocus) { releaseFocus(); releaseFocus = null; }
        // 送った先のカードが見えるようにし、続きから見られるようにする
        const card = grid.querySelectorAll('.media-card')[currentIndex];
        if (card) card.focus();
        currentIndex = -1;
      }

      // 横スワイプで前後へ送る（拡大中は画像の移動に使うので送らない）
      let swipe = null;
      lightbox.addEventListener('touchstart', (e) => {
        const zoomed = zoomState && zoomState.scale > 1;
        swipe = e.touches.length === 1 && !zoomed && e.target.tagName !== 'VIDEO'
          ? { x: e.touches[0].clientX, y: e.touches[0].clientY }
          : null;
      }, { passive: true });
      lightbox.addEventListener('touchend', (e) => {
        if (!swipe || !e.changedTouches.length) return;
        const dx = e.changedTouches[0].clientX - swipe.x;
        const dy = e.changedTouches[0].clientY - swipe.y;
        swipe = null;
        if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) stepLightbox(dx < 0 ? 1 : -1);
      }, { passive: true });
      lightbox.addEventListener('touchcancel', () => { swipe = null; });

      // イベント
      lightboxPrev.addEventListener('click', () => stepLightbox(-1));
      lightboxNext.addEventListener('click', () => stepLightbox(1));
      lightboxClose.addEventListener('click', closeLightbox);
      lightbox.addEventListener('click', (e) => {
        if (e.target === lightbox) closeLightbox();
      });

      document.addEventListener('keydown', (e) => {
        if (!isLightboxOpen()) return;
        if (e.key === 'Escape') closeLightbox();
        // 動画にフォーカスがあるときの左右キーは、再生位置の移動に使われる
        else if (e.target.tagName === 'VIDEO') return;
        else if (e.key === 'ArrowLeft') stepLightbox(-1);
        else if (e.key === 'ArrowRight') stepLightbox(1);
      });

      loadMoreBtn.addEventListener('click', () => loadMedia(currentOffset === 0));

      // 本文・年月の絞り込み
      const searchForm = document.getElementById('media-search');
      const searchInput = document.getElementById('media-q');
      const monthSelect = document.getElementById('media-month');
      let searchTimer = 0;
      function applySearch() {
        clearTimeout(searchTimer);
        const q = searchInput.value.trim();
        if (q === searchText && monthSelect.value === searchMonth) return;
        searchText = q;
        searchMonth = monthSelect.value;
        loadMedia(true);
      }
      searchForm.addEventListener('submit', (e) => { e.preventDefault(); applySearch(); });
      searchInput.addEventListener('input', () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(applySearch, 350);
      });
      monthSelect.addEventListener('change', applySearch);
      fetch('/api/twitter-media/months')
        .then((r) => (r.ok ? r.json() : { months: [] }))
        .then(({ months }) => {
          months.forEach(({ month, count }) => {
            const [y, m] = month.split('-');
            monthSelect.add(new Option(`${y}年${Number(m)}月（${count}）`, month));
          });
          monthSelect.hidden = months.length < 2;
        })
        .catch(() => { /* 年月の一覧が取れなくても、本文検索は使える */ });

      // フィルタータブ
      document.querySelectorAll('.media-filter-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          document.querySelectorAll('.media-filter-btn').forEach(b => {
            const on = b === btn;
            b.classList.toggle('is-active', on);
            b.setAttribute('aria-pressed', String(on));
          });
          const filter = btn.dataset.filter;
          currentFilter = filter === 'all' ? null : filter;
          loadMedia(true);
        });
      });

      // 初期読み込み
      loadMedia(true);
    })();
