#!/usr/bin/env bash
# scripts/deploy/npm-deploy.sh - node_modules を package-lock.json に同期する（依存更新の本番反映）
#
# なぜ必要か（2026-10-21 実測）:
#   `git pull` で package-lock.json だけ更新しても **node_modules は更新されない**。
#   その状態で:
#     - 本番は古い（脆弱な）依存で動き続ける
#     - 一方 `npm audit` は **lockfile 基準**で判定するため、
#       security-watch が「critical 解消」と報告してしまう（偽の安全感）
#   つまり「lockfile と node_modules の乖離」自体が検出されなければsilent に壊れる。
#
# 手順:
#   1. lockfile と node_modules の乖離を検出（全パッケージ比較）
#   2. 乖離があれば **pm2 jlist で実際に online のアプリだけ** を停止してから `npm install`
#      （ネイティブ実ファイルを差し替えるため、実行中のプロセスはクラッシュしうる。AGENTS.md §5。
#       2027-01-01 実測: `pm2 pid` 判定は停止中の mai-push-worker-test を除外できず起動してしまったため
#       `pm2 jlist` の status==="online" で厳密に絞り込む）
#   3. 検証（lockfile と node_modules の一致・主要モジュールのロード）
#      ※ npm install 後も乖離が残る場合（node_modules/.package-lock.json と実ファイルの食い違い。
#        2027-01-01 実測: parse5/semver）、drift 出力から得た node_modules/ 配下の安全なディレクトリだけを
#        削除して npm install を 1 回だけ再試行し、再検証する。残存時は失敗終了（fail-closed）。
#   4. 手順 2 で停止したアプリだけ pm2 で再起動（新しい interpreter で）
#   5. 失敗時は lockfile を install 前の内容に戻して `npm install` し直して復旧
#      ※ 戻す先は「このスクリプトを起動した時点の lockfile」。auto-deploy から merge 直後に呼ばれた場合、
#        それは**新しいコミットの lockfile**なので、ここでの再 install では旧依存に戻らない。
#        そのため auto-deploy は NPM_DEPLOY_CALLER_ROLLBACK=1 を付けて呼び、失敗時は lockfile の
#        ファイルだけ戻して終了する（旧コミットへの reset と旧 lockfile での再同期は auto-deploy が行う）。
#
# `npm ci` ではなく `npm install` をを使う理由:
#   `npm ci` は node_modules を全削除してから再取得するため、レジストリ障害時に
#   本番が依存ごと無くなる。`npm install` は必要な差分だけ更新する。
#
# 使い方:
#   bash scripts/deploy/npm-deploy.sh                 # dry-run（検査のみ）
#   bash scripts/deploy/npm-deploy.sh --apply         # 適用
#   ROOT=/path/to/tree bash scripts/deploy/npm-deploy.sh --apply   # 対象ツリーを指定
set -euo pipefail

ROOT="${ROOT:-/var/www/html/koinoyamai.love}"
NODE_BIN="${NODE_BIN:-/home/yuzuki/.nvm/versions/node/v24.22.3/bin/node}"
NPM_BIN="$(dirname "$NODE_BIN")/npm"
APPLY=0
[[ "${1:-}" == "--apply" ]] && APPLY=1
# 1 のとき: 失敗時の依存の巻き戻しは呼び出し側（auto-deploy.sh）が行う（上の「手順 5」の注記）
CALLER_ROLLBACK="${NPM_DEPLOY_CALLER_ROLLBACK:-0}"
LOCK_BACKUP=""

# 乖離判定は scripts/deploy/check-node-modules-drift.js（全パッケージ比較）に委譲する。
# 2026-10-24 実測: 以前は監視対象が固定 9 個だったため、body-parser 2.3.0→2.4.0 /
# 入れ子 undici 6.28.1→6.29.1 / qs 6.16.0→6.16.1 の更新を「乖離なし」と誤判定し、
# install をスキップした（lockfile だけ新しく実体は脆弱なまま＝偽の安全感）。
# ヘルパは「このスクリプトの隣」から解決する（cwd は $ROOT のままなので lockfile は $ROOT を読む）。
# $ROOT 相対にすると、pull 前のツリーで MODULE_NOT_FOUND のスタックトレースになり
# 「lockfile が読めない」と誤読される（2026-10-24 レビュー指摘）。
DRIFT_CHECK="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/check-node-modules-drift.js"

cd "$ROOT" || { echo "error: $ROOT に移動できません" >&2; exit 1; }
[ -x "$NODE_BIN" ] || { echo "error: node が見つかりません: $NODE_BIN" >&2; exit 1; }
[ -f package-lock.json ] || { echo "error: package-lock.json がありません" >&2; exit 1; }
[ -f "$DRIFT_CHECK" ] || { echo "error: 乖離チェックのヘルパが見つかりません: $DRIFT_CHECK" >&2; exit 1; }

