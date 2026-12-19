#!/usr/bin/env bash
# migrate-node-patch.sh — pm2 アプリを Node のパッチ版へ移行する
#
# 用途:
#   Node のパッチ版（例: v24.22.0 → v24.22.3）へ全 pm2 アプリを移行する。
#   セキュリティリリース（LTS の security release）が出たときに使う。
#
# 使い方:
#   bash scripts/deploy/migrate-node-patch.sh --from v24.22.0 --to v24.22.3            # dry-run
#   bash scripts/deploy/migrate-node-patch.sh --from v24.22.0 --to v24.22.3 --apply
#
# 前提（これを満たさないと「新版に写了一瞬で旧版に戻る」事故になる）:
#   1. `nvm install <to>` で新しい Node を入手済みであること
#   2. **当リポジトリの interpreter は --to に更新済みであること**
#      （ecosystem.config.js / .nvmrc / scripts の NODE_BIN / systemd unit）
#   3. pm2 デーモンも新しい Node で起動すること（systemd pm2-yuzuki.service の PATH）
#      ※ cluster モードでは interpreter が無視されデーモンの Node で動くため、
#        環境変数 exec_mode: 'fork' が必須（AGENTS.md §5）
#
# 手順（1本ずつ・失敗したらそのアプリだけ旧版へ戻す）:
#   1. pm2 delete <name>
#   2. 起動（本リポジトリの4本は ecosystem.config.js --only、他5本は直接 start）
#   3. 検証: /proc/<pid>/exe が新しい Node を指すこと + ポートが応答すること
#   4. 全件通ったら `pm2 save`（reboot 後の pm2 resurrect 用。忘れると旧版で復活する）
#
# 安全性:
#   - 冪等: 既に新しい Node で動いているアプリはスキップする
#   - 1本でも失敗したら、そのアプリだけ旧 interpreter に戻す（他は新版のまま）
#   - 定義のバックアップを /var/lib/mai-push/backups/ に残す
set -euo pipefail

FROM="v24.22.0"
TO="v24.22.3"
APPLY=0

# 引数解析（--from X / --to X / --apply）
while [ $# -gt 0 ]; do
  case "$1" in
    --from) FROM="${2:-}"; shift 2 ;;
    --to)   TO="${2:-}"; shift 2 ;;
    --apply) APPLY=1; shift ;;
    *) echo "error: 不明な引数: $1" >&2; exit 1 ;;
  esac
done
[ -n "$FROM" ] && [ -n "$TO" ] || { echo "error: --from / --to には値を指定してください" >&2; exit 1; }

NODE_BASE="$HOME/.nvm/versions/node"
OLD_NODE="${NODE_BASE}/${FROM}/bin/node"
NEW_NODE="${NODE_BASE}/${TO}/bin/node"
NEW_NPM="${NODE_BASE}/${TO}/bin/npm"
OLD_NPM="${NODE_BASE}/${FROM}/bin/npm"
BACKUP_DIR="/var/lib/mai-push/backups"

PROD_DIR="/var/www/html/koinoyamai.love"
STG_DIR="${STG_DIR:-/home/yuzuki/koinoyamai.love-test}"

echo "=== Node パッチ版移行: ${FROM} → ${TO} ==="
echo "  旧: $OLD_NODE"
echo "  新: $NEW_NODE"
[ -x "$NEW_NODE" ] || { echo "error: $NEW_NODE が見つかりません（nvm install ${TO} を先に実行）" >&2; exit 1; }

