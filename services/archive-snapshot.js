"use strict";

/**
 * アーカイブ一覧・統計・流行語のスナップショット JSON 生成・キャッシュ管理
 *
 * 配信一覧・統計・流行語は「配信後の動画処理完了時」「日次の視聴回数更新時」「管理画面の編集時」しか
 * 変化しない。nassy (192.168.1.70:8766) から全公開動画メタデータ・統計・年別流行語を取得し、
 * elza 側 SQLite の video_minutes（要約有無）と合流して webui/archive-snapshot.json へ
 * アトミックに書き出す。
 *
 * メリット:
 *  - 一覧・ソート・カテゴリ絞込・統計・流行語・SSR が nassy / SQLite を一切叩かない
 *  - nassy が停止・高負荷・再起動中でもアーカイブ一覧と統計は 100% 表示継続できる
 *  - 全文検索（/api/archive/search）とユーザー名検索は従来通り nassy FTS5 を利用する
 */

const ctx = require("./context");
const { writeJsonAtomic, readJsonSyncSafe } = require("./atomic-write");
const runtimePages = require("./runtime-pages");
const { getArchiveClient } = require("./archive-client");

const ARCHIVE_API_BASE = (process.env.ARCHIVE_API_BASE || "http://192.168.1.70:8766").replace(/\/+$/, "");
const FETCH_TIMEOUT_MS = 20000;
const BUZZWORDS_TIMEOUT_MS = 90000;
const PAGE_LIMIT = 500;
const MAX_VIDEOS = 10000;
const SYNC_INTERVAL_MS = Math.max(5 * 60 * 1000, parseInt(process.env.ARCHIVE_SNAPSHOT_INTERVAL_MS, 10) || 30 * 60 * 1000);
const BADGE_CONCURRENCY = 4;
const BADGE_RECENT_RECHECK = 20;
const BADGE_MAX_FETCH_PER_SYNC = 80;

let cachedSnapshot = null;
let inFlight = null;
let refreshTimer = null;
let periodicTimer = null;

async function fetchJson(pathWithQuery, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(ARCHIVE_API_BASE + pathWithQuery, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} on ${pathWithQuery}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** HTTP ステータスから有無を判定する（200=true / 404=false / 5xx等は判定不能=null） */
function badgeFlagFromStatus(status) {
  if (status === 200) return true;
  if (status === 404) return false;
  return null;
}

/** 1 動画分の字幕・チャプター有無を nassy から軽量取得する（一時障害・5xx等は null を返し前回値を維持） */
async function fetchVideoBadges(videoId) {
  try {
    const fetchStatus = async (p) => {
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), 8000);
      try { return await fetch(ARCHIVE_API_BASE + p, { signal: c.signal }); }
      finally { clearTimeout(t); }
    };
    const [trRes, chRes] = await Promise.all([
      fetchStatus(`/api/transcript/${videoId}?from_ms=1&to_ms=2`),
      fetchStatus(`/api/chapters/${videoId}`),
    ]);
    const has_transcript = badgeFlagFromStatus(trRes.status);
    const has_chapters = badgeFlagFromStatus(chRes.status);
    if (has_transcript === null || has_chapters === null) return null;
    let transcript_source = null;
    if (has_transcript) {
      try {
        const body = await trRes.json();
        transcript_source = (body && body.meta && body.meta.source) || null;
      } catch (_) {}
    }
    return { has_transcript, transcript_source, has_chapters };
  } catch (_) {
    return null;
  }
}

/** elza 側 SQLite の video_minutes から要約済み video_id セットを取得する */
function fetchMinutesVideoIds(db) {
  if (!db) return Promise.resolve(new Set());
  return new Promise((resolve) => {
    db.all("SELECT DISTINCT video_id FROM video_minutes", [], (err, rows) => {
      if (err) {
        console.error("[archive-snapshot] video_minutes query err:", err.message);
        return resolve(new Set());
      }
      const set = new Set();
      for (const r of rows || []) {
        if (r && r.video_id) set.add(r.video_id);
      }
      resolve(set);
    });
  });
}