echo "=== node_modules の同期（$ROOT） ==="

# --- 1. 乖離検出（全パッケージ） ---
# exit 0=乖離なし / 10=乖離あり / 1=判定不能。判定不能は「正常」に倒さない（fail-closed）。
DIFF_OUT=""
set +e
DIFF_OUT="$("$NODE_BIN" "$DRIFT_CHECK")"
DRIFT_RC=$?
set -e
if [ "$DRIFT_RC" -ne 0 ] && [ "$DRIFT_RC" -ne 10 ]; then
  echo "[NG] 乖離チェック自体に失敗しました（lockfile を読めない等）。install も再起動も行いません。" >&2
  exit 1
fi

if [ -z "$DIFF_OUT" ]; then
  echo "✓ 乖離なし（node_modules は package-lock.json と一致）"
  if [ "$APPLY" -eq 0 ]; then
    echo "--- dry-run: 何もしません ---"
    exit 0
  fi
  echo "適用指定ですが更新不要のため終了します"
  exit 0
fi

echo "乖離を検出:"
echo "$DIFF_OUT" | sed 's/^/  /'

if [ "$APPLY" -eq 0 ]; then
  echo "--- dry-run: 適用後の手順 ---"
  echo "  1. pm2 停止（このツリーの online プロセスのみ）"
  echo "  2. PATH=$NODE_BIN npm install"
  echo "  3. 乖離の再検証（残存時は該当ディレクトリのみ削除して 1 回再試行）と主要モジュールのロード確認"
  echo "  4. pm2 再起動（手順 1 で停止したもののみ）"
  exit 0
fi

# 停止前に登録する。停止ループ自身の失敗・中断でも復旧を保証する。
restore_pm2() {
  local st=$?
  if [ -n "${STOPPED:-}" ]; then
    echo "==> 復旧: 停止していたアプリを再起動します（exit=$st）" >&2
    for app in $STOPPED; do
      pm2 start ecosystem.config.js --only "$app" --update-env >/dev/null 2>&1 || true
    done
    pm2 save >/dev/null 2>&1 || true
    STOPPED=""
  fi
  if [ -n "${LOCK_BACKUP:-}" ]; then
    # 失敗時に npm install が書き換えた lockfile を元に戻し、ツリーをきれいにしておく
    # （git reset --hard で戻す前提でも、未コミットの変更として「配置後に変わった」と誤認させないため）
    if [ "$st" -ne 0 ] && [ -f "$LOCK_BACKUP" ] && ! cmp -s "$LOCK_BACKUP" package-lock.json; then
      (umask 002; cp -p "$LOCK_BACKUP" package-lock.json) 2>/dev/null \
        || echo "[WARN] package-lock.json を install 前の内容に戻せませんでした" >&2
    fi
    rm -f "$LOCK_BACKUP"
  fi
  exit "$st"
}
trap restore_pm2 EXIT

# --- 2. pm2 を停止（実際に online のアプリのみ） ---
# 2027-01-01 実測: `pm2 pid` は停止中アプリ（mai-push-worker-test）を除外できず stop→start で起動してしまった。
# pm2 jlist の JSON から status === "online" のアプリだけを抽出する（先頭に警告行が出る場合に対応）。
PM2_JLIST=""
if ! PM2_JLIST="$(pm2 jlist 2>/dev/null)"; then
  echo "[NG] pm2 jlist の取得に失敗しました（稼働中プロセスを判定できないため中止）" >&2
  exit 1
fi

APPS=""
if ! APPS="$(printf '%s' "$PM2_JLIST" | "$NODE_BIN" -e '
const fs = require("fs");
const path = require("path");
const eco = require("./ecosystem.config.js");
const raw = fs.readFileSync(0, "utf8");
const start = raw.indexOf("[");
const end = raw.lastIndexOf("]");
if (start < 0 || end < start) {
  console.error("pm2 jlist の出力から JSON 配列を取得できません");
  process.exit(1);
}
let list;
try {
  list = JSON.parse(raw.slice(start, end + 1));
} catch (e) {
  console.error("pm2 jlist の JSON 解釈に失敗:", e.message);
  process.exit(1);
}
if (!Array.isArray(list)) {
  console.error("pm2 jlist が配列ではありません");
  process.exit(1);
}
const norm = (p) => {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
};
const here = norm(process.cwd());
const onlineNames = new Set(
  list
    .filter((p) => p && typeof p.name === "string" && p.pm2_env && p.pm2_env.status === "online")
    .map((p) => p.name)
);
const targets = (eco.apps || [])
  .filter((a) => a && typeof a.name === "string" && a.cwd && norm(a.cwd) === here)
  .map((a) => a.name)
  .filter((name) => onlineNames.has(name));