# --- 対象アプリ ---
# 形式: name | 種別 | script | cwd | port
#   種別 eco: ecosystem.config.js から起動（--only）
#           plain: 直接 start（--interpreter を明示）
#           npm:   npm run serve を起動（interpreter は npm 本体）
APPS=(
  "mai-push-api|eco|./server.js|${PROD_DIR}|8080"
  "mai-push-worker|eco|./main.js|${PROD_DIR}|3002"
  "discord-bot|eco|./discord-bot.js|${PROD_DIR}|"
  "mai-push-api-test|eco|./server.js|${STG_DIR}|8081"
  "fcpass|plain|/var/www/private/fcpass/server.js|/var/www/private/fcpass|7080"
  "air-monitor|plain|/var/www/html/temp/monitor.js|/var/www/html/temp|3131"
  "hitori-twitter|plain|/opt/hitori-twitter/server.js|/opt/hitori-twitter|3333"
  "squiish|npm|${NEW_NPM}|/var/www/html/app/squiish|5000"
  "upload-file|plain|/var/www/html/upload/server.js|/var/www/html/upload|3100"
)

app_pid() { pm2 pid "$1" 2>/dev/null | tail -1 || true; }
app_exe() {
  # 再起動レースで空になることがあるため数回リトライする
  local p e i
  for i in 1 2 3; do
    p="$(app_pid "$1")"
    if [ -n "$p" ]; then
      e="$(readlink -f "/proc/${p}/exe" 2>/dev/null || true)"
      [ -n "$e" ] && { echo "$e"; return 0; }
    fi
    sleep 1
  done
  echo ""
}

wait_port() {
  local port="$1" limit="${2:-25}" i code
  [ -n "$port" ] || return 0
  for i in $(seq 1 "$limit"); do
    code="$(curl -s -o /dev/null -w '%{http_code}' -m 3 "http://127.0.0.1:${port}/" 2>/dev/null || true)"
    if [ -n "$code" ] && [ "$code" != "000" ]; then echo "$code"; return 0; fi
    sleep 1
  done
  return 1
}

start_app() {
  # start_app <name> <種別> <script> <cwd> [args...]
  local name="$1" kind="$2" script="$3" cwd="$4"; shift 4
  case "$kind" in
    eco)
      # ecosystem.config.js の interpreter（新版に更新済み）を使う
      ( cd "$cwd" && pm2 start ecosystem.config.js --only "$name" >/dev/null 2>&1 )
      ;;
    npm)
      ( cd "$cwd" && DEV_PORT=5000 pm2 start "$script" --name "$name" --cwd "$cwd" \
          --interpreter "$NEW_NODE" --max-memory-restart 512M -- "$@" >/dev/null 2>&1 )
      ;;
    plain)
      ( cd "$cwd" && pm2 start "$script" --name "$name" --cwd "$cwd" \
          --interpreter "$NEW_NODE" --max-memory-restart 512M "$@" >/dev/null 2>&1 )
      ;;
  esac
}

# eco 種別を旧 interpreter で起動するための一時設定ファイルを作る。
#   `pm2 start ecosystem.config.js --interpreter <旧>` は、ecosystem 側に interpreter が
#   固定されている（新版に更新済み）と CLI 指定が効かず、新版のまま起動してしまう（PR #299 レビュー B7）。
#   元の ecosystem.config.js を読み込み、対象アプリの interpreter だけ旧版に差し替えた設定を一時ディレクトリに書く。
#   出力: 一時設定ファイルのパス（呼び出し側が親ディレクトリごと消す）
make_old_eco_config() { # name cwd
  local name="$1" cwd="$2" dir
  dir="$(mktemp -d "${TMPDIR:-/tmp}/migrate-node-rollback.XXXXXX")" || return 1
  if ! "$NEW_NODE" -e '
const fs = require("fs"), path = require("path");
const [orig, name, oldNode, out] = process.argv.slice(1);
const eco = require(orig);
const apps = (eco.apps || []).filter((a) => a.name === name);
if (apps.length === 0) { console.error("ecosystem に " + name + " がありません"); process.exit(1); }
const body = "const path = require(\"path\");\n"
  + "const eco = require(" + JSON.stringify(orig) + ");\n"
  + "module.exports = { apps: (eco.apps || []).filter((a) => a.name === " + JSON.stringify(name) + ")"
  + ".map((a) => Object.assign({}, a, { interpreter: " + JSON.stringify(oldNode) + ", cwd: a.cwd || " + JSON.stringify(path.dirname(orig)) + " })) };\n";
fs.writeFileSync(out, body, { mode: 0o600 });
' "$cwd/ecosystem.config.js" "$name" "$OLD_NODE" "$dir/ecosystem.rollback.config.js"; then
    rm -rf "$dir"
    return 1
  fi
  echo "$dir/ecosystem.rollback.config.js"
}

