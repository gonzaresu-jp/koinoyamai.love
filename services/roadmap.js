"use strict";

/**
 * 公開ページ「今後の開発予定」の元データ。
 *
 * GitHub issue のうちラベル roadmap だけを対象にする。ブラウザは自サイトの
 * GET /api/roadmap だけを叩き、GitHub トークンはサーバーの環境変数に置く。
 * 取得は 1 時間に 1 回（ETag の 304 はレート制限対象外）。失敗時は直前の
 * ディスクキャッシュを返し、キャッシュが無ければ空の案内を返す。
 *
 * 除外: Pull Request、タイトルに「定期評価」を含む記録用 issue、
 * wontfix / duplicate / invalid / question / dependencies / github_actions。
 * close 済みは直近 180 日・最大 30 件。open は最大 40 件。
 */

const path = require("path");
const { writeJsonAtomic, readJsonSyncSafe } = require("./atomic-write");

const DEFAULT_REPO = "gonzaresu-jp/koinoyamai.love";
const LABEL = "roadmap";
const TTL_MS = 60 * 60 * 1000;
const OPEN_CAP = 40;
const CLOSED_CAP = 30;
const CLOSED_MAX_AGE_DAYS = 180;
const CLOSED_MAX_AGE_MS = CLOSED_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
const EXCERPT_MAX = 180;
const FETCH_TIMEOUT_MS = 8000;
const USER_AGENT = "koinoyamai-roadmap/1.0 (+https://koinoyamai.love/future/)";
const EXCLUDE_LABELS = new Set([
  "wontfix",
  "duplicate",
  "invalid",
  "question",
  "dependencies",
  "github_actions",
]);

const LIMITS = Object.freeze({
  open: OPEN_CAP,
  closed: CLOSED_CAP,
  closedMaxAgeDays: CLOSED_MAX_AGE_DAYS,
});

function validateRepo(raw) {
  const repo = String(raw || "").trim();
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return repo;
  return DEFAULT_REPO;
}

function cleanToken(raw) {
  const token = String(raw || "").trim();
  if (!token || token.length > 300 || /[\r\n\u0000]/.test(token)) return "";
  return token;
}

