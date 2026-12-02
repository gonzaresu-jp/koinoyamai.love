#!/usr/bin/env bash
# install-auto-apply.sh — nginx 設定の自動反映（auto-apply.sh）を導入する（要 root）
#
# 本番ツリー（一般ユーザーが書ける）のスクリプトを root で実行しないため、**root 専用クローンの中のこのファイル**を実行する:
#   初回:
#     sudo git clone --quiet https://github.com/gonzaresu-jp/koinoyamai.love.git /var/lib/koinoyamai-nginx/repo
#     sudo bash /var/lib/koinoyamai-nginx/repo/scripts/nginx/install-auto-apply.sh
#   2 回目以降（秘密値を変えた・「要再インストール」と出た）:
#     sudo bash /var/lib/koinoyamai-nginx/repo/scripts/nginx/install-auto-apply.sh
#   外す:
#     sudo bash /var/lib/koinoyamai-nginx/repo/scripts/nginx/install-auto-apply.sh --uninstall
#
# 入れるもの:
#   /var/lib/koinoyamai-nginx/repo            root 専用のクローン（取得元は下の SOURCE_URL に固定。本番ツリーの設定は使わない）
#   /etc/koinoyamai-nginx/auto-apply.env      root 専用（0600）。本番の .env から TAILNET_ADMIN_SECRET だけを写す
#   /usr/local/sbin/koinoyamai-nginx-auto-apply   auto-apply.sh のコピー（root 所有。クローンの main から入れる）
#   koinoyamai-nginx-auto-apply.service / .timer  1 分ごとに実行
set -euo pipefail
umask 022

# 取得元は固定する（本番ツリーの origin を使うと、一般ユーザーが取得元を差し替えられる）
SOURCE_URL="https://github.com/gonzaresu-jp/koinoyamai.love.git"
PROD_DIR="${PROD_DIR:-/var/www/html/koinoyamai.love}"
CONF_DIR=/etc/koinoyamai-nginx
CONF_FILE="$CONF_DIR/auto-apply.env"
STATE_DIR=/var/lib/koinoyamai-nginx
CLONE="$STATE_DIR/repo"
BIN=/usr/local/sbin/koinoyamai-nginx-auto-apply
UNIT=koinoyamai-nginx-auto-apply

[ "$(id -u)" -eq 0 ] || { echo "sudo で実行してください" >&2; exit 1; }

# root 専用クローンの中のこのファイルとして実行されているか（本番ツリーから実行させない）
SELF="$(realpath "$0")"
if [ "$SELF" != "$(realpath -m "$CLONE/scripts/nginx/install-auto-apply.sh")" ]; then
  echo "[ERR] このスクリプトは root 専用クローンから実行してください（本番ツリーのファイルを root で実行しないため）:" >&2
  echo "  sudo git clone --quiet $SOURCE_URL $CLONE   # 初回だけ" >&2
  echo "  sudo bash $CLONE/scripts/nginx/install-auto-apply.sh" >&2
  exit 1
fi
[ "$(stat -c %U "$CLONE")" = "root" ] || { echo "[ERR] $CLONE が root の持ち物ではありません" >&2; exit 1; }

if [ "${1:-}" = "--uninstall" ]; then
  systemctl disable --now "$UNIT.timer" 2>/dev/null || true
  rm -f "/etc/systemd/system/$UNIT.service" "/etc/systemd/system/$UNIT.timer" "$BIN"
  systemctl daemon-reload
  echo "外しました（$CONF_DIR と $STATE_DIR は残しています。不要なら手で消してください）"
  exit 0
fi
[ -z "${1:-}" ] || { echo "usage: sudo bash $CLONE/scripts/nginx/install-auto-apply.sh [--uninstall]" >&2; exit 1; }

# auto-apply と同時にクローンを触らない（auto-apply と同じロック）
exec 9>"$STATE_DIR/lock"
flock -w 600 9 || { echo "[ERR] auto-apply が実行中のため待ちきれませんでした。少ししてから再実行してください" >&2; exit 1; }

# 1. root 専用のクローンを main の最新にする（取得元は固定 URL）
chmod 755 "$STATE_DIR"
chown root:root "$STATE_DIR"
chmod 700 "$CLONE"
git -C "$CLONE" remote set-url origin "$SOURCE_URL"
git -C "$CLONE" fetch --quiet origin main
echo "[OK] クローン: $CLONE（origin/main = $(git -C "$CLONE" rev-parse --short origin/main)）"

# 2. 秘密値を root 専用の設定ファイルへ写す（.env は source しない。通常ファイルだけ・値の形も確かめる）
ENV_SRC="$PROD_DIR/.env"
if [ ! -f "$ENV_SRC" ] || [ -L "$ENV_SRC" ]; then
  echo "[ERR] $ENV_SRC が通常ファイルではありません" >&2; exit 1
fi
SECRET="$(head -c 65536 "$ENV_SRC" | grep -m1 '^TAILNET_ADMIN_SECRET=' | cut -d= -f2- | tr -d '\r' \
  | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//" || true)"
if [ -z "$SECRET" ]; then
  echo "[ERR] $ENV_SRC に TAILNET_ADMIN_SECRET がありません" >&2; exit 1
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

# 3. 実行ファイル（root が取った origin/main の版を入れる。作業ツリーではなく git の中身から）
TMP_BIN="$(mktemp)"
git -C "$CLONE" show origin/main:scripts/nginx/auto-apply.sh > "$TMP_BIN"
install -m 755 -o root -g root "$TMP_BIN" "$BIN"
rm -f "$TMP_BIN"
echo "[OK] 実行ファイル: $BIN"

# 4. systemd
cat > "/etc/systemd/system/$UNIT.service" <<EOF
[Unit]
Description=koinoyamai.love nginx 設定の自動反映（テンプレート → /etc/nginx）
After=network-online.target nginx.service
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$BIN
Nice=10
# 何かで止まっても次の回が動くように（oneshot が終わらないと timer が二度と起動しない）
TimeoutStartSec=15min
PrivateTmp=yes
NoNewPrivileges=yes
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
