"use strict";
/**
 * scripts/security/checks.js - 脆弱性・更新の監視判定ロジック
 *
 * 「管理者が偶然見つけないと気づけない」を解消するための機械判定。
 * 各チェックはネットワーク・apt・dpkg などの外部情報を取得し、
 * 結果を finding（指摘）の一覧として返す。判定ロジック自体は純関数に分離して
 * ユニットテストできるようにしている（scripts/ops/regression-test.js [9]）。
 *
 * 重要（設計方針）:
 *   - **fail-closed**: 判定できなかった項目は「正常」ではなく「監視失敗」として出す。
 *     監視が壊れていて気づかない状态的を作らない。
 *   - **通知の重複抑制は呼び出し側**（notify.js）で行う。ここでは
 *     「いま何が起きているか」だけを出す。
 *   - CVE ID などの詳細を外部公開する経路（scraper-status → 公開 status ページ）には
 *     流さない。公開するのはカテゴリと件数だけにする。
 */

const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

// ---------------------------------------------------------------------------
// 定数
// ---------------------------------------------------------------------------

// Node.js のサポート期限（メジャーバージョン → EOL 日）。
// 新しい LTS がリリースされたらここに追記すること（AGENTS.md §5.2）。
const NODE_EOL = {
  18: "2025-04-30",
  20: "2026-04-30",
  22: "2027-04-30",
  24: "2028-04-30",
  26: "2029-04-30",
};

const NODE_INDEX_URL = "https://nodejs.org/dist/index.json";
const PHP_CHANGELOG_URL = "https://www.php.net/ChangeLog-8.php";
// PHP の「upstream 8.3.x より新しい sections だけ」を判定する基準日。
// Ubuntu は upstream のバージョン文字列ではなく Debian リビジョンでバックポートするため、
// バージョン比較では判定できない（AGENTS.md §5.1）。
// 古い CVE（Ubuntu が遡及的に言及しないもの）を誤検出しないよう、公開日を基準に絞る。
const UBUNTU_CVE_API = "https://ubuntu.com/security/cves";
// PHP の判定対象パッケージ（php8.3-fpm の source 名）
const PHP_UBUNTU_TARGET_PACKAGE = "php8.3";
const PHP_CVE_WINDOW_DAYS = 365;

const SEVERITY_ORDER = { critical: 0, warning: 1, info: 2 };

// ---------------------------------------------------------------------------
// 純関数（テスト対象）
// ---------------------------------------------------------------------------

/** "v24.22.0" / "24.22.0" を [24,22,0] に分解。解釈できなければ null */
function parseVersion(v) {
  const m = String(v || "").trim().replace(/^v/, "").match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** バージョン比較: a<b → -1, a==b → 0, a>b → 1 */
function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

/**
 * nodejs.org/dist/index.json を解析する。
 * @returns {{releases: Array<{version,date,security,lts,ltsVersion}>}}
 */
function parseNodeIndex(raw) {
  const data = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!Array.isArray(data)) throw new Error("node index: 配列ではない");
  const releases = data
    .map((r) => ({
      version: String(r.version || ""),
      date: r.date || null,
      security: r.security === true,
      lts: r.lts === true ? r.lts : (typeof r.lts === "string" ? r.lts : false),
    }))
    .filter((r) => parseVersion(r.version));
  return { releases };
}

/**
 * php.net/ChangeLog-8.php を解析して 8.3.x のバージョンセクションを返す。
 * @returns {{"8.3.35": {version, date, cves: string[]}}}
 */
function parsePhpChangelog(html) {
  const s = String(html || "");
  const out = {};
  // <h3>Version 8.3.35</h3> で分割し、各セクションの CVE と公開日を拾う
  const parts = s.split(/<h3>Version 8\.3\.(\d+)<\/h3>/);
  for (let i = 1; i < parts.length; i += 2) {
    const patch = Number(parts[i]);
    if (!Number.isFinite(patch)) continue;
    const body = parts[i + 1].split(/<h3>Version /)[0];
    const dm = body.match(/datetime='([0-9]{4}-[0-9]{2}-[0-9]{2})'/);
    const cves = Array.from(new Set(body.match(/CVE-\d{4}-\d+/g) || [])).sort();
    out[`8.3.${patch}`] = {
      version: `8.3.${patch}`,
      date: dm ? dm[1] : null,
      cves,
    };
  }
  return out;
}

