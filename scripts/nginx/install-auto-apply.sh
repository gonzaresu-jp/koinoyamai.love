#!/usr/bin/env bash
# install-auto-apply.sh — nginx 設定の自動反映（auto-apply.sh）を導入する（1 回だけ・要 root）
#
# 使い方（本番ツリーで）:
#   sudo bash scripts/nginx/install-auto-apply.sh             # 導入・更新（何度実行してもよい）
#   sudo bash scripts/nginx/install-auto-apply.sh --uninstall # 外す（設定・状態は残す）
#
# 入れるもの:
#   /var/lib/koinoyamai-nginx/repo            root 専用のクローン（GitHub の main。テンプレートの元）
#   /etc/koinoyamai-nginx/auto-apply.env      root 専用（0600）。.env から TAILNET_ADMIN_SECRET だけを写す
#   /usr/local/sbin/koinoyamai-nginx-auto-apply   auto-apply.sh のコピー（root 所有。クローン側から入れる）
#   koinoyamai-nginx-auto-apply.service / .timer  1 分ごとに実行
#
# TAILNET_ADMIN_SECRET を変えたら、もう一度このスクリプトを実行する（写し直す）。
set -euo pipefail
umask 022

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROD_DIR="${PROD_DIR:-$(cd "$SCRIPT_DIR/../.." && pwd)}"
CONF_DIR=/etc/koinoyamai-nginx
CONF_FILE="$CONF_DIR/auto-apply.env"
STATE_DIR=/var/lib/koinoyamai-nginx
CLONE="$STATE_DIR/repo"
BIN=/usr/local/sbin/koinoyamai-nginx-auto-apply
UNIT=koinoyamai-nginx-auto-apply

[ "$(id -u)" -eq 0 ] || { echo "sudo で実行してください" >&2; exit 1; }

if [ "${1:-}" = "--uninstall" ]; then
  systemctl disable --now "$UNIT.timer" 2>/dev/null || true
  rm -f "/etc/systemd/system/$UNIT.service" "/etc/systemd/system/$UNIT.timer" "$BIN"
  systemctl daemon-reload
  echo "外しました（$CONF_DIR と $STATE_DIR は残しています。不要なら手で消してください）"
  exit 0
fi
[ -z "${1:-}" ] || { echo "usage: sudo bash scripts/nginx/install-auto-apply.sh [--uninstall]" >&2; exit 1; }

OWNER="$(stat -c %U "$PROD_DIR/.git")"
OWNER_HOME="$(getent passwd "$OWNER" | cut -d: -f6)"
as_owner() { runuser -u "$OWNER" -- env HOME="${OWNER_HOME:-/}" "$@"; }

# 1. 取得元: 本番ツリーの origin（GitHub の https だけ受け付ける）
SOURCE_URL="$(as_owner git -C "$PROD_DIR" remote get-url origin)"
case "$SOURCE_URL" in
  https://github.com/*) ;;
  *) echo "[ERR] origin が GitHub の https ではありません: $SOURCE_URL" >&2; exit 1 ;;
esac

# 2. 秘密値を root 専用の設定ファイルへ写す（.env は source しない。値の形も確かめる）
SECRET="$(grep -m1 '^TAILNET_ADMIN_SECRET=' "$PROD_DIR/.env" | cut -d= -f2- | tr -d '\r' \
  | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//")" || true
if [ -z "$SECRET" ]; then
  echo "[ERR] $PROD_DIR/.env に TAILNET_ADMIN_SECRET がありません" >&2; exit 1
fi
# nginx の設定へそのまま差し込まれるので、記号で設定を書き換えられない文字だけにする
if ! [[ "$SECRET" =~ ^[A-Za-z0-9._~+/=-]+$ ]]; then
  echo "[ERR] TAILNET_ADMIN_SECRET に使えない文字があります（英数字と ._~+/=- のみ）" >&2; exit 1
fi
install -d -m 700 -o root -g root "$CONF_DIR"
TMP_CONF="$(mktemp "$CONF_DIR/.auto-apply.XXXXXX")"
chmod 600 "$TMP_CONF"
{
  echo "# install-auto-apply.sh が生成（$(date '+%F %T')）。手で編集しない"
  echo "TAILNET_ADMIN_SECRET=$SECRET"
  echo "AUTO_DEPLOY_STATE=/var/lib/mai-push/auto-deploy-state.json"
} > "$TMP_CONF"
mv -f "$TMP_CONF" "$CONF_FILE"
unset SECRET
echo "[OK] 設定: $CONF_FILE（0600）"

# 3. root 専用のクローン
install -d -m 755 -o root -g root "$STATE_DIR"
if [ -d "$CLONE/.git" ]; then
  git -C "$CLONE" remote set-url origin "$SOURCE_URL"
  git -C "$CLONE" fetch --quiet origin main
else
  rm -rf "$CLONE"
  git clone --quiet --no-checkout "$SOURCE_URL" "$CLONE"
fi
chmod 700 "$CLONE"
git -C "$CLONE" checkout -q --detach origin/main
echo "[OK] クローン: $CLONE @ $(git -C "$CLONE" rev-parse --short HEAD)"

# 4. 実行ファイル（本番ツリーではなく、root が取ったクローンの方から入れる）
install -m 755 -o root -g root "$CLONE/scripts/nginx/auto-apply.sh" "$BIN"
echo "[OK] 実行ファイル: $BIN"

# 5. systemd
cat > "/etc/systemd/system/$UNIT.service" <<EOF
[Unit]
Description=koinoyamai.love nginx 設定の自動反映（テンプレート → /etc/nginx）
After=network-online.target nginx.service
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$BIN
Nice=10
EOF
cat > "/etc/systemd/system/$UNIT.timer" <<EOF
[Unit]
Description=koinoyamai.love nginx 設定の自動反映（1 分ごと）

[Timer]
OnBootSec=2min
OnUnitActiveSec=1min
AccuracySec=10s

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now "$UNIT.timer" >/dev/null
echo "[OK] timer を有効にしました: $UNIT.timer"
echo
echo "状態: cat $STATE_DIR/status.json"
echo "ログ: journalctl -u $UNIT -n 50"