function cleanText(value, max) {
  return String(value || "")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function stripHtmlComments(raw) {
  // CodeQL は「replace の結果が、その replace の受信側へ戻る」ループだけを
  // サニタイズ完了とみなす。1 つのループに replace を並べると、最後以外は
  // 戻る前に上書きされるので指摘が残る。終了は --> と --!> の両方（--!?>）。
  let text = String(raw || "");
  while (/<!--[\s\S]*?--!?>/.test(text)) {
    text = text.replace(/<!--[\s\S]*?--!?>/g, "");
  }
  while (/<!--|--!?>/.test(text)) {
    text = text.replace(/<!--|--!?>/g, "");
  }
  return text;
}

function excerptFromBody(body) {
  let text = stripHtmlComments(body);
  const summary = text.match(/(?:^|\n)#{1,6}[ \t]*概要[ \t]*\n+([\s\S]*?)(?=\n#{1,6}[ \t]|\s*$)/);
  let chunk = summary && summary[1] && summary[1].trim() ? summary[1] : text;
  chunk = chunk.replace(/^#{1,6}[ \t].*$/gm, " ");
  chunk = chunk.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
  chunk = chunk.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  chunk = chunk.replace(/`([^`]+)`/g, "$1");
  chunk = chunk.replace(/<[^>]+>/g, " ");
  chunk = chunk.replace(/[*_~>|#]+/g, " ");
  chunk = cleanText(chunk, 4000);
  if (!chunk) return "";
  if (chunk.length > EXCERPT_MAX) return chunk.slice(0, EXCERPT_MAX - 1) + "…";
  return chunk;
}

function labelNames(issue) {
  const out = [];
  for (const label of (issue && issue.labels) || []) {
    const name = typeof label === "string" ? label : label && label.name;
    if (typeof name === "string" && name && out.length < 12) out.push(name);
  }
  return out;
}

function isStoredItem(item) {
  if (!item || typeof item !== "object") return false;
  if (!Number.isInteger(item.number) || item.number <= 0 || item.number > 1_000_000_000) return false;
  if (item.state !== "open" && item.state !== "closed") return false;
  if (typeof item.title !== "string" || !item.title.trim()) return false;
  if (!Array.isArray(item.labels)) return false;
  return true;
}

function normalizeIssue(issue) {
  if (!issue || typeof issue !== "object" || issue.pull_request) return null;
  if (!Number.isInteger(issue.number) || issue.number <= 0) return null;
  const state = issue.state === "closed" ? "closed" : issue.state === "open" ? "open" : "";
  if (!state) return null;
  const title = cleanText(issue.title, 200);
  if (!title) return null;
  const labels = labelNames(issue).map((name) => cleanText(name, 50)).filter(Boolean);
  if (!labels.includes(LABEL)) return null;
  if (labels.some((name) => EXCLUDE_LABELS.has(name))) return null;
  if (title.includes("定期評価")) return null;
  return {
    number: issue.number,
    title,
    excerpt: excerptFromBody(issue.body),
    state,
    labels,
    createdAt: typeof issue.created_at === "string" ? issue.created_at : null,
    updatedAt: typeof issue.updated_at === "string" ? issue.updated_at : null,
    closedAt: typeof issue.closed_at === "string" ? issue.closed_at : null,
  };
}

function toPublic(item, repo) {
  return {
    number: item.number,
    title: item.title,
    url: `https://github.com/${repo}/issues/${item.number}`,
    excerpt: typeof item.excerpt === "string" ? item.excerpt : "",
    state: item.state,
    updatedAt: item.updatedAt || null,
    closedAt: item.closedAt || null,
  };
}

function byIsoDesc(field) {
  return (a, b) => String(b[field] || "").localeCompare(String(a[field] || "")) || (b.number - a.number);
}

function classifyItems(items, nowMs, repo) {
  const planned = [];
  const known = [];
  const done = [];
  const resolved = [];
  for (const item of items || []) {
    if (!isStoredItem(item)) continue;
    if (!item.labels.includes(LABEL)) continue;
    if (item.labels.some((name) => EXCLUDE_LABELS.has(name))) continue;
    if (item.title.includes("定期評価")) continue;
    const bugOnly = item.labels.includes("bug") && !item.labels.includes("enhancement");
    if (item.state === "closed") {
      const closedMs = Date.parse(item.closedAt || "");
      if (!Number.isFinite(closedMs)) continue;
      if (nowMs - closedMs > CLOSED_MAX_AGE_MS) continue;
      (bugOnly ? resolved : done).push(item);
    } else {
      (bugOnly ? known : planned).push(item);
    }
  }
  planned.sort(byIsoDesc("updatedAt"));
  known.sort(byIsoDesc("updatedAt"));
  done.sort(byIsoDesc("closedAt"));
  resolved.sort(byIsoDesc("closedAt"));
  return {
    planned: planned.slice(0, OPEN_CAP).map((item) => toPublic(item, repo)),
    known: known.slice(0, OPEN_CAP).map((item) => toPublic(item, repo)),
    done: done.slice(0, CLOSED_CAP).map((item) => toPublic(item, repo)),
    resolved: resolved.slice(0, CLOSED_CAP).map((item) => toPublic(item, repo)),
  };
}

function emptyView() {
  return {
    updatedAt: null,
    stale: false,
    unavailable: true,
    label: LABEL,
    limits: LIMITS,
    planned: [],
    done: [],
    known: [],
    resolved: [],
  };
}

function viewOf(record, repo, nowMs, flags) {
  return {
    updatedAt: new Date(record.fetchedAt).toISOString(),
    stale: !!flags.stale,
    unavailable: false,
    label: LABEL,
    limits: LIMITS,
    ...classifyItems(record.items, nowMs, repo),
  };
}

function headerGet(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get(name) || "";
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? String(headers[key] || "") : "";
}

function createRoadmapStore(opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const cacheFile = opts.cacheFile
    || process.env.ROADMAP_CACHE_PATH
    || path.join(__dirname, "..", "data", "roadmap-cache.json");
  const now = typeof opts.now === "function" ? opts.now : () => Date.now();
  const repo = validateRepo(opts.repo || process.env.ROADMAP_GITHUB_REPO || DEFAULT_REPO);
  const token = cleanToken(opts.token !== undefined
    ? opts.token
    : (process.env.ROADMAP_GITHUB_TOKEN || process.env.GITHUB_TOKEN || ""));
  const disableNetwork = opts.disableNetwork !== undefined
    ? !!opts.disableNetwork
    : process.env.ROADMAP_DISABLE_NETWORK === "1";

  let memory = null;
  let inflight = null;

  function refuseTokenLeak(value) {
    if (!token) return;
    const serialized = typeof value === "string" ? value : JSON.stringify(value);
    if (serialized.includes(token)) {
      const err = new Error("roadmap payload refused");
      throw err;
    }
  }

  function readCache() {
    if (memory && Array.isArray(memory.items) && typeof memory.fetchedAt === "number") return memory;
    const disk = readJsonSyncSafe(cacheFile);
    if (!disk || !Array.isArray(disk.items) || typeof disk.fetchedAt !== "number") return null;
    memory = {
      fetchedAt: disk.fetchedAt,
      etagOpen: typeof disk.etagOpen === "string" ? disk.etagOpen : null,
      etagClosed: typeof disk.etagClosed === "string" ? disk.etagClosed : null,
      items: disk.items.filter(isStoredItem),
    };
    return memory;
  }

  async function fetchState(state, etag, useToken) {
    const url = new URL(`https://api.github.com/repos/${repo}/issues`);
    url.searchParams.set("labels", LABEL);
    url.searchParams.set("state", state);
    url.searchParams.set("per_page", "100");
    url.searchParams.set("page", "1");
    url.searchParams.set("sort", "updated");
    url.searchParams.set("direction", "desc");
    const headers = {
      Accept: "application/vnd.github+json",
      "User-Agent": USER_AGENT,
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (useToken && token) headers.Authorization = `Bearer ${token}`;
    if (etag) headers["If-None-Match"] = etag;
    const res = await fetchImpl(url.toString(), {
      headers,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      redirect: "error",
    });
    if (res.status === 304) {
      return { notModified: true, etag: headerGet(res.headers, "etag") || etag || null, issues: null };
    }
    if (res.status === 401 && useToken && token) return fetchState(state, etag, false);
    if (res.status === 404) return { notModified: false, etag: null, issues: [] };
    if (res.status !== 200) {
      const err = new Error(`github status ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const ctype = headerGet(res.headers, "content-type");
    if (!ctype.includes("json")) throw new Error("github content-type");
    const data = await res.json();
    if (!Array.isArray(data)) throw new Error("github body");
    return {
      notModified: false,
      etag: headerGet(res.headers, "etag") || null,
      issues: data,
    };
  }

  async function refresh(prev) {
    const [openRes, closedRes] = await Promise.all([
      fetchState("open", prev && prev.etagOpen, true),
      fetchState("closed", prev && prev.etagClosed, true),
    ]);
    const prevItems = (prev && prev.items) || [];
    const openItems = openRes.notModified
      ? prevItems.filter((item) => item.state === "open")
      : openRes.issues.map(normalizeIssue).filter(Boolean);
    const closedItems = closedRes.notModified
      ? prevItems.filter((item) => item.state === "closed")
      : closedRes.issues.map(normalizeIssue).filter(Boolean);
    const record = {
      fetchedAt: now(),
      etagOpen: openRes.etag || (prev && prev.etagOpen) || null,
      etagClosed: closedRes.etag || (prev && prev.etagClosed) || null,
      items: openItems.concat(closedItems),
    };
    refuseTokenLeak(record);
    memory = record;
    try {
      await writeJsonAtomic(cacheFile, record, { gzip: false });
    } catch (err) {
      console.warn("[roadmap] cache write skipped:", err && err.message ? err.message : "error");
    }
    return record;
  }

  async function load() {
    const t = now();
    const cached = readCache();
    if (cached && t - cached.fetchedAt < TTL_MS) return viewOf(cached, repo, t, { stale: false });
    if (disableNetwork) {
      if (cached) return viewOf(cached, repo, t, { stale: true });
      return emptyView();
    }
    try {
      const record = await refresh(cached);
      return viewOf(record, repo, now(), { stale: false });
    } catch (err) {
      const message = err && err.message ? String(err.message) : "error";
      console.warn("[roadmap] github fetch failed:", token ? message.replaceAll(token, "[redacted]") : message.slice(0, 200));
      if (cached) return viewOf(cached, repo, t, { stale: true });
      return emptyView();
    }
  }

  function getPublicRoadmap() {
    if (!inflight) {
      inflight = load().finally(() => { inflight = null; });
    }
    return inflight;
  }

  return { getPublicRoadmap, cacheFile, repo };
}

module.exports = {
  LABEL,
  LIMITS,
  TTL_MS,
  excerptFromBody,
  normalizeIssue,
  classifyItems,
  createRoadmapStore,
};