/**
 * `apt-get -s dist-upgrade` の出力を解析し、security pocket からの更新パッケージを返す。
 * 出力例: Inst ca-certificates [20260601~24.04.1] (20260816ubuntu0.24.04.1 Ubuntu:24.04/noble-security [all])
 * @returns {{security: string[], other: string[]}}
 */
function parseAptDistUpgrade(stdout) {
  const security = [];
  const other = [];
  const lines = String(stdout || "").split("\n");
  for (const line of lines) {
    const m = line.match(/^Inst\s+(\S+)\s+\[([^\]]*)\]\s+\(([^)]*)\)/);
    if (!m) continue;
    const pkg = m[1];
    const from = m[2];
    const to = m[3];
    if (/-security\b/.test(to)) security.push(`${pkg} (${from} → ${to})`);
    else other.push(`${pkg} (${from} → ${to})`);
  }
  return { security, other };
}

/**
 * `npm audit --json` の出力を解析する。
 *
 * 注意（fail-closed）: npm audit は「lockfile が無い」「レジストリに到達できない」
 * などの失敗時に **stdout に {"error":{...}} を含む JSON を出して exit 1** になる。
 * これを通常の監査結果として解析すると「脆弱性 0 件＝問題なし」＝**正常と誤判定**する。
 * `data.error` や `data.metadata` の欠落を検出して例外を投げる。
 *
 * @returns {{advisories: Array<{name, severity, direct, via: string[], range, fixAvailable}>}}
 */
function parseNpmAudit(raw) {
  const data = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!data || typeof data !== "object") throw new Error("npm audit: 出力の形式が不正");
  if (data.error) {
    const msg = (data.error && (data.error.summary || data.error.code || data.error.message)) || "不明なエラー";
    throw new Error(`npm audit がエラーを返しました: ${msg}`);
  }
  if (!data.metadata || typeof data.metadata !== "object") {
    throw new Error("npm audit: metadata が無い（監査が実行できていない）");
  }
  const vulns = data.vulnerabilities || {};
  const advisories = [];
  for (const [name, v] of Object.entries(vulns)) {
    if (!v || typeof v !== "object") continue;
    const via = [];
    for (const item of Array.isArray(v.via) ? v.via : []) {
      if (typeof item === "string") via.push(item);
      else if (item && item.url) via.push(item.url);
    }
    advisories.push({
      name,
      severity: v.severity || "info",
      direct: v.isDirect === true,
      via,
      range: v.range || "",
      fixAvailable: v.fixAvailable === true || (v.fixAvailable && v.fixAvailable.name) || false,
    });
  }
  advisories.sort((a, b) => {
    const s = (SEVERITY_ORDER[a.severity] ?? 3) - (SEVERITY_ORDER[b.severity] ?? 3);
    return s !== 0 ? s : a.name.localeCompare(b.name);
  });
  return { advisories };
}

/** Debian パッケージ版（例: 8.3.6-0ubuntu0.24.04.12）から upstream の 8.3.x を抜き出す */
function upstreamPhpBaseFromPackage(pkgVersion) {
  const m = String(pkgVersion || "").match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return `${m[1]}.${m[2]}.${m[3]}`;
}

// ---------------------------------------------------------------------------
// finding ヘルパー
// ---------------------------------------------------------------------------

function finding(key, severity, source, title, detail, extra) {
  return Object.assign({ key, severity, source, title, detail }, extra || {});
}

function sortFindings(list) {
  return list.slice().sort((a, b) => {
    const s = (SEVERITY_ORDER[a.severity] ?? 3) - (SEVERITY_ORDER[b.severity] ?? 3);
    if (s !== 0) return s;
    return String(a.key).localeCompare(String(b.key));
  });
}

