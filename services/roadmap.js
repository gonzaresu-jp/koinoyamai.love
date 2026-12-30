"use strict";

/**
 * 公開ページ「今後の開発予定」の元データ。
 *
 * GitHub issue のうちラベル roadmap だけを対象にする。ブラウザは自サイトの
 * GET /api/roadmap だけを叩き、GitHub トークンはサーバーの環境変数に置く。
 * 取得は 1 時間に 1 回（ETag の 304 はレート制限対象外）。失敗したあとは
 * 5 分間（403 / 429 は GitHub の指定に従い 1〜60 分）GitHub へ出さず、
 * 直前のディスクキャッシュか空の案内を返す。
 *
 * コメント取得:
 * - roadmap 付与はメンテナのみという前提を崩さないため、公開表示するコメントは
 *   リポジトリ管理メンバー（OWNER / MEMBER / COLLABORATOR、Bot 除く）に限定する。
 *   外部コメントの本文は保存・返却せず、件数のみ参考値として返す。
 * - 件数上限（1 issue あたり 20 件・全体 120 件・1 回の更新でコメント取得する issue は
 *   最大 20 件）と応答サイズ上限（issue 一覧 2 MiB / コメント 512 KiB）を設ける。
 * - コメント取得が失敗しても issue 一覧の公開は止めず、前回キャッシュまたは空配列へ
 *   フォールバックし、403 / 429 等ではコメント取得側にもバックオフを掛ける。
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
const COMMENTS_PER_ISSUE_CAP = 20;
const COMMENTS_TOTAL_CAP = 120;
const COMMENTS_FETCH_PER_PAGE = 30;
const COMMENTS_FETCH_ISSUES_CAP = 20;
const COMMENT_BODY_MAX = 400;
const COMMENT_TREE_MAX_DEPTH = 4;
const MAX_ISSUES_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_COMMENTS_RESPONSE_BYTES = 512 * 1024;
const EXCERPT_MAX = 180;
// 本文は先頭だけを見る。テンプレートの「概要」は先頭にあり、公開するのは 180 字だけ。
const EXCERPT_SCAN_MAX = 16384;
// 記法を外す正規表現に渡す上限。「[」の羅列などで O(N^2) になる式があるため短く切る。
const EXCERPT_CHUNK_MAX = 4096;
const FETCH_TIMEOUT_MS = 8000;
const FAILURE_BACKOFF_MS = 5 * 60 * 1000;
const FAILURE_BACKOFF_MIN_MS = 60 * 1000;
const FAILURE_BACKOFF_MAX_MS = 60 * 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const USER_AGENT = "koinoyamai-roadmap/1.0 (+https://koinoyamai.love/future/)";
const EXCLUDE_LABELS = new Set([
  "wontfix",
  "duplicate",
  "invalid",
  "question",
  "dependencies",
  "github_actions",
]);
const ALLOWED_COMMENT_ASSOCIATIONS = new Set([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
]);

const LIMITS = Object.freeze({
  open: OPEN_CAP,
  closed: CLOSED_CAP,
  closedMaxAgeDays: CLOSED_MAX_AGE_DAYS,
  commentsPerIssue: COMMENTS_PER_ISSUE_CAP,
  commentsTotal: COMMENTS_TOTAL_CAP,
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

const COMMENT_MARKERS = ["<!--", "-->", "--!>"];

function dropCommentMarkers(text) {
  // 1 文字ずつ積み、末尾が記号になったら取り除く。取り除いた前後がつながって
  // 新しい記号になる場合（<!<!---- など）も次の文字で検出できるので、1 回の走査で残らない。
  const out = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    out.push(ch);
    if (ch !== "-" && ch !== ">") continue;
    const tail = out.slice(-4).join("");
    const marker = COMMENT_MARKERS.find((m) => tail.endsWith(m));
    if (marker) out.length -= marker.length;
  }
  return out.join("");
}

function stripHtmlComments(raw) {
  // 正規表現の反復置換は重なり入力で O(N^2) になるため、先頭から 1 回だけ走査する。
  // コメントは <!-- から、先に現れる --> または --!> まで。
  const full = String(raw || "");
  const src = full.slice(0, EXCERPT_SCAN_MAX);
  const truncated = full.length > src.length;
  // 見つけた終端の位置は、走査位置が追い越すまで使い回す。毎回探し直すと、
  // 片方の終端が出てこない本文で末尾までの探索を繰り返して O(N^2) になる。
  const nextAt = (marker, from, known) => (known === -1 || known >= from ? known : src.indexOf(marker, from));
  const parts = [];
  let arrow = -2;
  let bang = -2;
  let i = 0;
  while (i < src.length) {
    const start = src.indexOf("<!--", i);
    if (start < 0) {
      parts.push(src.slice(i));
      break;
    }
    parts.push(src.slice(i, start));
    const from = start + 4;
    arrow = nextAt("-->", from, arrow);
    bang = nextAt("--!>", from, bang);
    if (arrow < 0 && bang < 0) {
      // 本文を途中で切ったときは、終端が切った先にあるかもしれない。コメントの中身を出さないよう捨てる。
      if (!truncated) parts.push(src.slice(from));
      break;
    }
    i = arrow >= 0 && (bang < 0 || arrow < bang) ? arrow + 3 : bang + 4;
  }
  return dropCommentMarkers(parts.join(""));
}

function stripHtmlTags(text) {
  // 単一走査で <tag ...> / </tag> / <!...> / <?...> を空白に置換する。
  // 正規表現によるタグ除去（/<[^>]+>/g 等）は入れ子入力や CodeQL の不完全サニタイズ
  // 検出（js/bad-tag-filter / js/incomplete-multi-character-sanitization）を招くため使わない。
  const out = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === "<") {
      const next = text[i + 1] || "";
      const isTagStart = (next >= "a" && next <= "z")
        || (next >= "A" && next <= "Z")
        || next === "/"
        || next === "!"
        || next === "?";
      if (isTagStart) {
        const end = text.indexOf(">", i + 1);
        out.push(" ");
        if (end < 0) break;
        i = end + 1;
        continue;
      }
    }
    out.push(text[i]);
    i += 1;
  }
  return out.join("");
}

function summarySection(text) {
  const heading = /(?:^|\n)#{1,6}[ \t]*概要[ \t]*\n+/.exec(text);
  if (!heading) return "";
  const rest = text.slice(heading.index + heading[0].length);
  const end = rest.search(/\n#{1,6}[ \t]/);
  return end < 0 ? rest : rest.slice(0, end);
}

function excerptFromBody(body) {
  // GitHub の Issue Form は CRLF で保存されることがある。
  const text = stripHtmlComments(body).replace(/\r\n?/g, "\n");
  const summary = summarySection(text);
  let chunk = (summary.trim() ? summary : text).replace(/^(?:[ \t]*\n)+/, "").slice(0, EXCERPT_CHUNK_MAX);
  chunk = chunk.replace(/^#{1,6}[ \t].*$/gm, " ");
  chunk = chunk.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
  chunk = chunk.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  chunk = chunk.replace(/`([^`]+)`/g, "$1");
  chunk = stripHtmlTags(chunk);
  chunk = chunk.replace(/[*_~>|#]+/g, " ");
  // リンクやコードの記号を外したことで <!-- がつながる場合がある。
  chunk = dropCommentMarkers(chunk);
  chunk = cleanText(chunk, 4000);
  if (!chunk) return "";
  if (chunk.length > EXCERPT_MAX) return chunk.slice(0, EXCERPT_MAX - 1) + "…";
  return chunk;
}

function sanitizeCommentBody(raw, opts = {}) {
  const maxLength = Number.isInteger(opts.maxLength) && opts.maxLength > 0
    ? opts.maxLength
    : COMMENT_BODY_MAX;
  const text = stripHtmlComments(raw).replace(/\r\n?/g, "\n");
  let chunk = text.slice(0, EXCERPT_CHUNK_MAX);
  chunk = chunk.replace(/^[ \t]*```[^\n]*$/gm, " ");
  chunk = chunk.replace(/^#{1,6}[ \t]+/gm, "");
  chunk = chunk.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
  chunk = chunk.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  chunk = chunk.replace(/`([^`]+)`/g, "$1");
  chunk = stripHtmlTags(chunk);
  chunk = chunk.replace(/[*_~>|#]+/g, " ");
  // 記法やタグを外したあとにコメント記号がつながる場合を最終走査で落とす。
  chunk = dropCommentMarkers(chunk);
  chunk = cleanText(chunk, 4000);
  if (!chunk) return "";
  if (chunk.length > maxLength) return chunk.slice(0, maxLength - 1) + "…";
  return chunk;
}

function extractReplySignals(cleanTextRaw) {
  const linkMatch = /#issuecomment-([1-9]\d{0,15})\b/.exec(cleanTextRaw);
  const linkedCommentId = linkMatch ? Number(linkMatch[1]) : null;

  const lines = cleanTextRaw.split("\n");
  const quoteLines = [];
  let inQuote = false;
  let hadNonEmptyBeforeQuote = false;
  let leadingQuoteEndLine = 0;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    if (trimmed.startsWith(">")) {
      inQuote = true;
      quoteLines.push(trimmed.replace(/^>+[ \t]?/, ""));
      if (!hadNonEmptyBeforeQuote) leadingQuoteEndLine = i + 1;
    } else if (inQuote) {
      break;
    } else if (trimmed.length > 0) {
      hadNonEmptyBeforeQuote = true;
    }
  }
  const hasLeadingQuote = !hadNonEmptyBeforeQuote && leadingQuoteEndLine > 0;
  const quoteNormalized = sanitizeCommentBody(quoteLines.join("\n"), { maxLength: 200 });

  let firstBodyLine = "";
  for (let i = hasLeadingQuote ? leadingQuoteEndLine : 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t) {
      firstBodyLine = t;
      break;
    }
  }
  const mentionMatch = /^@([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)(?=$|[^A-Za-z0-9_-])/.exec(firstBodyLine);
  const leadingMention = mentionMatch ? mentionMatch[1] : null;

  return {
    linkedCommentId: Number.isSafeInteger(linkedCommentId) ? linkedCommentId : null,
    quoteNormalized,
    hasLeadingQuote,
    leadingQuoteEndLine,
    leadingMention,
    lines,
  };
}

function isTrustedCommentAuthor(comment) {
  if (!comment || typeof comment !== "object") return false;
  const assoc = typeof comment.author_association === "string"
    ? comment.author_association.toUpperCase()
    : "";
  if (!ALLOWED_COMMENT_ASSOCIATIONS.has(assoc)) return false;
  const user = comment.user;
  if (!user || typeof user !== "object") return false;
  if (typeof user.type === "string" && user.type.toLowerCase() === "bot") return false;
  const login = cleanText(user.login, 60);
  if (!login || login.toLowerCase().endsWith("[bot]")) return false;
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login);
}

function isStoredComment(comment) {
  if (!comment || typeof comment !== "object") return false;
  if (!Number.isInteger(comment.id) || comment.id <= 0 || comment.id > Number.MAX_SAFE_INTEGER) return false;
  if (typeof comment.author !== "string" || !comment.author.trim()) return false;
  if (typeof comment.body !== "string" || !comment.body.trim()) return false;
  if (comment.parentId !== null && comment.parentId !== undefined) {
    if (!Number.isInteger(comment.parentId) || comment.parentId <= 0 || comment.parentId === comment.id) return false;
  }
  return true;
}

function normalizeIssueComments(rawComments, githubCommentCount) {
  const list = Array.isArray(rawComments) ? rawComments : [];
  let hiddenCommentCount = 0;
  const trusted = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    if (!Number.isInteger(raw.id) || raw.id <= 0 || raw.id > Number.MAX_SAFE_INTEGER) continue;
    if (!isTrustedCommentAuthor(raw)) {
      hiddenCommentCount += 1;
      continue;
    }
    trusted.push(raw);
  }
  trusted.sort((a, b) => (
    String(a.created_at || "").localeCompare(String(b.created_at || ""))
    || (a.id - b.id)
  ));

  const processed = [];
  const byId = new Map();
  for (const raw of trusted) {
    const author = cleanText(raw.user.login, 60);
    const cleanRaw = stripHtmlComments(raw.body).replace(/\r\n?/g, "\n").slice(0, EXCERPT_CHUNK_MAX);
    const signals = extractReplySignals(cleanRaw);

    // 親候補は必ず自分より前に投稿された公開済みコメントのみ（循環を防ぐ）。
    let parentId = null;
    let replyRelation = null;
    if (signals.linkedCommentId && byId.has(signals.linkedCommentId)) {
      parentId = signals.linkedCommentId;
      replyRelation = "link";
    } else if (signals.quoteNormalized.length >= 6) {
      const needle = signals.quoteNormalized.toLowerCase();
      for (let i = processed.length - 1; i >= 0; i--) {
        if (processed[i].matchText.includes(needle)) {
          parentId = processed[i].id;
          replyRelation = "quote";
          break;
        }
      }
    }
    if (parentId === null && signals.leadingMention) {
      const targetAuthor = signals.leadingMention.toLowerCase();
      if (targetAuthor !== author.toLowerCase()) {
        for (let i = processed.length - 1; i >= 0; i--) {
          if (processed[i].author.toLowerCase() === targetAuthor) {
            parentId = processed[i].id;
            replyRelation = "mention";
            break;
          }
        }
      }
    }

    // 引用で親にぶら下げた場合は、先頭の重複引用行を外して読みやすくする（本文が空になるなら残す）。
    let bodySource = cleanRaw;
    if (replyRelation === "quote" && signals.hasLeadingQuote) {
      const rest = signals.lines.slice(signals.leadingQuoteEndLine).join("\n");
      if (sanitizeCommentBody(rest, { maxLength: COMMENT_BODY_MAX })) bodySource = rest;
    }
    const body = sanitizeCommentBody(bodySource, { maxLength: COMMENT_BODY_MAX });
    if (!body) continue;

    const matchText = sanitizeCommentBody(cleanRaw, { maxLength: 1000 }).toLowerCase();
    const entry = {
      id: raw.id,
      author,
      body,
      createdAt: typeof raw.created_at === "string" ? raw.created_at : null,
      updatedAt: typeof raw.updated_at === "string" ? raw.updated_at : null,
      parentId,
      replyRelation,
      matchText,
    };
    processed.push(entry);
    byId.set(entry.id, entry);
  }

  const exceededPerIssue = processed.length > COMMENTS_PER_ISSUE_CAP;
  const fetchedIncomplete = Number.isInteger(githubCommentCount) && githubCommentCount > list.length;
  const capped = processed.slice(0, COMMENTS_PER_ISSUE_CAP).map((c) => ({
    id: c.id,
    author: c.author,
    body: c.body,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    parentId: c.parentId,
    replyRelation: c.replyRelation,
  }));

  return {
    comments: capped,
    hiddenCommentCount,
    commentsTruncated: exceededPerIssue || fetchedIncomplete,
  };
}

function buildCommentTree(comments, maxDepth = COMMENT_TREE_MAX_DEPTH) {
  const limit = Number.isInteger(maxDepth) && maxDepth >= 1 ? maxDepth : COMMENT_TREE_MAX_DEPTH;
  const roots = [];
  const nodeById = new Map();
  const parentOf = new Map();

  for (const comment of Array.isArray(comments) ? comments : []) {
    if (!comment || typeof comment !== "object") continue;
    if (!Number.isInteger(comment.id) || comment.id <= 0 || nodeById.has(comment.id)) continue;
    const node = {
      ...comment,
      depth: 0,
      children: [],
    };
    let targetParent = null;
    if (Number.isInteger(comment.parentId) && comment.parentId !== comment.id && nodeById.has(comment.parentId)) {
      targetParent = nodeById.get(comment.parentId);
      while (targetParent && targetParent.depth >= limit - 1) {
        targetParent = parentOf.get(targetParent.id) || null;
      }
    }
    if (targetParent) {
      node.depth = targetParent.depth + 1;
      targetParent.children.push(node);
      parentOf.set(node.id, targetParent);
    } else {
      node.depth = 0;
      roots.push(node);
    }
    nodeById.set(node.id, node);
  }
  return roots;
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

function normalizeStoredItem(item) {
  const comments = Array.isArray(item.comments)
    ? item.comments.filter(isStoredComment).slice(0, COMMENTS_PER_ISSUE_CAP).map((c) => ({
      id: c.id,
      author: cleanText(c.author, 60),
      body: c.body,
      createdAt: typeof c.createdAt === "string" ? c.createdAt : null,
      updatedAt: typeof c.updatedAt === "string" ? c.updatedAt : null,
      parentId: Number.isInteger(c.parentId) && c.parentId > 0 && c.parentId !== c.id ? c.parentId : null,
      replyRelation: typeof c.replyRelation === "string" ? c.replyRelation : null,
    }))
    : [];
  const githubCommentCount = Number.isInteger(item.githubCommentCount) && item.githubCommentCount >= 0
    ? item.githubCommentCount
    : 0;
  const hiddenCommentCount = Number.isInteger(item.hiddenCommentCount) && item.hiddenCommentCount >= 0
    ? item.hiddenCommentCount
    : 0;
  return {
    number: item.number,
    title: item.title,
    excerpt: typeof item.excerpt === "string" ? item.excerpt : "",
    state: item.state,
    labels: item.labels,
    createdAt: typeof item.createdAt === "string" ? item.createdAt : null,
    updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : null,
    closedAt: typeof item.closedAt === "string" ? item.closedAt : null,
    githubCommentCount,
    comments,
    commentsEtag: typeof item.commentsEtag === "string" ? item.commentsEtag : null,
    commentsFetched: !!item.commentsFetched,
    commentsTruncated: !!item.commentsTruncated,
    hiddenCommentCount,
  };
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
  const githubCommentCount = Number.isInteger(issue.comments) && issue.comments > 0 ? issue.comments : 0;
  return {
    number: issue.number,
    title,
    excerpt: excerptFromBody(issue.body),
    state,
    labels,
    createdAt: typeof issue.created_at === "string" ? issue.created_at : null,
    updatedAt: typeof issue.updated_at === "string" ? issue.updated_at : null,
    closedAt: typeof issue.closed_at === "string" ? issue.closed_at : null,
    githubCommentCount,
    comments: [],
    commentsEtag: null,
    commentsFetched: githubCommentCount === 0,
    commentsTruncated: false,
    hiddenCommentCount: 0,
  };
}

function toPublicComment(comment, issueNumber, repo, allowedIds) {
  const parentId = Number.isInteger(comment.parentId) && allowedIds.has(comment.parentId)
    ? comment.parentId
    : null;
  return {
    id: comment.id,
    author: comment.author,
    body: comment.body,
    createdAt: comment.createdAt || null,
    updatedAt: comment.updatedAt || null,
    url: `https://github.com/${repo}/issues/${issueNumber}#issuecomment-${comment.id}`,
    parentId,
    replyRelation: parentId ? (comment.replyRelation || null) : null,
  };
}

function toPublic(item, repo, budget) {
  const rawComments = Array.isArray(item.comments) ? item.comments.filter(isStoredComment) : [];
  const cap = budget
    ? Math.min(COMMENTS_PER_ISSUE_CAP, Math.max(0, budget.remaining))
    : COMMENTS_PER_ISSUE_CAP;
  const kept = rawComments.slice(0, cap);
  if (budget) budget.remaining = Math.max(0, budget.remaining - kept.length);
  const keptIds = new Set(kept.map((c) => c.id));
  const commentsTruncated = !!item.commentsTruncated || kept.length < rawComments.length;
  const hiddenCommentCount = Number.isInteger(item.hiddenCommentCount) && item.hiddenCommentCount > 0
    ? item.hiddenCommentCount
    : 0;
  return {
    number: item.number,
    title: item.title,
    url: `https://github.com/${repo}/issues/${item.number}`,
    excerpt: typeof item.excerpt === "string" ? item.excerpt : "",
    state: item.state,
    updatedAt: item.updatedAt || null,
    closedAt: item.closedAt || null,
    comments: kept.map((c) => toPublicComment(c, item.number, repo, keptIds)),
    commentsTruncated,
    hiddenCommentCount,
  };
}

function byIsoDesc(field) {
  return (a, b) => String(b[field] || "").localeCompare(String(a[field] || "")) || (b.number - a.number);
}

function selectBuckets(items, nowMs) {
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
    planned: planned.slice(0, OPEN_CAP),
    known: known.slice(0, OPEN_CAP),
    done: done.slice(0, CLOSED_CAP),
    resolved: resolved.slice(0, CLOSED_CAP),
  };
}

function classifyItems(items, nowMs, repo) {
  const buckets = selectBuckets(items, nowMs);
  const budget = { remaining: COMMENTS_TOTAL_CAP };
  return {
    planned: buckets.planned.map((item) => toPublic(item, repo, budget)),
    known: buckets.known.map((item) => toPublic(item, repo, budget)),
    done: buckets.done.map((item) => toPublic(item, repo, budget)),
    resolved: buckets.resolved.map((item) => toPublic(item, repo, budget)),
  };
}

function emptyView() {
  return {
    updatedAt: null,
    stale: false,
    unavailable: true,
    commentsPartial: false,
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
    commentsPartial: !!record.commentsPartial,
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

async function readJsonBounded(res, maxBytes) {
  const contentLength = headerGet(res.headers, "content-length").trim();
  if (/^\d+$/.test(contentLength) && Number(contentLength) > maxBytes) {
    if (res.body && typeof res.body.cancel === "function") {
      try { await res.body.cancel(); } catch (_) {}
    }
    throw new Error("github response too large");
  }
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch (_) {}
          throw new Error("github response too large");
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock(); } catch (_) {}
    }
    return JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
  }
  if (typeof res.text === "function") {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw new Error("github response too large");
    return JSON.parse(text);
  }
  const data = await res.json();
  if (Buffer.byteLength(JSON.stringify(data), "utf8") > maxBytes) {
    throw new Error("github response too large");
  }
  return data;
}

function rateLimitDelayMs(headers, nowMs) {
  const retry = headerGet(headers, "retry-after").trim();
  if (retry) {
    const until = /^\d+$/.test(retry) ? nowMs + Number(retry) * 1000 : Date.parse(retry);
    if (Number.isFinite(until)) return until - nowMs;
  }
  // X-RateLimit-Reset は権限不足の 403 にも付く。残数があるならレート制限ではないので使わない。
  const remaining = headerGet(headers, "x-ratelimit-remaining").trim();
  if (remaining && remaining !== "0") return null;
  const reset = headerGet(headers, "x-ratelimit-reset").trim();
  if (/^\d+$/.test(reset)) return Number(reset) * 1000 - nowMs;
  return null;
}

function failureBackoffMs(err) {
  const hinted = err ? err.retryAfterMs : undefined;
  if (!Number.isFinite(hinted)) return FAILURE_BACKOFF_MS;
  // Retry-After: 0 や過去の Reset でも、リクエストごとに GitHub へ出ないよう下限を置く。
  return Math.min(Math.max(hinted, FAILURE_BACKOFF_MIN_MS), FAILURE_BACKOFF_MAX_MS);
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
  const ttlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs > 0 ? opts.ttlMs : TTL_MS;
  const maxIssuesBytes = Number.isFinite(opts.maxIssuesResponseBytes) && opts.maxIssuesResponseBytes > 0
    ? opts.maxIssuesResponseBytes
    : MAX_ISSUES_RESPONSE_BYTES;
  const maxCommentsBytes = Number.isFinite(opts.maxCommentsResponseBytes) && opts.maxCommentsResponseBytes > 0
    ? opts.maxCommentsResponseBytes
    : MAX_COMMENTS_RESPONSE_BYTES;

  let memory = null;
  let inflight = null;
  let nextRetryAt = 0;
  let commentsNextRetryAt = 0;

  function refuseTokenLeak(value) {
    if (!token) return;
    const serialized = typeof value === "string" ? value : JSON.stringify(value);
    if (serialized.includes(token)) {
      const err = new Error("roadmap payload refused");
      throw err;
    }
  }

  function safeErrorMessage(err) {
    const message = err && err.message ? String(err.message) : "error";
    return (token ? message.replaceAll(token, "[redacted]") : message).slice(0, 200);
  }

  function readCache() {
    if (memory && Array.isArray(memory.items) && typeof memory.fetchedAt === "number") return memory;
    const disk = readJsonSyncSafe(cacheFile);
    if (!disk || !Array.isArray(disk.items) || !Number.isFinite(disk.fetchedAt)) return null;
    // 範囲外や未来の時刻は壊れたファイル。使うと日時の変換で落ちるか、期限切れにならない。
    if (disk.fetchedAt <= 0 || disk.fetchedAt > now() + CLOCK_SKEW_MS) return null;
    memory = {
      fetchedAt: disk.fetchedAt,
      etagOpen: typeof disk.etagOpen === "string" ? disk.etagOpen : null,
      etagClosed: typeof disk.etagClosed === "string" ? disk.etagClosed : null,
      commentsPartial: !!disk.commentsPartial,
      items: disk.items.filter(isStoredItem).map(normalizeStoredItem),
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
      return {
        notModified: true,
        etag: headerGet(res.headers, "etag") || etag || null,
        issues: null,
        usedToken: !!(useToken && token),
      };
    }
    // 404 は成功にしない。該当 0 件やラベル未作成は 200 の [] で返るので、404 は
    // リポジトリ設定やトークン権限の誤り。空で上書きせず前回の内容を残す。
    if ((res.status === 401 || res.status === 404) && useToken && token) return fetchState(state, etag, false);
    if (res.status !== 200) {
      const err = new Error(`github status ${res.status}`);
      err.status = res.status;
      if (res.status === 403 || res.status === 429) {
        err.retryAfterMs = rateLimitDelayMs(res.headers, now());
      }
      throw err;
    }
    const ctype = headerGet(res.headers, "content-type");
    if (!ctype.includes("json")) throw new Error("github content-type");
    const data = await readJsonBounded(res, maxIssuesBytes);
    if (!Array.isArray(data)) throw new Error("github body");
    return {
      notModified: false,
      etag: headerGet(res.headers, "etag") || null,
      issues: data,
      usedToken: !!(useToken && token),
    };
  }

  async function fetchIssueComments(issueNumber, etag, useToken) {
    const url = new URL(`https://api.github.com/repos/${repo}/issues/${issueNumber}/comments`);
    url.searchParams.set("per_page", String(COMMENTS_FETCH_PER_PAGE));
    url.searchParams.set("page", "1");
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
      return {
        notModified: true,
        etag: headerGet(res.headers, "etag") || etag || null,
        comments: null,
        usedToken: !!(useToken && token),
      };
    }
    if ((res.status === 401 || res.status === 404) && useToken && token) {
      return fetchIssueComments(issueNumber, etag, false);
    }
    if (res.status !== 200) {
      const err = new Error(`github comments status ${res.status}`);
      err.status = res.status;
      if (res.status === 403 || res.status === 429) {
        err.retryAfterMs = rateLimitDelayMs(res.headers, now());
      }
      throw err;
    }
    const ctype = headerGet(res.headers, "content-type");
    if (!ctype.includes("json")) throw new Error("github comments content-type");
    const data = await readJsonBounded(res, maxCommentsBytes);
    if (!Array.isArray(data)) throw new Error("github comments body");
    return {
      notModified: false,
      etag: headerGet(res.headers, "etag") || null,
      comments: data,
      usedToken: !!(useToken && token),
    };
  }

  function applyCachedComments(item, prevItem) {
    if (!prevItem) return;
    item.comments = Array.isArray(prevItem.comments) ? prevItem.comments : [];
    item.commentsEtag = prevItem.commentsEtag || null;
    item.commentsTruncated = !!prevItem.commentsTruncated;
    item.hiddenCommentCount = Number.isInteger(prevItem.hiddenCommentCount) ? prevItem.hiddenCommentCount : 0;
  }

  async function hydrateComments(items, prevByNumber, stateNotModified, initialUseToken, nowMs) {
    const buckets = selectBuckets(items, nowMs);
    const orderedPublishable = buckets.planned
      .concat(buckets.known, buckets.done, buckets.resolved);
    const publishableNumbers = new Set(orderedPublishable.map((item) => item.number));

    // まず既存のキャッシュ情報をフォールバック用に引き継ぎつつ、取得対象を選ぶ。
    const targets = [];
    let commentsPartial = false;
    for (const item of items) {
      const prevItem = prevByNumber.get(item.number) || null;
      if (item.githubCommentCount <= 0) {
        item.comments = [];
        item.commentsEtag = null;
        item.commentsFetched = true;
        item.commentsTruncated = false;
        item.hiddenCommentCount = 0;
        continue;
      }
      applyCachedComments(item, prevItem);
      const isFresh = !!(
        prevItem
        && prevItem.commentsFetched
        && prevItem.updatedAt === item.updatedAt
        && prevItem.githubCommentCount === item.githubCommentCount
      );
      if (isFresh) {
        item.commentsFetched = true;
        continue;
      }
      item.commentsFetched = false;
      if (!publishableNumbers.has(item.number)) continue;
      targets.push({ item, prevItem });
    }

    // 公開優先順（planned -> known -> done -> resolved）で上限件数だけ取得する。
    const orderMap = new Map(orderedPublishable.map((item, idx) => [item.number, idx]));
    targets.sort((a, b) => (orderMap.get(a.item.number) ?? 9999) - (orderMap.get(b.item.number) ?? 9999));

    if (targets.length === 0) return { commentsPartial: false };

    if (now() < commentsNextRetryAt) {
      return { commentsPartial: true };
    }

    let useToken = initialUseToken;
    let attempted = 0;
    let succeeded = 0;
    let rateLimitedErr = null;
    const cappedTargets = targets.slice(0, COMMENTS_FETCH_ISSUES_CAP);
    if (targets.length > COMMENTS_FETCH_ISSUES_CAP) commentsPartial = true;

    for (const { item, prevItem } of cappedTargets) {
      if (rateLimitedErr) {
        commentsPartial = true;
        break;
      }
      attempted += 1;
      try {
        const res = await fetchIssueComments(item.number, prevItem && prevItem.commentsEtag, useToken);
        if (!res.usedToken && useToken) useToken = false;
        if (res.notModified) {
          applyCachedComments(item, prevItem);
          item.commentsEtag = res.etag || (prevItem && prevItem.commentsEtag) || null;
          item.commentsFetched = true;
        } else {
          const normalized = normalizeIssueComments(res.comments, item.githubCommentCount);
          item.comments = normalized.comments;
          item.hiddenCommentCount = normalized.hiddenCommentCount;
          item.commentsTruncated = normalized.commentsTruncated;
          item.commentsEtag = res.etag;
          item.commentsFetched = true;
        }
        succeeded += 1;
      } catch (err) {
        commentsPartial = true;
        console.warn(`[roadmap] comments #${item.number} fetch failed:`, safeErrorMessage(err));
        if (err && (err.status === 403 || err.status === 429)) {
          rateLimitedErr = err;
          commentsNextRetryAt = now() + failureBackoffMs(err);
        }
      }
    }

    if (rateLimitedErr) {
      // 403 / 429 時はすでに commentsNextRetryAt を設定済み。
    } else if (attempted > 0 && succeeded === 0) {
      commentsNextRetryAt = now() + FAILURE_BACKOFF_MS;
    } else if (succeeded > 0) {
      commentsNextRetryAt = 0;
    }

    return { commentsPartial };
  }

  async function refresh(prev) {
    const [openRes, closedRes] = await Promise.all([
      fetchState("open", prev && prev.etagOpen, true),
      fetchState("closed", prev && prev.etagClosed, true),
    ]);
    const prevItems = (prev && prev.items) || [];
    const prevByNumber = new Map(prevItems.map((item) => [item.number, item]));
    const openItems = openRes.notModified
      ? prevItems.filter((item) => item.state === "open").map((item) => ({ ...item }))
      : openRes.issues.map(normalizeIssue).filter(Boolean);
    const closedItems = closedRes.notModified
      ? prevItems.filter((item) => item.state === "closed").map((item) => ({ ...item }))
      : closedRes.issues.map(normalizeIssue).filter(Boolean);
    const items = openItems.concat(closedItems);
    const useTokenForComments = !!(openRes.usedToken && closedRes.usedToken);
    const { commentsPartial } = await hydrateComments(
      items,
      prevByNumber,
      { open: openRes.notModified, closed: closedRes.notModified },
      useTokenForComments,
      now()
    );
    const record = {
      fetchedAt: now(),
      etagOpen: openRes.etag || (prev && prev.etagOpen) || null,
      etagClosed: closedRes.etag || (prev && prev.etagClosed) || null,
      commentsPartial,
      items,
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
    if (cached && t - cached.fetchedAt < ttlMs) return viewOf(cached, repo, t, { stale: false });
    if (disableNetwork) {
      if (cached) return viewOf(cached, repo, t, { stale: true });
      return emptyView();
    }
    if (t < nextRetryAt) {
      if (cached) return viewOf(cached, repo, t, { stale: true });
      return emptyView();
    }
    try {
      const record = await refresh(cached);
      nextRetryAt = 0;
      return viewOf(record, repo, now(), { stale: false });
    } catch (err) {
      console.warn("[roadmap] github fetch failed:", safeErrorMessage(err));
      // 取得に時間がかかった失敗（タイムアウト等）でも待ち時間が減らないよう、失敗した時点から数える。
      nextRetryAt = now() + failureBackoffMs(err);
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
  COMMENT_BODY_MAX,
  COMMENT_TREE_MAX_DEPTH,
  MAX_ISSUES_RESPONSE_BYTES,
  MAX_COMMENTS_RESPONSE_BYTES,
  excerptFromBody,
  sanitizeCommentBody,
  normalizeIssue,
  normalizeIssueComments,
  buildCommentTree,
  classifyItems,
  createRoadmapStore,
};