console.log(targets.join(" "));
')"; then
  echo "[NG] pm2 の稼働状態判定に失敗しました（install も再起動も行いません）" >&2
  exit 1
fi

echo "==> 停止対象（online のみ）: ${APPS:-（なし）}"
STOPPED=""
for app in $APPS; do
  echo "  stop $app"
  if pm2 stop "$app" >/dev/null 2>&1; then
    STOPPED="$STOPPED $app"
  else
    echo "[NG] pm2 stop $app に失敗しました" >&2
    exit 1
  fi
done

handle_npm_install_failure() {
  echo "[NG] npm install に失敗しました" >&2
  if [ "$CALLER_ROLLBACK" = "1" ]; then
    # 戻す先（install 前の lockfile）は失敗した新しい lockfile そのもの。再 install しても旧依存には戻らないので、
    # lockfile のファイルだけ戻して（EXIT の trap）呼び出し側の巻き戻しに任せる
    echo "==> 呼び出し側が旧コミット・旧 lockfile へ巻き戻します（再起動は EXIT の trap が行います）" >&2
    exit 1
  fi
  echo "==> 復旧: lockfile を戻して再インストールします（再起動は EXIT の trap が行います）" >&2
  (umask 002; cp -p "$LOCK_BACKUP" package-lock.json) 2>/dev/null || true
  npm install >/dev/null 2>&1 || true
  exit 1
}

# --- 3. npm install ---
echo "==> npm install（Node $(basename "$(dirname "$NODE_BIN")")）"
export PATH="$(dirname "$NODE_BIN"):$PATH"
LOCK_BACKUP="$(mktemp)"
cp -p package-lock.json "$LOCK_BACKUP"
if ! npm install 2>&1 | tail -5; then
  handle_npm_install_failure
fi

# --- 4. 検証（残存乖離があれば 1 回だけ自己修復して再試行） ---
echo "==> 乖離の再検証（全パッケージ）"
DIFF2=""
set +e
DIFF2="$("$NODE_BIN" "$DRIFT_CHECK")"
DRIFT2_RC=$?
set -e

if [ "$DRIFT2_RC" -eq 10 ] && [ -n "$DIFF2" ]; then
  echo "==> npm install 後も乖離が残存。該当パッケージディレクトリのみ削除して 1 回だけ再試行します:"
  echo "$DIFF2" | sed 's/^/  /'
  # 2027-01-01 実測: node_modules/.package-lock.json（隠しロック）は新版を記録しているのに
  # 実ファイルが旧版のまま残るケース（parse5/semver）では、npm install が更新をスキップする。
  # drift 出力から得た名前のみを node_modules/ 配下に厳密制限して削除し、1 回だけ再 install する。
  CLEANED_COUNT=0
  if ! CLEANED_COUNT="$(printf '%s\n' "$DIFF2" | "$NODE_BIN" -e '
const fs = require("fs");
const path = require("path");

const raw = fs.readFileSync(0, "utf8");
const nmDir = path.resolve(process.cwd(), "node_modules");
if (!fs.existsSync(nmDir) || !fs.statSync(nmDir).isDirectory()) {
  console.error("[NG] node_modules ディレクトリが存在しません");
  process.exit(1);
}
const nmReal = fs.realpathSync(nmDir);