// ---------------------------------------------------------------------------
// 外部コマンド / ネットワーク
// ---------------------------------------------------------------------------

function runCmd(cmd, args, opts) {
  const o = opts || {};
  return execFileSync(cmd, args, {
    encoding: "utf8",
    timeout: o.timeout || 60000,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    cwd: o.cwd,
  });
}

async function fetchText(url, timeoutMs, opts) {
  const o = opts || {};
  const retries = o.retries === undefined ? 3 : o.retries;
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      // _linear backoff: 2s, 5s, 10s...（php.net の CDN は時折 504 を返す）
      await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, attempt)));
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || 30000);
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: {
          "User-Agent": o.userAgent || "mai-push-security-watch (https://koinoyamai.love)",
          "Accept": "*/*",
        },
      });
      if (!res.ok) {
        lastErr = new Error(`HTTP ${res.status}`);
        continue; // リトライ
      }
      return await res.text();
    } catch (e) {
      lastErr = e;
    } finally {
      clearTimeout(timer);
    }
  }
  // 最終手段: fetch が全リトライ失敗した場合、curl にフォールバックする
  // （ubuntu.com は node fetch の TLS/HTTP2 を時折 503/504 で拒否するが、
  //   curl は安定して 200 を返す実測がある 2026-11-08）
  try {
    const { execFileSync } = require("child_process");
    const out = execFileSync("curl", [
      "-sS", "--fail", "--max-time", "30",
      "-H", "User-Agent: mai-push-security-watch (https://koinoyamai.love)",
      "-H", "Accept: */*",
      url,
    ], { encoding: "utf8", timeout: 35000 });
    if (out && out.length > 0) return out;
  } catch (e) {
    lastErr = e;
  }
  throw lastErr || new Error("fetch failed");
}

// ---------------------------------------------------------------------------
// チェック本体
// ---------------------------------------------------------------------------

/**
 * Node.js: セキュリティ修正を含む新しいリリースが出ていないか。
 * @param {object} opts { installedVersion, major }
 */
async function checkNode(opts) {
  const o = opts || {};
  const findings = [];
  let status = "ok";
  let summary = "";

  const installed = o.installedVersion || o.installedNodeVersion;
  const major = o.major || o.nodeMajor || (parseVersion(installed) || [])[0];
  if (!installed || !major) {
    return {
      source: "node", status: "error",
      summary: "Node.js の導入バージョンを特定できない",
      findings: [finding("node:unknown", "critical", "node", "Node.js のバージョンを特定できない", "監視対象が不明です")],
    };
  }

  // サポート期限切れチェック（表に無いメジャーは判定しない）
  const eol = NODE_EOL[major];
  let isEol = false;
  if (eol) {
    const today = new Date().toISOString().slice(0, 10);
    if (today > eol) {
      isEol = true;
      findings.push(finding(`node:eol:${major}`, "critical", "node",
        `Node.js ${major} 系はサポート期限切れ`,
        `サポート期限は ${eol} でした。対応版への更新が必要です。`));
    }
  }

  let index = null;
  try {
    const raw = await fetchText(NODE_INDEX_URL, 30000);
    index = parseNodeIndex(raw);
  } catch (e) {
    return {
      source: "node", status: "error",
      summary: "Node.js のリリース情報を取得できない",
      findings: [finding("node:fetch-failed", "critical", "node",
        "Node.js のリリース情報を取得できない",
        `nodejs.org への接続に失敗しました: ${e.message}`)],
    };
  }

  const sameMajor = index.releases.filter((r) => parseVersion(r.version)[0] === major);
  const newer = sameMajor.filter((r) => compareVersions(r.version, installed) > 0);
  if (newer.length) {
    const latest = newer[0];
    const hasSecurity = newer.some((r) => r.security);
    // key にバージョンを含める: 同じ key のままだと
    // 「新しいバージョンが Yacht ても『既知の指摘』として通知されなくなる（2026-10-21 レビュー）。
    findings.push(finding(`node:update:${major}:${latest.version}`, hasSecurity ? "critical" : "info", "node",
      hasSecurity
        ? `Node.js ${latest.version}（セキュリティ修正を含む）が利用可能`
        : `Node.js ${latest.version} が利用可能`,
      hasSecurity
        ? `導入中 ${installed} より新しいリリースにセキュリティ修正が含まれます。更新の検討が必要です。`
        : `導入中 ${installed} より新しい ${latest.version} が利用できます（セキュリティ修正の有無は未確認）。`));
    if (hasSecurity) status = "degraded";
  }

  const crit = findings.filter((f) => f.severity === "critical").length;
  const warn = findings.filter((f) => f.severity === "warning").length;
  if (isEol) {
    summary = "サポート期限切れ";
  } else if (crit) {
    summary = `要対応 ${crit} 件`;
  } else if (warn) {
    summary = `要対応 ${warn} 件`;
  } else {
    summary = newer.length ? "更新あり（要確認）" : "最新";
  }
  return { source: "node", status, summary, findings };
}