start_app_old() {
  # 失敗時に旧 interpreter に戻す（戻した後の実バイナリも確かめる）
  local name="$1" kind="$2" script="$3" cwd="$4"; shift 4
  local cfg exe old_npm="$OLD_NPM"
  case "$kind" in
    eco)
      if cfg="$(make_old_eco_config "$name" "$cwd")"; then
        ( cd "$cwd" && pm2 start "$cfg" --only "$name" >/dev/null 2>&1 ) || true
        rm -rf "$(dirname "$cfg")"
      else
        echo "    [ERR] 旧 interpreter 用の一時設定を作れません（$name）。手動で戻してください: 定義のバックアップ ${BK:-なし}" >&2
        return 1
      fi
      ;;
    npm)
      # npm 本体も旧版のものを使う（新版の npm を旧 Node で動かさない）
      [ -x "$old_npm" ] || { echo "    [WARN] 旧版の npm が見つからないため新版の npm を使います: $OLD_NPM" >&2; old_npm="$script"; }
      ( cd "$cwd" && DEV_PORT=5000 pm2 start "$old_npm" --name "$name" --cwd "$cwd" \
          --interpreter "$OLD_NODE" --max-memory-restart 512M -- "$@" >/dev/null 2>&1 ) || true
      ;;
    plain)
      ( cd "$cwd" && pm2 start "$script" --name "$name" --cwd "$cwd" \
          --interpreter "$OLD_NODE" --max-memory-restart 512M "$@" >/dev/null 2>&1 ) || true
      ;;
  esac
  sleep 2
  exe="$(app_exe "$name")"
  if [ "$exe" != "$OLD_NODE" ]; then
    echo "    [ERR] 旧版に戻せていません: $name exe=${exe:-無}（期待: $OLD_NODE）。手動で確認してください: 定義のバックアップ ${BK:-なし}" >&2
    return 1
  fi
  echo "    [OK] 旧版に戻しました: $name exe=$exe"
}

if [ "$APPLY" = "0" ]; then
  echo "--- dry-run ---"
  for spec in "${APPS[@]}"; do
    IFS='|' read -r name kind script cwd port <<< "$spec"
    cur="$(app_exe "$name")"
    if [ "$cur" = "$NEW_NODE" ]; then
      printf "  %-16s :%-6s すでに新版（%s）→ スキップ\n" "$name" "$port" "$TO"
    else
      printf "  %-16s :%-6s 現=%s → 移行後=%s\n" "$name" "$port" "${cur:-未稼働}" "$NEW_NODE"
    fi
  done
  echo
  echo "--- 適用後の検証手順 ---"
  echo "  pm2 ls"
  echo "  bash scripts/deploy/migrate-node-patch.sh --from ${FROM} --to ${TO}   # 再度実行して確認"
  echo "  for p in 8080 3002 8081 7080 3131 3333 5000 3100; do curl -s -o /dev/null -w \"\\\$p %{http_code}\\n\" http://127.0.0.1:\\\$p/; done"
  exit 0
fi

# --- pre-flight（B2: 確実に失敗する経路を事前検査する） ---
echo "--- pre-flight ---"
PREFLIGHT_OK=1
for ec in "${PROD_DIR}/ecosystem.config.js" "${STG_DIR}/ecosystem.config.js"; do
  [ -f "$ec" ] || { echo "    [NG] $ec が見つかりません" >&2; PREFLIGHT_OK=0; continue; }
  if ! grep -q "$NEW_NODE" "$ec"; then
    echo "    [NG] $ec が新版（${TO}）に未反映です。先に pull してから実行してください" >&2
    PREFLIGHT_OK=0
  else
    echo "    [OK] $ec は ${TO} を参照"
  fi
