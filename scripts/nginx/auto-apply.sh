#!/usr/bin/env bash
# auto-apply.sh — nginx 設定の自動反映（root の systemd timer から 1 分ごとに実行）
#
# 本番の自動デプロイ（scripts/ops/auto-deploy.sh）が配置し終えたコミットについて、
# nginx テンプレートが本番の /etc/nginx と違えば deploy.sh --apply で配置する。
# 手で `sudo bash scripts/nginx/deploy.sh --apply` を打つ必要をなくすためのもの。
#
# 導入: sudo bash scripts/nginx/install-auto-apply.sh（このファイルを /usr/local/sbin へコピーし timer を入れる）
#   ※ 実行されるのはコピーの方。このファイルを変えたら install-auto-apply.sh をもう一度実行する
#     （変わっていればログに「要再インストール」と出る）
#
# 安全の考え方:
#   - 本番ツリー（一般ユーザーが書ける）のファイルは root で実行しない・読まない。
#     テンプレートは root だけが書ける専用クローン（GitHub の main から root が fetch）から作る。
#     本番ツリーから読むのは「自動デプロイが済んだコミット ID」だけで、それも root が取った
#     origin/main と一致するときだけ使う（任意のコミットを選ばせない）。
#   - 秘密値（TAILNET_ADMIN_SECRET）は導入時に root 専用の設定ファイルへ写したものを使う。
#   - CI・staging・本番 smoke を通ったコミットだけが対象（auto-deploy の lastDeployedCommit）。
#   - 差分が無ければ何もしない（reload もしない）。
#   - メンテナンス ON の間は配置しない（次の回に再試行。deploy.sh と同じ理由）。
#   - 失敗したコミットは記録し、新しいコミットが来るまで再試行しない（deploy.sh が自動で元に戻す）。
#
# 状態: $STATE_DIR/status.json（誰でも読める。管理画面・手動確認用）、ログは journalctl -u koinoyamai-nginx-auto-apply
set -euo pipefail
umask 077

# NGINX_AUTO_* はテスト（scripts/ci/test-nginx-auto-apply.sh）が使い捨ての環境に差し替えるためのもの
CONF_FILE="${NGINX_AUTO_CONF:-/etc/koinoyamai-nginx/auto-apply.env}"
STATE_DIR="${NGINX_AUTO_STATE_DIR:-/var/lib/koinoyamai-nginx}"
CLONE="${NGINX_AUTO_CLONE:-$STATE_DIR/repo}"
NGINX_DIR="${NGINX_DIR:-/etc/nginx}"
SELF_INSTALLED="${NGINX_AUTO_SELF:-/usr/local/sbin/koinoyamai-nginx-auto-apply}"

log() { echo "[nginx-auto-apply] $*"; }

if [ -z "${NGINX_AUTO_TEST:-}" ] && [ "$(id -u)" -ne 0 ]; then
  log "root で実行してください"; exit 1
fi
[ -f "$CONF_FILE" ] || { log "設定ファイルがありません: $CONF_FILE（install-auto-apply.sh を実行）"; exit 1; }

# 設定は source せず、必要なキーだけ取り出す
conf_get() { grep -m1 "^$1=" "$CONF_FILE" | cut -d= -f2- | tr -d '\r' || true; }
DEPLOY_STATE="$(conf_get AUTO_DEPLOY_STATE)"
DEPLOY_STATE="${DEPLOY_STATE:-/var/lib/mai-push/auto-deploy-state.json}"

mkdir -p "$STATE_DIR"
exec 9>"$STATE_DIR/lock"
flock -n 9 || exit 0

APPLIED_FILE="$STATE_DIR/applied-commit"
FAILED_FILE="$STATE_DIR/failed-commit"
MAINT_NOTED="$STATE_DIR/maintenance-noted"
read_file() { [ -f "$1" ] && tr -dc '0-9a-f' < "$1" || true; }

write_status() { # result commit detail
  local tmp
  tmp="$(mktemp "$STATE_DIR/status.XXXXXX")"
  printf '{"result":"%s","commit":"%s","detail":"%s","at":"%s"}\n' "$1" "$2" "$3" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$tmp"
  chmod 644 "$tmp"
  mv -f "$tmp" "$STATE_DIR/status.json"
}