/**
 * Ubuntu の CVE トラッカー（per-CVE JSON）から「対象パッケージ × 対象リリース」の状態を取り出す。
 * JSON の packages は配列（{ name, statuses: [{ release_codename, status, description }] }）。
 * 見つからない場合は status=null（＝判定不能。呼び出し側は fail-closed に扱う）。
 */
function ubuntuTrackerStatus(json, packageName, codename) {
  const pkgs = json && Array.isArray(json.packages) ? json.packages : [];
  const pkg = pkgs.find((p) => p && p.name === packageName);
  if (!pkg) return { status: null, description: "" };
  const list = Array.isArray(pkg.statuses) ? pkg.statuses : [];
  const st = list.find((s) => s && s.release_codename === codename);
  if (!st) return { status: null, description: "" };
  return { status: st.status || null, description: st.description || "" };
}

/**
 * tracker の状態が「この環境（このリリース）には影響しない」を意味するか。
 * - not-affected : upstream に CVE はあるが、そのリリースの版には混入していない
 * - ignored ...  : 対象外（Ubuntu は Windows 専用を "ignored windows only" とする）
 * "needed" / "pending" / "deferred" / "released" / "needs-triage" は対象（要対応）。
 */
function isUbuntuNotAffected(status) {
  return /^(not-affected|ignored)\b/i.test(String(status || "").trim());
}

/** /etc/os-release の VERSION_CODENAME（noble 等）。取れなければ null。 */
function detectUbuntuCodename() {
  try {
    const txt = fs.readFileSync("/etc/os-release", "utf8");
    const m = txt.match(/^VERSION_CODENAME="?([A-Za-z]+)"?\s*$/m);
    return m ? m[1] : null;
  } catch (e) {
    return null;
  }
}

/** 1 CVE 分の tracker を取得する。取得できない/記載が無い場合は throw（呼び出し側で fail-closed）。 */
async function fetchUbuntuCveTracker(cve, opts) {
  const o = opts || {};
  const pkg = o.packageName || "php8.3";
  const url = `${UBUNTU_CVE_API}/${encodeURIComponent(cve)}.json`;
  const text = await fetchText(url, o.timeoutMs || 30000, { retries: 2 });
  const json = JSON.parse(text);
  const st = ubuntuTrackerStatus(json, pkg, o.codename);
  if (!st.status) throw new Error(`tracker に ${pkg}/${o.codename} の記載がありません`);
  return st;
}

/** tracker の結果（Promise.allSettled の配列）を「対象外」「要対応」に振り分ける（純関数）。 */
function splitPhpTrackerView(missing, lookups) {
  const actionable = [];
  const excluded = [];
  missing.forEach((cve, i) => {
    const r = lookups[i] || { status: "rejected", reason: new Error("tracker の結果がありません") };
    const info = r.status === "fulfilled"
      ? (r.value || {})
      : { status: null, error: (r.reason && r.reason.message) || "tracker 取得失敗" };
    const st = info.status ? String(info.status) : "";
    if (st && isUbuntuNotAffected(st)) excluded.push({ cve, status: st });
    else actionable.push({ cve, status: st, error: info.error });
  });
  return { actionable, excluded };
}

