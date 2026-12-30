(function () {
  "use strict";

  var ISSUE_LIST = "https://github.com/gonzaresu-jp/koinoyamai.love/issues?q=label%3Aroadmap";
  var SAFE_URL = /^https:\/\/github\.com\/gonzaresu-jp\/koinoyamai\.love\/issues\/[1-9]\d*$/;
  var SAFE_COMMENT_URL = /^https:\/\/github\.com\/gonzaresu-jp\/koinoyamai\.love\/issues\/[1-9]\d*#issuecomment-[1-9]\d*$/;
  var MAX_TREE_DEPTH = 4;

  function show(id, on) {
    var el = document.getElementById(id);
    if (!el) return;
    if (on) el.removeAttribute("hidden");
    else el.setAttribute("hidden", "");
  }

  function clear(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
  }

  function formatDateTime(iso) {
    if (!iso) return "";
    var dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return "";
    return new Intl.DateTimeFormat("ja-JP", {
      timeZone: "Asia/Tokyo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(dt);
  }

  function buildCommentTree(comments) {
    var roots = [];
    var nodeById = new Map();
    var parentOf = new Map();
    var list = Array.isArray(comments) ? comments : [];
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (!c || typeof c !== "object") continue;
      if (typeof c.id !== "number" || !Number.isInteger(c.id) || c.id <= 0) continue;
      if (nodeById.has(c.id)) continue;
      if (typeof c.body !== "string" || !c.body.trim()) continue;
      if (typeof c.author !== "string" || !c.author.trim()) continue;
      if (typeof c.url !== "string" || !SAFE_COMMENT_URL.test(c.url)) continue;
      var node = {
        id: c.id,
        author: c.author,
        body: c.body,
        createdAt: typeof c.createdAt === "string" ? c.createdAt : null,
        url: c.url,
        depth: 0,
        children: [],
      };
      var targetParent = null;
      if (typeof c.parentId === "number" && Number.isInteger(c.parentId) && c.parentId !== c.id && nodeById.has(c.parentId)) {
        targetParent = nodeById.get(c.parentId);
        while (targetParent && targetParent.depth >= MAX_TREE_DEPTH - 1) {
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
    return { roots: roots, count: nodeById.size };
  }

  function createCommentNodeEl(node) {
    var li = document.createElement("li");
    li.className = node.depth > 0 ? "comment-node comment-node-reply" : "comment-node";

    var card = document.createElement("article");
    card.className = "comment-card";

    var meta = document.createElement("div");
    meta.className = "comment-meta";

    var authorSpan = document.createElement("span");
    authorSpan.className = "comment-author";
    var userIcon = document.createElement("i");
    userIcon.className = "fa-solid fa-user comment-meta-icon";
    userIcon.setAttribute("aria-hidden", "true");
    authorSpan.appendChild(userIcon);
    authorSpan.appendChild(document.createTextNode(node.author));
    meta.appendChild(authorSpan);

    var formatted = formatDateTime(node.createdAt);
    if (formatted) {
      var time = document.createElement("time");
      time.className = "comment-date";
      time.setAttribute("datetime", node.createdAt);
      time.textContent = formatted;
      meta.appendChild(time);
    }

    var link = document.createElement("a");
    link.className = "comment-link";
    link.href = node.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.setAttribute("aria-label", "GitHub で元コメントを開く");
    var extIcon = document.createElement("i");
    extIcon.className = "fa-solid fa-arrow-up-right-from-square comment-link-icon";
    extIcon.setAttribute("aria-hidden", "true");
    link.appendChild(extIcon);
    link.appendChild(document.createTextNode("GitHub"));
    meta.appendChild(link);

    card.appendChild(meta);

    var body = document.createElement("p");
    body.className = "comment-body";
    body.textContent = node.body;
    card.appendChild(body);

    li.appendChild(card);

    if (node.children.length > 0) {
      var repliesDetails = document.createElement("details");
      repliesDetails.className = "comment-replies";
      repliesDetails.setAttribute("open", "");

      var repliesSummary = document.createElement("summary");
      repliesSummary.className = "comment-replies-summary";
      var replyIcon = document.createElement("i");
      replyIcon.className = "fa-solid fa-reply comment-replies-icon";
      replyIcon.setAttribute("aria-hidden", "true");
      repliesSummary.appendChild(replyIcon);
      repliesSummary.appendChild(document.createTextNode("返信（" + node.children.length + "件）"));
      repliesDetails.appendChild(repliesSummary);

      var childUl = document.createElement("ul");
      childUl.className = "comment-tree comment-tree-nested";
      for (var j = 0; j < node.children.length; j++) {
        childUl.appendChild(createCommentNodeEl(node.children[j]));
      }
      repliesDetails.appendChild(childUl);
      li.appendChild(repliesDetails);
    }

    return li;
  }

  function appendComments(li, item) {
    var built = buildCommentTree(item.comments);
    var hiddenCount = typeof item.hiddenCommentCount === "number" && item.hiddenCommentCount > 0
      ? item.hiddenCommentCount
      : 0;
    var truncated = !!item.commentsTruncated;

    if (built.count === 0) {
      if (hiddenCount > 0) {
        var extP = document.createElement("p");
        extP.className = "roadmap-comments-external";
        var extA = document.createElement("a");
        extA.className = "roadmap-comments-ext-link";
        extA.href = item.url;
        extA.target = "_blank";
        extA.rel = "noopener noreferrer";
        var extIcon = document.createElement("i");
        extIcon.className = "fa-solid fa-comments roadmap-comments-icon";
        extIcon.setAttribute("aria-hidden", "true");
        extA.appendChild(extIcon);
        extA.appendChild(document.createTextNode("GitHub でコメントを見る（" + hiddenCount + "件）"));
        extP.appendChild(extA);
        li.appendChild(extP);
      }
      return;
    }

    var details = document.createElement("details");
    details.className = "roadmap-comments";

    var summary = document.createElement("summary");
    summary.className = "roadmap-comments-summary";
    var icon = document.createElement("i");
    icon.className = "fa-solid fa-comments roadmap-comments-icon";
    icon.setAttribute("aria-hidden", "true");
    summary.appendChild(icon);
    summary.appendChild(document.createTextNode("コメントを見る（" + built.count + "件）"));
    details.appendChild(summary);

    var ul = document.createElement("ul");
    ul.className = "comment-tree";
    for (var i = 0; i < built.roots.length; i++) {
      ul.appendChild(createCommentNodeEl(built.roots[i]));
    }
    details.appendChild(ul);

    if (truncated || hiddenCount > 0) {
      var foot = document.createElement("p");
      foot.className = "roadmap-comments-foot";
      var msg = truncated && hiddenCount > 0
        ? "ほかにもコメントがあります。すべて見るには "
        : hiddenCount > 0
          ? "管理メンバー以外のコメントは "
          : "表示件数の上限に達しました。続きは ";
      foot.appendChild(document.createTextNode(msg));
      var allLink = document.createElement("a");
      allLink.href = item.url;
      allLink.target = "_blank";
      allLink.rel = "noopener noreferrer";
      allLink.textContent = "GitHub の issue";
      foot.appendChild(allLink);
      foot.appendChild(document.createTextNode(" で確認できます。"));
      details.appendChild(foot);
    }

    li.appendChild(details);
  }

  function addItem(ul, item, iconClass) {
    var li = document.createElement("li");
    li.className = "roadmap-item";
    var icon = document.createElement("i");
    icon.className = iconClass;
    icon.setAttribute("aria-hidden", "true");
    var link = document.createElement("a");
    link.className = "roadmap-title";
    link.href = item.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    var strong = document.createElement("strong");
    strong.textContent = item.title || ("#" + item.number);
    link.appendChild(strong);
    li.appendChild(icon);
    li.appendChild(link);
    if (item.excerpt) {
      var note = document.createElement("span");
      note.className = "note";
      note.textContent = item.excerpt;
      li.appendChild(note);
    }
    appendComments(li, item);
    ul.appendChild(li);
  }

  function fill(listId, emptyId, items, iconClass) {
    var ul = document.getElementById(listId);
    if (!ul) return 0;
    clear(ul);
    var rendered = 0;
    (Array.isArray(items) ? items : []).forEach(function (item) {
      if (!item || typeof item.url !== "string" || !SAFE_URL.test(item.url)) return;
      addItem(ul, item, iconClass);
      rendered += 1;
    });
    if (emptyId) show(emptyId, rendered === 0);
    return rendered;
  }

  function setUnavailable(status) {
    clear(status);
    status.appendChild(document.createTextNode("いま開発予定を取得できません。しばらくしてから開き直してください。"));
    status.appendChild(document.createTextNode(" "));
    var link = document.createElement("a");
    link.href = ISSUE_LIST;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "GitHub の issue を見る";
    status.appendChild(link);
    show("roadmap-planned-empty", false);
    show("roadmap-done-empty", false);
    show("roadmap-done-sub", false);
    show("roadmap-known-empty", false);
    show("roadmap-resolved-details", false);
  }

  async function load() {
    var status = document.getElementById("roadmap-status");
    if (!status) return;
    try {
      var res = await fetch("/api/roadmap");
      if (!res.ok) throw new Error("http " + res.status);
      var data = await res.json();
      if (!data || data.unavailable) {
        setUnavailable(status);
        return;
      }
      fill("roadmap-planned", "roadmap-planned-empty", data.planned, "fa-solid fa-circle roadmap-mark");
      fill("roadmap-done", "roadmap-done-empty", data.done, "fa-solid fa-check roadmap-mark");
      fill("roadmap-known", "roadmap-known-empty", data.known, "fa-solid fa-triangle-exclamation roadmap-mark");
      var resolvedCount = fill("roadmap-resolved", null, data.resolved, "fa-solid fa-check roadmap-mark");
      var summary = document.getElementById("roadmap-resolved-summary");
      if (summary) summary.textContent = "解消済みの問題を見る（" + resolvedCount + "件）";
      show("roadmap-resolved-details", resolvedCount > 0);
      var sub = document.getElementById("roadmap-done-sub");
      var days = data.limits && data.limits.closedMaxAgeDays;
      if (sub && days) {
        sub.textContent = "直近" + days + "日に完了した項目です。";
        show("roadmap-done-sub", true);
      }
      clear(status);
      if (data.stale) {
        status.textContent = "GitHub に接続できなかったため、前回取得した内容を表示しています。";
      } else {
        var updated = formatDateTime(data.updatedAt);
        if (updated && data.commentsPartial) {
          status.textContent = "更新: " + updated + "（一部のコメントは取得できませんでした）";
        } else if (updated) {
          status.textContent = "更新: " + updated;
        } else if (data.commentsPartial) {
          status.textContent = "一部のコメントは取得できませんでした。";
        } else {
          status.textContent = "";
        }
      }
    } catch (err) {
      setUnavailable(status);
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", load);
  else load();
})();