/**
 * nassy から全公開動画一覧をページング取得する。
 * 上流は 1 回に返す件数を自分の上限（100 件）に切り詰めるので、「頼んだ件数より少ない＝最後のページ」とは
 * 判断しない（以前はそう判断して先頭 100 件で止まり、アーカイブが 100 本しか出ていなかった）。
 * total があれば total まで、無ければ空のページが返るまで読む。
 */
async function fetchAllVideos() {
  const all = [];
  let offset = 0;
  let total = null;
  while (offset < MAX_VIDEOS) {
    const data = await fetchJson(`/api/videos?limit=${PAGE_LIMIT}&offset=${offset}&sort=stream_at_desc`);
    const list = Array.isArray(data && data.videos) ? data.videos : [];
    if (typeof data?.total === "number") total = data.total;
    if (!list.length) break;
    all.push(...list);
    offset += list.length;
    if (total !== null && offset >= total) break;
  }
  return { total: total ?? all.length, videos: all };
}

/**
 * 年別流行語を取得して { "<year>": { year, buzzwords, total_videos, updated_at, ... } } に正規化する。
 * 失敗してもスナップショット全体は落とさず、前回値を引き継ぐ。
 */
async function fetchBuzzwordsMap(prevBuzzwords = {}) {
  try {
    const data = await fetchJson("/api/buzzwords?top=100", BUZZWORDS_TIMEOUT_MS);
    if (!data || typeof data !== "object") return prevBuzzwords;

    const out = { ...prevBuzzwords };
    if (data.by_year && typeof data.by_year === "object") {
      for (const [y, list] of Object.entries(data.by_year)) {
        out[String(y)] = {
          year: Number(y),
          buzzwords: Array.isArray(list) ? list : [],
          total_videos: (data.total_videos_by_year && data.total_videos_by_year[String(y)]) || 0,
          updated_at: data.updated_at || null,
          available_years: Array.isArray(data.available_years) ? data.available_years : Object.keys(data.by_year).map(Number).sort((a, b) => b - a),
        };
      }
      return out;
    }
    if (data.year && Array.isArray(data.buzzwords)) {
      out[String(data.year)] = data;
      // available_years に他の年があればそれも補完
      const years = Array.isArray(data.available_years) ? data.available_years : [];
      for (const y of years) {
        if (String(y) === String(data.year)) continue;
        try {
          const yd = await fetchJson(`/api/buzzwords?year=${encodeURIComponent(y)}&top=100`, BUZZWORDS_TIMEOUT_MS);
          if (yd && Array.isArray(yd.buzzwords)) out[String(y)] = yd;
        } catch (_) {}
      }
      return out;
    }
    return out;
  } catch (e) {
    console.warn("[archive-snapshot] buzzwords fetch skipped:", e && e.message ? e.message : e);
    return prevBuzzwords;
  }
}

/**
 * スナップショットの内容からアーカイブ検索キャッシュ無効化用の指紋を生成する。
 * 動画総数・字幕保有数・最新配信 ID/日時 のいずれかが変わったら検索キャッシュを無効化する。
 */
function computeSnapshotFingerprint(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.videos)) return "";
  const videos = snapshot.videos;
  const total = typeof snapshot.total === "number" ? snapshot.total : videos.length;
  let transcriptCount = 0;
  for (const v of videos) {
    if (v && v.has_transcript === true) transcriptCount += 1;
  }
  const latest = videos[0] || {};
  const latestId = latest.video_id || "";
  const latestAt = latest.stream_at_jst || latest.stream_date_jst || "";
  return `${total}:${videos.length}:${transcriptCount}:${latestId}:${latestAt}`;
}