# --- 対象コミット: root が取った origin/main と、自動デプロイが済んだコミットが一致するときだけ ---
if ! git -C "$CLONE" fetch --quiet origin main 2>/dev/null; then
  log "origin/main を取得できません（次の回に再試行）"; exit 0
fi
REMOTE="$(git -C "$CLONE" rev-parse --verify --quiet 'origin/main^{commit}' || true)"
DEPLOYED="$(grep -o '"lastDeployedCommit"[[:space:]]*:[[:space:]]*"[0-9a-f]*"' "$DEPLOY_STATE" 2>/dev/null | grep -o '[0-9a-f]\{40\}' || true)"
[[ "$REMOTE" =~ ^[0-9a-f]{40}$ ]] || { log "origin/main を解決できません"; exit 1; }
# 本番の自動デプロイがまだ（CI 待ち・staging 確認中・失敗）なら待つ。アプリより先に nginx を変えない
[ "$DEPLOYED" = "$REMOTE" ] || exit 0
[ "$REMOTE" = "$(read_file "$APPLIED_FILE")" ] && exit 0
[ "$REMOTE" = "$(read_file "$FAILED_FILE")" ] && exit 0

git -C "$CLONE" checkout -q --detach "$REMOTE"
git -C "$CLONE" reset -q --hard "$REMOTE"
git -C "$CLONE" clean -qfdx

# このスクリプト自体が更新されていたら知らせる（実行中のコピーは自動では入れ替えない）
if [ -f "$SELF_INSTALLED" ] && ! cmp -s "$SELF_INSTALLED" "$CLONE/scripts/nginx/auto-apply.sh"; then
  log "auto-apply.sh が更新されています。要再インストール: sudo bash scripts/nginx/install-auto-apply.sh"
fi

# メンテナンス ON の間は配置しない（deploy.sh も止まるが、失敗扱いにせず次の回に回す）
if grep -q 'snippets/maintenance.conf' "$NGINX_DIR/nginx.conf" "$NGINX_DIR/mai-test.conf" 2>/dev/null \
   || [ -f "$NGINX_DIR/snippets/maintenance.conf" ]; then
  if [ "$(read_file "$MAINT_NOTED")" != "$REMOTE" ]; then
    log "メンテナンス ON のため配置を保留します（解除後に自動で反映）: $REMOTE"
    echo "$REMOTE" > "$MAINT_NOTED"
    write_status "waiting-maintenance" "$REMOTE" "メンテナンス ON のため保留"
  fi
  exit 0
fi

DEPLOY_SH="${NGINX_AUTO_DEPLOY_SH:-$CLONE/scripts/nginx/deploy.sh}"
export ENV_FILE="$CONF_FILE"   # render.sh は TAILNET_ADMIN_SECRET の行だけを読む
export NGINX_DIR

# まず dry-run で差分を見る。差分が無ければ配置も reload もしない
DRY_OUT="$(mktemp)"
trap 'rm -f "$DRY_OUT"' EXIT
if ! bash "$DEPLOY_SH" > "$DRY_OUT" 2>&1; then
  sed 's/^/  /' "$DRY_OUT"
  log "生成・検証（dry-run）に失敗しました。配置しません: $REMOTE"
  echo "$REMOTE" > "$FAILED_FILE"
  write_status "failed" "$REMOTE" "dry-run 失敗（本番は無変更）"
  exit 1
fi
if ! grep -q '差分あり\|比較不可' "$DRY_OUT"; then
  echo "$REMOTE" > "$APPLIED_FILE"
  write_status "unchanged" "$REMOTE" "テンプレートと本番は同じ"
  exit 0
fi

log "テンプレートに差分があるため配置します: $REMOTE"
grep '差分あり' "$DRY_OUT" | sed 's/^/  /' || true
if bash "$DEPLOY_SH" --apply 2>&1 | sed 's/^/  /'; then
  echo "$REMOTE" > "$APPLIED_FILE"
  rm -f "$FAILED_FILE"
  write_status "applied" "$REMOTE" "配置して reload しました"
  log "配置完了: $REMOTE"
else
  echo "$REMOTE" > "$FAILED_FILE"
  write_status "failed" "$REMOTE" "配置に失敗（deploy.sh が元の設定へ戻しています）"
  log "配置に失敗しました（元の設定へ戻しています）。新しいコミットが来るまで再試行しません: $REMOTE"
  exit 1
fi
