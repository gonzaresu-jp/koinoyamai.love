#!/usr/bin/env bash
# auto-apply.sh — nginx 設定の自動反映（root の systemd timer から 1 分ごとに実行）
#
# 本番の自動デプロイ（scripts/ops/auto-deploy.sh）が配置し終えたコミットについて、
# nginx テンプレートが本番の /etc/nginx と違えば deploy.sh --apply で配置する。
# 手で `sudo bash scripts/nginx/deploy.sh --apply` を打つ必要をなくすためのもの。
#
# 導入: scripts/nginx/templates/README.md「自動反映」（root クローンの install-auto-apply.sh を実行する）
#   ※ 実行されるのは /usr/local/sbin のコピー。このファイルを変えたら install をもう一度実行する
#     （変わっていればログに「要再インストール」と出る）
#
# 安全の考え方:
#   - 本番ツリー（一般ユーザーが書ける）のファイルは root で実行しない。
#     テンプレート・deploy.sh は root だけが書ける専用クローン（取得元 URL は install で固定）から使う。
#     本番側から読むのは「自動デプロイが済んだコミット ID」だけで（通常ファイル・先頭 4KB だけ）、
#     それも root が取った origin/main と一致するときだけ使う（任意のコミットを選ばせない）。
#   - 秘密値（TAILNET_ADMIN_SECRET）は導入時に root 専用の設定ファイルへ写したものを使い、ログには伏せ字で出す。
#   - CI・staging・本番 smoke を通ったコミットだけが対象（auto-deploy の lastDeployedCommit）。
#   - 差分が無ければ何もしない（reload もしない）。
#   - メンテナンス ON の間は配置しない（次の回に再試行。deploy.sh と同じ理由）。
#   - 失敗は同じコミットで 6 回まで（間隔を 5・10・15…分と空けて）再試行し、その後は新しいコミットが来るまで止める（deploy.sh が配置後の失敗は元に戻す）。
#
# 状態: $STATE_DIR/status.json（誰でも読める）、ログは journalctl -u koinoyamai-nginx-auto-apply
set -euo pipefail
umask 077

# 差し替え用の環境変数はテスト（scripts/ci/test-nginx-auto-apply.sh）のときだけ受け付ける
if [ -z "${NGINX_AUTO_TEST:-}" ]; then
  unset NGINX_AUTO_CONF NGINX_AUTO_STATE_DIR NGINX_AUTO_CLONE NGINX_AUTO_SELF NGINX_AUTO_DEPLOY_SH NGINX_DIR
  [ "$(id -u)" -eq 0 ] || { echo "[nginx-auto-apply] root で実行してください"; exit 1; }
fi
CONF_FILE="${NGINX_AUTO_CONF:-/etc/koinoyamai-nginx/auto-apply.env}"
STATE_DIR="${NGINX_AUTO_STATE_DIR:-/var/lib/koinoyamai-nginx}"
CLONE="${NGINX_AUTO_CLONE:-$STATE_DIR/repo}"
NGINX_DIR="${NGINX_DIR:-/etc/nginx}"
SELF_INSTALLED="${NGINX_AUTO_SELF:-/usr/local/sbin/koinoyamai-nginx-auto-apply}"
MAX_ATTEMPTS=6
RETRY_STEP_SEC=300   # n 回失敗したら n×5 分あけて再試行（合計およそ 75 分。数分続く障害で打ち切らない）

[ -f "$CONF_FILE" ] || { echo "[nginx-auto-apply] 設定ファイルがありません: $CONF_FILE"; exit 1; }
# 設定は source せず、必要なキーだけ取り出す
conf_get() { grep -m1 "^$1=" "$CONF_FILE" | cut -d= -f2- | tr -d '\r' || true; }
SECRET="$(conf_get TAILNET_ADMIN_SECRET)"
DEPLOY_STATE="$(conf_get AUTO_DEPLOY_STATE)"
DEPLOY_STATE="${DEPLOY_STATE:-/var/lib/mai-push/auto-deploy-state.json}"

# ログに秘密値を出さない（nginx -t のエラーは値を引用することがある）
mask() {
  local line
  while IFS= read -r line; do
    [ -n "$SECRET" ] && line="${line//"$SECRET"/***}"
    printf '%s\n' "$line"
  done
}
log() { echo "[nginx-auto-apply] $*" | mask; }