/** メモリまたはディスクからスナップショットを返す */
function getArchiveSnapshot() {
  if (!cachedSnapshot) {
    const disk = readJsonSyncSafe(ctx.ARCHIVE_SNAPSHOT_JSON_PATH);
    if (disk && Array.isArray(disk.videos) && disk.stats) {
      cachedSnapshot = disk;
      try { getArchiveClient().syncContentVersion(computeSnapshotFingerprint(disk)); } catch (_) {}
    }
  }
  return cachedSnapshot;
}

/**
 * nassy と elza DB から最新スナップショットを生成してディスクへ書き出す。
 * 上流エラーや異常な空応答のときは既存スナップショットを保護して上書きしない。
 */
async function refreshArchiveSnapshot({ includeBuzzwords = true } = {}) {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    const prev = getArchiveSnapshot();
    try {
      const [stats, videoResult, minutesSet] = await Promise.all([
        fetchJson("/api/stats"),
        fetchAllVideos(),
        fetchMinutesVideoIds(ctx.db),
      ]);

      // 安全弁: 既に動画がある状態で上流が 0 件を返した場合は異常とみなして上書きしない
      if (prev && prev.videos && prev.videos.length > 0 && videoResult.videos.length === 0) {
        console.warn("[archive-snapshot] upstream returned 0 videos; keeping previous snapshot");
        return prev;
      }

      const prevBadgeMap = new Map();
      if (prev && Array.isArray(prev.videos)) {
        for (const pv of prev.videos) {
          if (pv && pv.video_id && typeof pv.has_transcript === "boolean" && typeof pv.has_chapters === "boolean") {
            prevBadgeMap.set(pv.video_id, {
              has_transcript: pv.has_transcript,
              transcript_source: pv.transcript_source || null,
              has_chapters: pv.has_chapters,
            });
          }
        }
      }
      const badgeTargets = [];
      for (let i = 0; i < videoResult.videos.length; i++) {
        const vid = videoResult.videos[i] && videoResult.videos[i].video_id;
        if (!vid) continue;
        const cached = prevBadgeMap.get(vid);
        if (!cached || i < BADGE_RECENT_RECHECK) {
          badgeTargets.push(vid);
          if (badgeTargets.length >= BADGE_MAX_FETCH_PER_SYNC) break;
        }
      }
      if (badgeTargets.length) {
        let cursor = 0;
        const workers = Array.from({ length: Math.min(BADGE_CONCURRENCY, badgeTargets.length) }, async () => {
          while (cursor < badgeTargets.length) {
            const vid = badgeTargets[cursor++];
            const info = await fetchVideoBadges(vid);
            if (info) prevBadgeMap.set(vid, info);
          }
        });
        await Promise.all(workers);
      }
      const videos = videoResult.videos.map((v) => {
        const b = prevBadgeMap.get(v.video_id);
        return {
          ...v,
          has_minutes: minutesSet.has(v.video_id),
          ...(b ? { has_transcript: b.has_transcript, transcript_source: b.transcript_source, has_chapters: b.has_chapters } : {}),
        };
      });

      const prevBw = (prev && prev.buzzwords && typeof prev.buzzwords === "object") ? prev.buzzwords : {};
      const buzzwords = includeBuzzwords ? await fetchBuzzwordsMap(prevBw) : prevBw;

      const snapshot = {
        version: 1,
        generatedAt: Math.floor(Date.now() / 1000),
        total: videoResult.total,
        stats,
        videos,
        buzzwords,
      };

      cachedSnapshot = snapshot;
      await writeJsonAtomic(ctx.ARCHIVE_SNAPSHOT_JSON_PATH, snapshot);
      try { getArchiveClient().syncContentVersion(computeSnapshotFingerprint(snapshot)); } catch (_) {}
      runtimePages.schedule("archive"); // 配信アーカイブの初期表示を作り直す（services/runtime-pages.js）
      console.log(`[archive-snapshot] updated (videos=${videos.length}, buzzwordYears=${Object.keys(buzzwords).length})`);
      return snapshot;
    } catch (e) {
      console.warn("[archive-snapshot] refresh failed (keeping previous):", e && e.message ? e.message : e);
      return prev;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

function scheduleArchiveSnapshotRefresh(delayMs = 1500, opts = {}) {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    refreshArchiveSnapshot(opts).catch(() => {});
  }, delayMs);
  if (typeof refreshTimer.unref === "function") refreshTimer.unref();
}