done
# eco 対象のアプリが ecosystem に存在するか（定義の食い違いを検知）
for spec in "${APPS[@]}"; do
  IFS='|' read -r name kind script cwd port <<< "$spec"
  [ "$kind" = "eco" ] || continue
  if ! ( cd "$cwd" && "$NEW_NODE" -e "const e=require('./ecosystem.config.js');process.exit(e.apps.some(a=>a.name=='$name')?0:1)" ) 2>/dev/null; then
    echo "    [NG] ecosystem.config.js に '$name' がありません（定義の食い違い）" >&2
    PREFLIGHT_OK=0
  fi
done
# cluster 混入チェック（N4: cluster では interpreter が無視される）
CLUSTER="$(pm2 jlist 2>/dev/null | "$NEW_NODE" -e "
let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{
  try{ const a=JSON.parse(s); const c=a.filter(p=>{const pm=p.pm2_env||{};return pm.exec_mode==='cluster_mode';}).map(p=>p.name); console.log(c.join(',')); }catch(e){console.log('');}
});" 2>/dev/null || true)"
if [ -n "$CLUSTER" ]; then
  echo "    [NG] cluster モードのアプリがあります（interpreter が無視されます）: $CLUSTER" >&2
  PREFLIGHT_OK=0
fi
if [ "$PREFLIGHT_OK" != "1" ]; then
  echo "=== pre-flight で問題が見つかったため中止します（pm2 delete performed nothing）===" >&2
  exit 1
fi
echo "    [OK] pre-flight 通過"

mkdir -p "$BACKUP_DIR"
BK="$BACKUP_DIR/pm2-jlist-before-${TO}-$(date +%Y%m%d-%H%M%S).json"
pm2 jlist > "$BK" 2>/dev/null && echo "[OK] 定義バックアップ: $BK"

FAIL=0
ROLLBACK_FAIL=0
for spec in "${APPS[@]}"; do
  IFS='|' read -r name kind script cwd port <<< "$spec"
  cur="$(app_exe "$name")"
  if [ "$cur" = "$NEW_NODE" ]; then
    echo "--- $name: すでに新版のためスキップ"
    continue
  fi
  echo "--- $name (:${port})  移行前=${cur:-未稼働}"
  if [ -z "$cur" ]; then
    echo "    稼働していないためスキップ（必要なら手動で起動してください）"
    continue
  fi

  pm2 delete "$name" >/dev/null 2>&1 || true
  if [ "$kind" = "npm" ]; then
    # start 失敗で set -e が中断すると「delete 済み・未再起動」で落ちるため、
    # 戻り値を捨てて下面的検証フェーズ（ロールバック）に到達させる
    start_app "$name" "$kind" "$script" "$cwd" run serve || true
  else
    start_app "$name" "$kind" "$script" "$cwd" || true
  fi
  sleep 2

  new_exe="$(app_exe "$name")"
  if [ "$new_exe" != "$NEW_NODE" ]; then
    echo "    [NG] 実バイナリが想定外: ${new_exe:-無} → 旧版に戻す" >&2
    pm2 delete "$name" >/dev/null 2>&1 || true
    if [ "$kind" = "npm" ]; then
      start_app_old "$name" "$kind" "$script" "$cwd" run serve || ROLLBACK_FAIL=1
    else
      start_app_old "$name" "$kind" "$script" "$cwd" || ROLLBACK_FAIL=1
    fi
    FAIL=1
    continue
  fi
  if [ -n "$port" ]; then
    code="$(wait_port "$port" 25 || echo 000)"
    if [ "$code" = "000" ]; then
      echo "    [NG] :${port} が応答しません → 旧版に戻す" >&2
      pm2 delete "$name" >/dev/null 2>&1 || true
      if [ "$kind" = "npm" ]; then
        start_app_old "$name" "$kind" "$script" "$cwd" run serve || ROLLBACK_FAIL=1
      else
        start_app_old "$name" "$kind" "$script" "$cwd" || ROLLBACK_FAIL=1
      fi
      FAIL=1
      continue
    fi
    echo "    [OK] exe=${new_exe} :${port} → HTTP ${code}"
  else
    echo "    [OK] exe=${new_exe}"
  fi