/**
 * PHP 8.3: upstream の CVE 修正のうち、Ubuntu がバックポートしていないものを検出。
 * Ubuntu は upstream のバージョン文字列を固定して Debian リビジョンでバックポートするため、
 * バージョン比較ではなく「CVE の集合の包含関係」で判定する。
 */
async function checkPhp(opts) {
  const o = opts || {};
  const findings = [];
  const pkg = o.packageName || "php8.3-fpm";
  const base = upstreamPhpBaseFromPackage(o.pkgVersion);
  if (!base) {
    return {
      source: "php", status: "error",
      summary: "PHP の導入バージョンを特定できない",
      findings: [finding("php:unknown", "critical", "php", "PHP のバージョンを特定できない", "dpkg の情報が取得できませんでした")],
    };
  }

  // Ubuntu 側が「修正済み」として言及している CVE
  let covered = new Set();
  const changelogPath = o.debianChangelog || `/usr/share/doc/${pkg}/changelog.Debian.gz`;
  try {
    const gz = fs.readFileSync(changelogPath);
    const text = zlib.gunzipSync(gz).toString("utf8");
    for (const c of text.match(/CVE-\d{4}-\d+/g) || []) covered.add(c);
  } catch (e) {
    return {
      source: "php", status: "error",
      summary: "PHP の Debian changelog を読めない",
      findings: [finding("php:changelog-unreadable", "critical", "php",
        "PHP の Debian changelog を読めない",
        `${changelogPath} を展開できませんでした: ${e.message}`)],
    };
  }
  // Ubuntu 側の changelog に CVE が 1 件も無いのは「ファイルが空/形式変化」の疑いがある。
  // そのまま比較すると未バックポートを大量に誤検出するので fail-closed にする。
  if (covered.size === 0) {
    return {
      source: "php", status: "error",
      summary: "PHP の Debian changelog に CVE 記載が無い",
      findings: [finding("php:changelog-empty", "critical", "php",
        "PHP の Debian changelog に CVE 記載が無い",
        `${changelogPath} から CVE を 1 件も取得できませんでした（空・形式変化の疑い）`)],
    };
  }

  let upstream;
  try {
    // 回帰テストでは o.changelogHtml に HTML を渡すと php.net へのアクセスを省略できる
    // （テストをネットワーク非依存にするため。実運用では渡さない）。
    const html = o.changelogHtml !== undefined ? o.changelogHtml : await fetchText(PHP_CHANGELOG_URL, 60000);
    upstream = parsePhpChangelog(html);
  } catch (e) {
    return {
      source: "php", status: "error",
      summary: "PHP の upstream 変更履歴を取得できない",
      findings: [finding("php:fetch-failed", "critical", "php",
        "PHP の upstream 変更履歴を取得できない",
        `php.net への接続に失敗しました: ${e.message}`)],
    };
  }
  // 取得はできたが解析結果が空 = ページ構造の変化。0 件「対応済み」は偽陰性になるので fail-closed。
  if (Object.keys(upstream).length === 0) {
    return {
      source: "php", status: "error",
      summary: "PHP の upstream 変更履歴を解析できない",
      findings: [finding("php:parse-empty", "critical", "php",
        "PHP の upstream 変更履歴を解析できない",
        "php.net の ChangeLog から 8.3.x のセクションを 1 件も取得できませんでした（ページ構造の変化の疑い）")],
    };
  }

  const today = new Date();
  const windowMs = PHP_CVE_WINDOW_DAYS * 24 * 3600 * 1000;
  const needed = new Map(); // CVE → {version, date}
  for (const info of Object.values(upstream)) {
    if (compareVersions(info.version, base) <= 0) continue; // base より古いものは含む
    if (!info.date) continue;
    const age = today.getTime() - Date.parse(`${info.date}T00:00:00Z`);
    if (age > windowMs) continue; // 古い CVE は Ubuntu が言及しないものを含む
    for (const c of info.cves) if (!needed.has(c)) needed.set(c, info);
  }

  const missing = Array.from(needed.keys()).filter((c) => !covered.has(c)).sort();

  // sury（packages.sury.org）パッケージは upstream のバージョン文字列そのままで配布される。
  // 判定はバージョン比較で完結し（base 以上は needed に入らない）、Ubuntu tracker は無関係。
  // tracker を引くと 404/504 のノイズが detail を埋めるだけなので引かない。
  const isSury = /debsuryorg/.test(String(o.pkgVersion || ""));
  if (isSury) {
    const findingsSury = Array.from(needed.keys()).filter((c) => !covered.has(c)).sort()
      .map((cve) => {
        const info = needed.get(cve);
        return finding(`php:${cve}`, "critical", "php",
          `PHP 8.3: ${cve} が未適用`,
          `upstream ${info.version}（${info.date || "日付不明"}）で修正。導入中は ${base}（sury）。` +
          "sury リポジトリの更新で解消します。");
      });
    return {
      source: "php",
      status: findingsSury.length ? "degraded" : "ok",
      summary: findingsSury.length ? `要対応 ${findingsSury.length} 件` : "対応済み",
      findings: findingsSury,
    };
  }

  // upstream の changelog に CVE がある = この環境に影響する、とは限らない。
  // （Windows 専用の不具合や、noble の 8.3.6 には混入していない不具合がある。）
  // Ubuntu の CVE トラッカーで「対象外」と判定されたものは info に落とし、
  // 取得できなかったものは従来どおり critical に倒す（fail-closed）。
  const codename = o.ubuntuCodename || detectUbuntuCodename();
  const trackerStatus = o.trackerStatus || ((cve) => fetchUbuntuCveTracker(cve, {
    packageName: PHP_UBUNTU_TARGET_PACKAGE, codename, timeoutMs: o.trackerTimeoutMs,
  }));

  // tracker は CVE ごとに独立なので並列に引く（ubuntu.com は応答が遅いことがあり、
  // 直列だとタイムアウトが積み上がる）。1 件失敗しても他は活かす。
  const lookups = await Promise.allSettled(missing.map((cve) => trackerStatus(cve)));
  const { actionable, excluded } = splitPhpTrackerView(missing, lookups);

  for (const { cve, status } of excluded) {
    const info = needed.get(cve);
    findings.push(finding(`php:${cve}`, "info", "php",
      `PHP 8.3: ${cve} は Ubuntu ${codename || ""} では対象外`,
      `upstream ${info.version}（${info.date || "日付不明"}）に CVE があるが、Ubuntu tracker は "${status}" と判定しています（この環境には影響しません）。`));
  }
  for (const { cve, status, error } of actionable) {
    const info = needed.get(cve);
    const note = status
      ? `Ubuntu tracker（${codename}）: ${status}`
      : error
        ? `Ubuntu tracker を確認できませんでした（${error}）`
        : `Ubuntu tracker に ${PHP_UBUNTU_TARGET_PACKAGE}/${codename} の記載がありません`;
    findings.push(finding(`php:${cve}`, "critical", "php",
      `PHP 8.3: ${cve} が未適用`,
      `upstream ${info.version}（${info.date || "日付不明"}）で修正。Ubuntu 側の changelog に未収録です。${note}`));
  }

  const missingCount = actionable.length;
  const status = missingCount ? "degraded" : "ok";
  const excludedNote = excluded.length ? `（対象外 ${excluded.length} 件）` : "";
  const summary = missingCount
    ? `要対応 ${missingCount} 件${excludedNote}`
    : `対応済み${excludedNote}`;
  return { source: "php", status, summary, findings };
}