mkdir -p "$STATE_DIR"
# nginx 設定を変更する root の経路で共有する排他ロック（apply-maintenance.sh・deploy.sh --apply・install-auto-apply.sh も
# 同じ /var/lib/koinoyamai-nginx/lock を取る）。deploy.sh はこのロックを保持したまま呼ぶ（NGINX_DEPLOY_PINNED=1 で取り直さない）
exec 9>"$STATE_DIR/lock"
flock -n 9 || exit 0

APPLIED_FILE="$STATE_DIR/applied-commit"
ATTEMPTS_FILE="$STATE_DIR/attempts"   # "<commit> <回数>"
read_sha() { [ -f "$1" ] && head -c 200 "$1" | tr -dc '0-9a-f' | cut -c1-40 || true; }

STATUS_FILE="$STATE_DIR/status.json"
write_status() { # result commit detail
  local tmp
  # 同じ結果・同じ内容を毎分書き直さない（ログも 1 回だけ）
  if [ -f "$STATUS_FILE" ] && grep -qF "\"result\":\"$1\",\"commit\":\"$2\",\"detail\":\"$3\"" "$STATUS_FILE" 2>/dev/null; then return 1; fi
  tmp="$(mktemp "$STATE_DIR/status.XXXXXX")"
  printf '{"result":"%s","commit":"%s","detail":"%s","at":"%s"}\n' "$1" "$2" "$3" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$tmp"
  chmod 644 "$tmp"
  mv -f "$tmp" "$STATUS_FILE"
}

# --- 対象コミット: root が取った origin/main と、自動デプロイが済んだコミットが一致するときだけ ---
if ! git -C "$CLONE" fetch --quiet origin main 2>/dev/null; then
  log "origin/main を取得できません（次の回に再試行）"; exit 0
fi
REMOTE="$(git -C "$CLONE" rev-parse --verify --quiet 'origin/main^{commit}' || true)"
[[ "$REMOTE" =~ ^[0-9a-f]{40}$ ]] || { log "origin/main を解決できません"; exit 1; }
# 自動デプロイの状態は一般ユーザーの持ち物。通常ファイルだけ・先頭 4KB だけ読む（FIFO 等で止められないように）
DEPLOYED=""
if [ -f "$DEPLOY_STATE" ] && [ ! -L "$DEPLOY_STATE" ]; then
  DEPLOYED="$(head -c 4096 "$DEPLOY_STATE" | grep -o '"lastDeployedCommit"[[:space:]]*:[[:space:]]*"[0-9a-f]*"' | grep -o '[0-9a-f]\{40\}' | head -n1 || true)"
fi
# 本番の自動デプロイがまだ（CI 待ち・staging 確認中・失敗）なら待つ。アプリより先に nginx を変えない
if [ "$DEPLOYED" != "$REMOTE" ]; then
  if [ -z "$DEPLOYED" ]; then
    write_status "waiting-deploy" "$REMOTE" "自動デプロイの状態を読めません（$DEPLOY_STATE）" && log "自動デプロイの状態を読めません: $DEPLOY_STATE"
  else
    write_status "waiting-deploy" "$REMOTE" "本番の自動デプロイ待ち" || true
  fi
  exit 0
fi
[ "$REMOTE" = "$(read_sha "$APPLIED_FILE")" ] && exit 0
ATTEMPTS=0
if [ -f "$ATTEMPTS_FILE" ] && [ "$(read_sha "$ATTEMPTS_FILE")" = "$REMOTE" ]; then
  ATTEMPTS="$(awk '{print $2+0}' "$ATTEMPTS_FILE" 2>/dev/null || echo 0)"
fi
[ "$ATTEMPTS" -ge "$MAX_ATTEMPTS" ] && exit 0
# 前回の失敗から n×5 分たつまでは待つ
if [ "$ATTEMPTS" -gt 0 ] && [ -z "${NGINX_AUTO_NO_BACKOFF:-}" ]; then
  since=$(( $(date +%s) - $(stat -c %Y "$ATTEMPTS_FILE") ))
  [ "$since" -ge $(( ATTEMPTS * RETRY_STEP_SEC )) ] || exit 0
fi