// npm パッケージの相対パス（top-level / scoped / nested node_modules）のみ許可。
// 空文字・絶対パス・.. / . ・隠しディレクトリ（.bin 等）・バックスラッシュ・空白をすべて弾く。
const pkgPathRe = /^(?:(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*)(?:\/node_modules\/(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

const seen = new Set();
const targets = [];

for (const rawLine of raw.split(/\r?\n/)) {
  const line = rawLine.trim();
  if (!line || line.startsWith("... ")) continue;
  const sepIdx = line.indexOf(": lock=");
  if (sepIdx <= 0) {
    console.error(`[WARN] 乖離行を解釈できないためスキップ: ${line}`);
    continue;
  }
  const pkg = line.slice(0, sepIdx);
  if (!pkg || pkg.startsWith("/") || pkg.includes("\\") || pkg.includes("\0") || !pkgPathRe.test(pkg)) {
    console.error(`[WARN] 安全でないパッケージ名を拒否: ${pkg}`);
    continue;
  }
  const segs = pkg.split("/");
  if (segs.some((s) => !s || s === "." || s === ".." || s.startsWith("."))) {
    console.error(`[WARN] 安全でないパスセグメントを拒否: ${pkg}`);
    continue;
  }
  const full = path.resolve(nmDir, pkg);
  if (full === nmDir || !full.startsWith(nmDir + path.sep)) {
    console.error(`[WARN] node_modules 配下外のパスを拒否: ${pkg}`);
    continue;
  }
  if (seen.has(full)) continue;
  seen.add(full);
  targets.push({ pkg, full });
}

let removed = 0;
for (const { pkg, full } of targets) {
  let exists = false;
  try {
    fs.lstatSync(full);
    exists = true;
  } catch (e) {
    if (e.code !== "ENOENT") {
      console.error(`[WARN] 状態確認に失敗したためスキップ (${pkg}): ${e.message}`);
      continue;
    }
  }
  if (!exists) continue;
  const parentReal = fs.realpathSync(path.dirname(full));
  if (parentReal !== nmReal && !parentReal.startsWith(nmReal + path.sep)) {
    console.error(`[WARN] 親ディレクトリが node_modules 外を指すため拒否: ${pkg}`);
    continue;
  }
  console.error(`  remove node_modules/${pkg}`);
  fs.rmSync(full, { recursive: true, force: true });
  removed++;
}
console.log(String(removed));
')"; then
    echo "[NG] 自己修復用のディレクトリ削除に失敗しました" >&2
    exit 1
  fi

  if [ "${CLEANED_COUNT:-0}" -gt 0 ]; then
    echo "==> npm install 再試行（1 回のみ / 削除 ${CLEANED_COUNT} 件）"
    if ! npm install 2>&1 | tail -5; then
      handle_npm_install_failure
    fi
    echo "==> 乖離の再検証（再試行後）"
    DIFF2=""
    set +e
    DIFF2="$("$NODE_BIN" "$DRIFT_CHECK")"
    DRIFT2_RC=$?
    set -e
  else
    echo "[NG] 削除可能な乖離パッケージディレクトリが無いため再試行を中止します" >&2
  fi
fi

if [ "$DRIFT2_RC" -ne 0 ]; then
  echo "[NG] 更新後も乖離が残っています（または判定不能）:" >&2
  [ -n "$DIFF2" ] && echo "$DIFF2" | sed 's/^/  /' >&2
  exit 1
fi
echo "  ✓ node_modules は package-lock.json と一致"

echo "==> 主要モジュールのロード確認"
# firebase-admin v14 は名前空間 API（admin.messaging）を廃止している。
# ここを旧 API のままにしておくと、更新完了後に必ず exit 1 になる
# （2026-10-23 実測: 本番が停止したまま再起動されなかった）。
# puppeteer は v25 が ESM のみなので、require できる＝Node の版が仕様を満たす確認を兼ねる。
"$NODE_BIN" -e '
const sc = require("./services/sqlite-compat"); if (sc.DRIVER !== "node:sqlite") throw new Error("node:sqlite なし"); require("bcrypt");
const sw = require("@simplewebauthn/server"); if (typeof sw.generateRegistrationOptions !== "function" || typeof sw.verifyAuthenticationResponse !== "function") throw new Error("@simplewebauthn/server API なし");
const s = require("sharp"); if (!s.versions.vips) throw new Error("sharp vips なし");
const fa = require("firebase-admin/app");
if (typeof fa.initializeApp !== "function") throw new Error("firebase-admin/app.initializeApp なし");
if (typeof fa.getApps !== "function") throw new Error("firebase-admin/app.getApps なし");
if (typeof fa.cert !== "function") throw new Error("firebase-admin/app.cert なし");
const fm = require("firebase-admin/messaging");
if (typeof fm.getMessaging !== "function") throw new Error("firebase-admin/messaging.getMessaging なし");
const p = require("puppeteer"); if (typeof p.launch !== "function") throw new Error("puppeteer.launch なし");
console.log("  ✓ node:sqlite / bcrypt / @simplewebauthn/server / sharp / firebase-admin(app+messaging) / puppeteer");
' || { echo "[NG] モジュールのロードに失敗しました" >&2; exit 1; }

# --- 5. 再起動 ---
echo "==> 再起動"
if [ -n "$STOPPED" ]; then
  for app in $STOPPED; do
    pm2 start ecosystem.config.js --only "$app" --update-env >/dev/null 2>&1
    echo "  start $app"
  done
  pm2 save >/dev/null 2>&1 || true
  STOPPED=""   # 再起動済み。trap に二重起動させない
else
  echo "  （再起動対象なし）"
fi

echo "=== 完了 ==="