/**
 * npm advisory の識別子（finding の key の一部）。
 *   via（advisory URL・経由パッケージ名）に含まれる GHSA ID を**すべて**取り出し、重複を除いて並べる。
 *   - URL の末尾 1 区切りだけを見る方式は、末尾スラッシュ・クエリ・フラグメント付きの URL で取りこぼし、
 *     同じパッケージに advisory が増えても 1 件目しか key に入らず「新規」として通知されなかった
 *   - GHSA が無い（経由パッケージ名だけ）なら従来どおり先頭の via、それも無ければ深刻度
 */
const GHSA_RE = /GHSA(?:-[0-9a-z]{4}){3}/gi;
function npmAdvisoryId(a) {
  const via = Array.isArray(a && a.via) ? a.via : [];
  const ids = [...new Set(via.flatMap((u) => String(u).match(GHSA_RE) || []).map((x) => "GHSA" + x.slice(4).toLowerCase()))].sort();
  if (ids.length) return ids.join("+");
  return via[0] || (a && a.severity) || "unknown";
}

/**
 * npm 依存: npm audit で新しい advisory が出ていないか。
 * baseline（前回の検出集合）との差分を呼び出し側で判定する。
 */
async function checkNpmAudit(opts) {
  const o = opts || {};
  const cwd = o.cwd || process.cwd();
  // npm も node と同じ.Version を使う（cron の PATH は /usr/bin/npm = npm 9 / Node 18 EOL を掴む。
  // AGENTS.md §5 の「PATH 依存は禁」に従う）
  const npmBin = o.npmBin || "npm";
  let raw;
  try {
    raw = runCmd(npmBin, ["audit", "--json"], { cwd, timeout: 180000 });
  } catch (e) {
    // npm audit は脆弱性が見つかると exit code != 0 で終了する（出力は stdout にある）。
    // ただし「lockfile 不在」「レジストリ到達不可」のときも stdout に {"error":...} が出るため、
    // ここでは「stdout が取れなければ実行失敗」とし、JSON の解釈は parseNpmAudit 側に任せる
    // （parseNpmAudit が error JSON を検出して throw する）。
    if (e.stdout && String(e.stdout).trim()) {
      raw = e.stdout;
    } else {
      return {
        source: "npm", status: "error",
        summary: "npm audit を実行できない",
        findings: [finding("npm:audit-failed", "critical", "npm",
          "npm audit を実行できない",
          `npm audit が失敗しました: ${e.message}`)],
      };
    }
  }
  let parsed;
  try {
    parsed = parseNpmAudit(raw);
  } catch (e) {
    return {
      source: "npm", status: "error",
      summary: "npm audit の結果を解釈できない",
      findings: [finding("npm:audit-parse-failed", "critical", "npm",
        "npm audit の結果を解釈できない",
        String(e && e.message ? e.message : e))],
    };
  }
  const findings = parsed.advisories.map((a) => {
    // key に advisory 識別子を含める: 同じパッケージでも別の advisory が出たら別で通知する
    const id = npmAdvisoryId(a);
    return finding(
      `npm:${a.name}:${id}`,
      // 深刻度のマッピング。npm の high を全部 critical 扱いすると
      // 間接依存（puppeteer/firebase 系）で件数だけ増えて alert fatigue になる。
      // critical のみ重大、high は警告、それ以外は情報（通知対象外）。
      a.severity === "critical" ? "critical" : (a.severity === "high" ? "warning" : "info"),
      "npm",
      `npm 依存: ${a.name} に ${a.severity} の脆弱性`,
      `${a.direct ? "直接依存" : "間接依存"} / 影響範囲 ${a.range || "?"} / 修正: ${a.fixAvailable ? "可能" : "要手動対応"}`
      + (a.via.length ? `\n  ${a.via.join("\n  ")}` : ""),
      { advisoryUrls: a.via }
    );
  });
  const status = findings.some((f) => f.severity === "critical" || f.severity === "warning") ? "degraded" : "ok";
  const summary = parsed.advisories.length ? `要対応 ${parsed.advisories.length} 件` : "問題なし";
  return { source: "npm", status, summary, findings };
}