git -C "$CLONE" checkout -q --detach "$REMOTE"
git -C "$CLONE" reset -q --hard "$REMOTE"
git -C "$CLONE" clean -qfdx

# このスクリプト自体が更新されていたら知らせる（実行中のコピーは自動では入れ替えない）
if [ -f "$SELF_INSTALLED" ] && ! cmp -s "$SELF_INSTALLED" "$CLONE/scripts/nginx/auto-apply.sh"; then
  log "auto-apply.sh が更新されています。要再インストール: sudo bash $CLONE/scripts/nginx/install-auto-apply.sh"
fi

maintenance_on() {
  grep -q 'snippets/maintenance.conf' "$NGINX_DIR/nginx.conf" "$NGINX_DIR/mai-test.conf" 2>/dev/null \
    || [ -f "$NGINX_DIR/snippets/maintenance.conf" ]
}
# メンテナンス ON の間は配置しない（失敗として数えず、次の回に回す）
if maintenance_on; then
  write_status "waiting-maintenance" "$REMOTE" "メンテナンス ON のため保留" \
    && log "メンテナンス ON のため配置を保留します（解除後に自動で反映）: $REMOTE"
  exit 0
fi

DEPLOY_SH="${NGINX_AUTO_DEPLOY_SH:-$CLONE/scripts/nginx/deploy.sh}"
export ENV_FILE="$CONF_FILE"   # render.sh は TAILNET_ADMIN_SECRET の行だけを読む
export NGINX_DIR
export NGINX_DEPLOY_PINNED=1   # クローンは上で対象コミットに固定済み。deploy.sh 側で fetch し直さない

attempt_failed() { # detail
  if maintenance_on; then
    # 判定の後にメンテナンスが ON になった（deploy.sh が止めた）。失敗として数えない
    write_status "waiting-maintenance" "$REMOTE" "メンテナンス ON のため保留" || true
    log "メンテナンス ON になったため保留します: $REMOTE"
    exit 0
  fi
  ATTEMPTS=$((ATTEMPTS + 1))
  echo "$REMOTE $ATTEMPTS" > "$ATTEMPTS_FILE"
  if [ "$ATTEMPTS" -ge "$MAX_ATTEMPTS" ]; then
    write_status "failed" "$REMOTE" "$1（${ATTEMPTS} 回失敗。新しいコミットまで再試行しません）" || true
    log "$1。${ATTEMPTS} 回失敗したため、新しいコミットが来るまで再試行しません: $REMOTE"
  else
    write_status "retrying" "$REMOTE" "$1（${ATTEMPTS}/${MAX_ATTEMPTS} 回目。$(( ATTEMPTS * RETRY_STEP_SEC / 60 )) 分後に再試行）" || true
    log "$1。$(( ATTEMPTS * RETRY_STEP_SEC / 60 )) 分後に再試行します（${ATTEMPTS}/${MAX_ATTEMPTS}）: $REMOTE"
  fi
  exit 1
}

# まず dry-run で差分を見る。差分が無ければ配置も reload もしない
DRY_OUT="$(mktemp)"
trap 'rm -f "$DRY_OUT"' EXIT
if ! bash "$DEPLOY_SH" > "$DRY_OUT" 2>&1; then
  sed 's/^/  /' "$DRY_OUT" | mask
  attempt_failed "生成・検証（dry-run）に失敗しました（本番は無変更）"
fi
if ! grep -q '差分あり\|比較不可' "$DRY_OUT"; then
  echo "$REMOTE" > "$APPLIED_FILE"
  rm -f "$ATTEMPTS_FILE"
  write_status "unchanged" "$REMOTE" "テンプレートと本番は同じ" || true
  exit 0
fi

log "テンプレートに差分があるため配置します: $REMOTE"
grep '差分あり' "$DRY_OUT" | sed 's/^/  /' || true
if bash "$DEPLOY_SH" --apply 2>&1 | sed 's/^/  /' | mask; then
  echo "$REMOTE" > "$APPLIED_FILE"
  rm -f "$ATTEMPTS_FILE"
  write_status "applied" "$REMOTE" "配置して reload しました" || true
  log "配置完了: $REMOTE"
else
  attempt_failed "配置に失敗しました（配置後の失敗なら deploy.sh が元の設定へ戻しています。上のログを確認）"
fi
