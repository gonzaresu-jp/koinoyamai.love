(function () {
  "use strict";

  var ISSUE_LIST = "https://github.com/gonzaresu-jp/koinoyamai.love/issues?q=label%3Aroadmap";
  var SAFE_URL = /^https:\/\/github\.com\/gonzaresu-jp\/koinoyamai\.love\/issues\/[1-9]\d*$/;

  function show(id, on) {
    var el = document.getElementById(id);
    if (!el) return;
    if (on) el.removeAttribute("hidden");
    else el.setAttribute("hidden", "");
  }

  function clear(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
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

  function formatUpdated(iso) {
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
        var updated = formatUpdated(data.updatedAt);
        status.textContent = updated ? ("更新: " + updated) : "";
      }
    } catch (err) {
      setUnavailable(status);
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", load);
  else load();
})();