/**
 * OS パッケージ: security pocket の未適用更新がないか。
 */
async function checkOsPackages(opts) {
  const o = opts || {};
  let stdout;
  try {
    stdout = runCmd("apt-get", ["-s", "dist-upgrade"], { timeout: 120000 });
  } catch (e) {
    if (!e.stdout) {
      return {
        source: "os", status: "error",
        summary: "OS パッケージ Updates を確認できない",
        findings: [finding("os:apt-failed", "critical", "os",
          "OS パッケージ更新を確認できない", `apt-get が失敗しました: ${e.message}`)],
      };
    }
    stdout = e.stdout;
  }
  const parsed = parseAptDistUpgrade(stdout);
  const findings = [];
  if (parsed.security.length) {
    // key をパッケージ単位にして、集合が変わったときに「新規」として通知できるようにする
    for (const entry of parsed.security) {
      const pkg = entry.split(" ")[0];
      findings.push(finding(`os:security:${pkg}`, "warning", "os",
        `OS セキュリティ更新が未適用: ${pkg}`,
        `更新が security pocket から配信されています: ${entry}`,
        { packages: [entry] }));
    }
  }
  const status = parsed.security.length ? "degraded" : "ok";
  const summary = parsed.security.length ? `未適用 ${parsed.security.length} 件` : "最新";
  return { source: "os", status, summary, findings };
}