done

if [ "$ROLLBACK_FAIL" != "0" ]; then
  echo "=== 移行に失敗し、旧版への戻しにも失敗したアプリがあります（上の [ERR] を確認。pm2 save は行いません）===" >&2
  exit 1
fi
if [ "$FAIL" != "0" ]; then
  echo "=== 一部アプリの移行に失敗しました（該当アプリだけ旧版に戻しました）===" >&2
  echo "    原因を確認して再実行してください（pm2 save は行いません）" >&2
  exit 1
fi

echo "=== pm2 save ==="
pm2 save >/dev/null 2>&1 && echo "[OK] pm2 save 完了（~/.pm2/dump.pm2 を更新）" || { echo "[ERR] pm2 save に失敗" >&2; exit 1; }
# N1: dump の中身も確認する（jlist だけを見て OK としない教訓の延長）
DUMP="$HOME/.pm2/dump.pm2"
if [ -r "$DUMP" ]; then
  if grep -q "$OLD_NODE" "$DUMP"; then
    echo "[ERR] dump.pm2 に旧 interpreter（${FROM}）が残っています（reboot 後に旧版で復活する）" >&2
    echo "      pm2 ls と pm2 jlist を確認してください" >&2
    exit 1
  fi
  echo "[OK] dump.pm2 に旧 interpreter の残存なし"
else
  echo "[WARN] $DUMP を読めません（確認は手動で）" >&2
fi

cat <<TXT
=== 完了 ===
移行: ${FROM} → ${TO}
確認:
  pm2 ls
  bash scripts/deploy/migrate-node-patch.sh --from ${FROM} --to ${TO}   # 全アプリが新版なら「スキップ」になる
  for p in 8080 3002 8081 7080 3131 3333 5000 3100; do curl -s -o /dev/null -w "\\\$p %{http_code}\\n" http://127.0.0.1:\\\$p/; done

## まだ足りないもの（リポジトリ外・root 必要）

1. **pm2 デーモン（God Daemon）**: systemd \`/etc/systemd/system/pm2-yuzuki.service\` の
   \`Environment=PATH\` 先頭の nvm bin を ${TO} へ → \`sudo systemctl restart pm2-yuzuki\`
   （デーモンが旧版のまま \`pm2 resurrect\` すると旧 interpreter で復活する）
2. **systemd \`pi-vector.service\`**（\`~/.config/systemd/user/\`）の ExecStart → ${TO}
   → \`systemctl --user restart pi-vector\`
3. **\`/opt/hitori-twitter/hitori-twitter.service\`** の ExecStart → ${TO}
4. **\`/var/www/html/upload/ecosystem.config.js\`** の interpreter → ${TO}
   （upload-file の恒久定義。pm2 resurrect 用）
5. **\`pm2-logrotate\`** は \`interpreter=node\`（PATH 依存）なので、デーモン再起動で自動的に
   ${TO} になる。再起動後に \`pm2 ls\` で online を確認すること。

## 確認

  pm2 ls
  bash scripts/deploy/migrate-node-patch.sh --from ${FROM} --to ${TO}   # 全アプリが新版なら「スキップ」になる
  bash scripts/deploy/assert-port.sh prod && bash scripts/deploy/assert-port.sh staging
  bash scripts/deploy/verify-deploy.sh webui/service-worker.js
TXT