function startArchiveSnapshotSync() {
  // 起動直後に既存ディスクキャッシュをメモリへ読み込み、バックグラウンドで最新同期する
  getArchiveSnapshot();
  scheduleArchiveSnapshotRefresh(3000, { includeBuzzwords: true });
  if (periodicTimer) clearInterval(periodicTimer);
  periodicTimer = setInterval(() => {
    refreshArchiveSnapshot({ includeBuzzwords: true }).catch(() => {});
  }, SYNC_INTERVAL_MS);
  if (typeof periodicTimer.unref === "function") periodicTimer.unref();
}

// --- スナップショット上のフィルタ・ソート・ページング（routes/archive.js & テスト共用） ---

function dateKey(video) {
  return (video && (video.stream_at_jst || video.stream_date_jst)) || "";
}

function numOr(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function compareVideos(a, b, sort) {
  let diff = 0;
  if (sort === "stream_at_asc") {
    if (!dateKey(a) !== !dateKey(b)) return dateKey(a) ? -1 : 1;
    diff = dateKey(a).localeCompare(dateKey(b));
  } else if (sort === "view_desc") {
    diff = numOr(b.view_count, -1) - numOr(a.view_count, -1);
  } else if (sort === "like_desc") {
    diff = numOr(b.like_count, -1) - numOr(a.like_count, -1);
  } else if (sort === "duration_desc" || sort === "duration_asc" || sort === "size_desc" || sort === "size_asc") {
    const field = sort.startsWith("duration") ? "duration_sec" : "file_size_bytes";
    const an = numOr(a[field], null);
    const bn = numOr(b[field], null);
    if ((an === null) !== (bn === null)) return an === null ? 1 : -1;
    if (an !== null) diff = sort.endsWith("desc") ? bn - an : an - bn;
  } else {
    if (!dateKey(a) !== !dateKey(b)) return dateKey(a) ? -1 : 1;
    diff = dateKey(b).localeCompare(dateKey(a));
  }
  if (diff !== 0) return diff;
  return dateKey(b).localeCompare(dateKey(a));
}

function querySnapshotVideos(snapshot, { category = "", sort = "stream_at_desc", limit = 24, offset = 0 } = {}) {
  const source = Array.isArray(snapshot && snapshot.videos) ? snapshot.videos : [];
  const cat = String(category || "").trim();
  const filtered = cat
    ? source.filter((v) => Array.isArray(v.categories) && v.categories.includes(cat))
    : source.slice();

  const effectiveSort = String(sort || "stream_at_desc");
  if (effectiveSort !== "stream_at_desc") {
    filtered.sort((a, b) => compareVideos(a, b, effectiveSort));
  }

  const lim = Math.max(1, Math.min(500, parseInt(limit, 10) || 24));
  const off = Math.max(0, parseInt(offset, 10) || 0);
  return {
    total: filtered.length,
    limit: lim,
    offset: off,
    videos: filtered.slice(off, off + lim),
  };
}

/** テスト用: メモリキャッシュをリセットまたは注入する */
function _setArchiveSnapshotForTest(snap) {
  cachedSnapshot = snap;
}

module.exports = {
  getArchiveSnapshot,
  refreshArchiveSnapshot,
  scheduleArchiveSnapshotRefresh,
  startArchiveSnapshotSync,
  querySnapshotVideos,
  compareVideos,
  badgeFlagFromStatus,
  computeSnapshotFingerprint,
  _setArchiveSnapshotForTest,
  _fetchAllVideosForTest: fetchAllVideos,
};