// ---------------------------------------------------------------------------
// 実行
// ---------------------------------------------------------------------------

/**
 * 全チェックを実行する。
 * @param {object} opts { installedNodeVersion, nodeMajor, pkgVersion, repoRoot, phpPackage }
 */
async function runAllChecks(opts) {
  const o = opts || {};
  const results = [];
  for (const fn of [checkNode, checkPhp, checkNpmAudit, checkOsPackages]) {
    try {
      results.push(await fn(o));
    } catch (e) {
      // 想定外の例外も「監視失敗」として出す（fail-closed）
      results.push({
        source: fn.name.replace(/^check/, ""),
        status: "error",
        summary: "監視項目で想定外の例外が発生した",
        findings: [finding(`${fn.name}:exception`, "critical", fn.name.replace(/^check/, ""),
          "監視項目で想定外の例外が発生した", String(e && e.message ? e.message : e))],
      });
    }
  }
  return results;
}

/** 公開 status ページに出す要約（詳細を漏らさない） */
function publicSummary(results) {
  const cat = { node: "Node.js", php: "PHP", npm: "npm依存", os: "OS" };
  const parts = results.map((r) => {
    const n = r.findings.filter((f) => f.severity === "critical" || f.severity === "warning").length;
    return `${cat[r.source] || r.source}: ${n > 0 ? `要対応 ${n}件` : "正常"}`;
  });
  const total = results.reduce((sum, r) =>
    sum + r.findings.filter((f) => f.severity === "critical" || f.severity === "warning").length, 0);
  // 公開ページを見るユーザーには「詳細を誰がどう確認するか」は公開できないため、
  // 運用ログへの誘導は書かない（詳細は Discord と管理者のみ）。
  return total > 0
    ? `要対応 ${total} 件（${parts.join(" / ")}）※詳細は管理者が確認しています`
    : `すべて正常（${parts.join(" / ")}）`;
}

module.exports = {
  NODE_EOL,
  PHP_CVE_WINDOW_DAYS,
  parseVersion,
  compareVersions,
  parseNodeIndex,
  parsePhpChangelog,
  parseAptDistUpgrade,
  parseNpmAudit,
  upstreamPhpBaseFromPackage,
  sortFindings,
  finding,
  ubuntuTrackerStatus,
  isUbuntuNotAffected,
  splitPhpTrackerView,
  detectUbuntuCodename,
  fetchUbuntuCveTracker,
  checkNode,
  checkPhp,
  checkNpmAudit,
  npmAdvisoryId,
  checkOsPackages,
  runAllChecks,
  publicSummary,
  runCmd,
  fetchText,
};
