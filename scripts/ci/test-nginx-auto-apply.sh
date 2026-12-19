#!/usr/bin/env bash
# scripts/nginx/auto-apply.sh の判定テスト
#   使い捨ての「GitHub 役」リポジトリ・root クローン・状態ファイルと、代役の deploy.sh（呼ばれ方を記録するだけ）で、
#   「自動デプロイが済んだコミットだけ / 差分があるときだけ配置 / 失敗は再試行しない / メンテナンス中は保留」を確かめる。
#   本物の nginx・/etc には一切触れない。
set -uo pipefail
# 呼び出し元から GIT_DIR などを引き継ぐと、git -C で指したリポジトリではなく別の（本物の）リポジトリを操作してしまう。
# 2026-12-03 実事故: GIT_DIR が設定された環境でauto-deploy の判定テストが動き、使い捨てのつもりの init --bare・コミット・push が
#   本物のリポジトリに入った（main へ A / B / 「fix "quoted" title」 を push した。本番の .git/config が core.bare=true になったのも同じ経路と推定）。
unset $(git rev-parse --local-env-vars 2>/dev/null)
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
APPLY="$ROOT/scripts/nginx/auto-apply.sh"
W="$(mktemp -d "${TMPDIR:-/tmp}/nginx-auto-apply-test.XXXXXX")"
trap 'rm -rf "$W"' EXIT

PASS=0; FAIL=0
ok() { if [ "$2" = "0" ]; then PASS=$((PASS + 1)); echo "  ok   $1"; else FAIL=$((FAIL + 1)); echo "  FAIL $1 ${3:-}"; fi; }

export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid
git init -q -b main "$W/origin"
mkdir -p "$W/origin/scripts/nginx"
echo v1 > "$W/origin/scripts/nginx/marker"
git -C "$W/origin" add -A && git -C "$W/origin" commit -qm c1
C1="$(git -C "$W/origin" rev-parse HEAD)"
git clone -q "$W/origin" "$W/clone"

mkdir -p "$W/state" "$W/nginx"
DEPLOY_STATE="$W/auto-deploy-state.json"
printf 'TAILNET_ADMIN_SECRET=s3cr3t-value\nAUTO_DEPLOY_STATE=%s\n' "$DEPLOY_STATE" > "$W/conf.env"
CALLS="$W/calls"

# 代役 deploy.sh: 引数を記録。FAKE_DIFF=1 なら dry-run で「差分あり」、FAKE_FAIL=1 なら --apply が失敗
cat > "$W/fake-deploy.sh" <<'EOF'
#!/usr/bin/env bash
echo "${1:-dry-run} $(cat "$PWD_CLONE/scripts/nginx/marker")" >> "$FAKE_CALLS"
if [ "${1:-}" = "--apply" ]; then
  [ "${NGINX_DEPLOY_PINNED:-}" = 1 ] || { echo "PINNED が渡っていない"; exit 1; }
  if [ "${FAKE_FAIL:-0}" = 1 ]; then echo "nginx: invalid value \"s3cr3t-value\""; exit 1; fi
  exit 0
fi
if [ "${FAKE_DIFF:-0}" = 1 ]; then echo "  差分あり: nginx.conf"; else echo "  一致: nginx.conf"; fi
EOF

run() {
  : > "$CALLS"
  NGINX_AUTO_TEST=1 NGINX_AUTO_CONF="$W/conf.env" NGINX_AUTO_STATE_DIR="$W/state" NGINX_AUTO_CLONE="$W/clone" \
    NGINX_AUTO_SELF="$W/none" NGINX_DIR="$W/nginx" NGINX_AUTO_DEPLOY_SH="$W/fake-deploy.sh" \
    NGINX_AUTO_NO_BACKOFF="${NO_BACKOFF-1}" FAKE_CALLS="$CALLS" PWD_CLONE="$W/clone" "$@" bash "$APPLY" > "$W/out" 2>&1
  echo $?
}
deployed() { printf '{"lastDeployedCommit":"%s","failedCommit":"","status":"success"}' "$1" > "$DEPLOY_STATE"; }
status() { grep -o '"result":"[a-z-]*"' "$W/state/status.json" 2>/dev/null | cut -d'"' -f4; }

echo "[nginx auto-apply]"
rm -f "$DEPLOY_STATE"
rc=$(run env)
ok "自動デプロイの状態ファイルが無ければ待つ（waiting-deploy を記録）" "$([ "$rc" = 0 ] && [ ! -s "$CALLS" ] && [ "$(status)" = waiting-deploy ] && echo 0 || echo 1)" "rc=$rc"

deployed ""
rc=$(run env)
ok "自動デプロイがまだのコミットには触らない" "$([ "$rc" = 0 ] && [ ! -s "$CALLS" ] && echo 0 || echo 1)" "rc=$rc calls=$(cat "$CALLS")"

deployed "$C1"
rc=$(run env FAKE_DIFF=0)
ok "差分が無ければ配置しない（dry-run だけ）・済みとして記録" "$([ "$rc" = 0 ] && [ "$(cat "$CALLS")" = "dry-run v1" ] && [ "$(status)" = unchanged ] && echo 0 || echo 1)" "$(cat "$CALLS")"
rc=$(run env FAKE_DIFF=1)
ok "済みのコミットは 2 回目以降なにもしない" "$([ "$rc" = 0 ] && [ ! -s "$CALLS" ] && echo 0 || echo 1)"

commit() { echo "$1" > "$W/origin/scripts/nginx/marker"; git -C "$W/origin" commit -qam "$1"; git -C "$W/origin" rev-parse HEAD; }
C2="$(commit v2)"
rc=$(run env FAKE_DIFF=1)
ok "origin/main が自動デプロイより先に進んでいる間は待つ" "$([ "$rc" = 0 ] && [ ! -s "$CALLS" ] && echo 0 || echo 1)"

deployed "$C2"
rc=$(run env FAKE_DIFF=1)
ok "差分があれば、自動デプロイ済みのコミットのテンプレートで配置する（deploy.sh に PINNED を渡す）" "$([ "$rc" = 0 ] && [ "$(tr '
' '|' < "$CALLS")" = "dry-run v2|--apply v2|" ] && [ "$(status)" = applied ] && echo 0 || echo 1)" "$(tr '
' '|' < "$CALLS")"

C3="$(commit v3)"; deployed "$C3"
rc=$(run env FAKE_DIFF=1 FAKE_FAIL=1)
ok "配置に失敗したら retrying を記録" "$([ "$rc" != 0 ] && [ "$(status)" = retrying ] && echo 0 || echo 1)" "rc=$rc status=$(status)"
ok "ログに秘密値を出さない（伏せ字）" "$(grep -q 's3cr3t-value' "$W/out" && echo 1 || echo 0)" "$(grep -m1 invalid "$W/out")"
rc=$(run env FAKE_DIFF=1)
ok "一時的な失敗は次の回に再試行して配置できる" "$([ "$rc" = 0 ] && grep -q -- '--apply v3' "$CALLS" && [ "$(status)" = applied ] && echo 0 || echo 1)" "rc=$rc"

C4="$(commit v4)"; deployed "$C4"
run env FAKE_DIFF=1 FAKE_FAIL=1 >/dev/null
NO_BACKOFF="" ; rc=$(run env FAKE_DIFF=1); unset NO_BACKOFF
ok "失敗の直後は間隔を空ける（すぐには再試行しない）" "$([ "$rc" = 0 ] && [ ! -s "$CALLS" ] && echo 0 || echo 1)" "rc=$rc"
ok "status に何回目かが出る" "$(grep -q '1/6 回目' "$W/state/status.json" && echo 0 || echo 1)"
for i in 2 3 4 5 6; do run env FAKE_DIFF=1 FAKE_FAIL=1 >/dev/null; done
ok "status の回数表示が更新される・6 回失敗したら failed を記録" "$([ "$(status)" = failed ] && grep -q '6 回失敗' "$W/state/status.json" && echo 0 || echo 1)" "$(cat "$W/state/status.json")"
rc=$(run env FAKE_DIFF=1)
ok "6 回失敗したコミットは再試行しない" "$([ "$rc" = 0 ] && [ ! -s "$CALLS" ] && echo 0 || echo 1)"

C5="$(commit v5)"; deployed "$C5"
mkdir -p "$W/nginx/snippets"; touch "$W/nginx/snippets/maintenance.conf"
rc=$(run env FAKE_DIFF=1)
ok "メンテナンス ON の間は配置しない（保留）" "$([ "$rc" = 0 ] && [ ! -s "$CALLS" ] && [ "$(status)" = waiting-maintenance ] && echo 0 || echo 1)"
rm -f "$W/nginx/snippets/maintenance.conf"
rc=$(run env FAKE_DIFF=1)
ok "メンテナンス解除後に自動で配置する" "$([ "$rc" = 0 ] && grep -q -- '--apply v5' "$CALLS" && echo 0 || echo 1)"

# 自動デプロイの状態ファイルに origin/main ではないコミットが書かれていても使わない（未適用の新コミットがある状態で確かめる）
C6="$(commit v6)"
deployed "0123456789abcdef0123456789abcdef01234567"
rc=$(run env FAKE_DIFF=1)
ok "状態ファイルのコミットが origin/main と違えば何もしない（任意のコミットを選ばせない）" "$([ "$rc" = 0 ] && [ ! -s "$CALLS" ] && [ "$(status)" = waiting-deploy ] && echo 0 || echo 1)"

# 状態ファイルが通常ファイルでなければ読まない（シンボリックリンク・FIFO で止められない）
rm -f "$DEPLOY_STATE"; mkfifo "$DEPLOY_STATE"
rc=$(timeout 20 bash -c "$(declare -f run); W='$W' CALLS='$CALLS' APPLY='$APPLY' run env FAKE_DIFF=1")
ok "状態ファイルが FIFO でも止まらない" "$([ "$rc" = 0 ] && [ ! -s "$CALLS" ] && echo 0 || echo 1)" "rc=$rc"
rm -f "$DEPLOY_STATE"
printf '{"lastDeployedCommit":"%s"}' "$C6" > "$W/real-state.json"; ln -s "$W/real-state.json" "$DEPLOY_STATE"
rc=$(run env FAKE_DIFF=1)
ok "状態ファイルがシンボリックリンクなら読まない" "$([ "$rc" = 0 ] && [ ! -s "$CALLS" ] && echo 0 || echo 1)"
rm -f "$DEPLOY_STATE"

# テスト以外では差し替え用の環境変数を受け付けない（root でない実行は止まる）
out="$(NGINX_AUTO_CONF="$W/conf.env" bash "$APPLY" 2>&1)"; rc=$?
ok "NGINX_AUTO_TEST が無ければ差し替えを受け付けず、root 以外は止まる" "$([ "$(id -u)" = 0 ] || { [ "$rc" != 0 ] && echo "$out" | grep -q 'root で実行'; } && echo 0 || echo 1)" "$out"

ok "状態は誰でも読める（0644）" "$([ "$(stat -c %a "$W/state/status.json")" = 644 ] && echo 0 || echo 1)"

# deploy.sh: root で実行しても git は持ち主として動かす（2026-12-02 実事故の再発防止）
ok "deploy.sh の git はすべて rgit（持ち主として実行）経由" "$(grep -nE '^[^#]*\bgit -C "\$REPO_ROOT"' "$ROOT/scripts/nginx/deploy.sh" | grep -v '^[0-9]*:rgit()' | grep -q . && echo 1 || echo 0)"
ok "install は固定 URL から取得し、本番ツリーの origin を使わない" "$(grep -q '^SOURCE_URL="https://github.com/gonzaresu-jp/koinoyamai.love.git"' "$ROOT/scripts/nginx/install-auto-apply.sh" && ! grep -q 'remote get-url' "$ROOT/scripts/nginx/install-auto-apply.sh" && echo 0 || echo 1)"
ok "install は root クローン以外から実行すると止まる" "$(grep -q 'root 専用クローンから実行してください' "$ROOT/scripts/nginx/install-auto-apply.sh" && echo 0 || echo 1)"
ok "install は auto-apply と同じロックを取る" "$(grep -q 'flock -w' "$ROOT/scripts/nginx/install-auto-apply.sh" && echo 0 || echo 1)"
ok "deploy.sh は配置中に中断されたらバックアップへ戻す" "$(grep -q "trap .*restore_from_backup.* TERM INT HUP" "$ROOT/scripts/nginx/deploy.sh" && echo 0 || echo 1)"
ok "service に TimeoutStartSec がある（止まっても次の回が動く）" "$(grep -q '^TimeoutStartSec=' "$ROOT/scripts/nginx/install-auto-apply.sh" && echo 0 || echo 1)"
# nginx を変更する root の経路は root 専用のロック（auto-apply と同じ）を共有し、一般ユーザー用の deploy.lock を使わない
#   （root が deploy.lock を作ると root 所有になり、auto-deploy / update-subscribers が恒久的に止まる。PR #299 レビュー B1）
NGINX_LOCK='/var/lib/koinoyamai-nginx/lock'
ok "apply-maintenance は auto-apply と同じ nginx ロックを取る" "$(grep -q "^NGINX_LOCK_FILE=\"$NGINX_LOCK\"" "$ROOT/scripts/nginx/apply-maintenance.sh" && grep -q 'flock -w' "$ROOT/scripts/nginx/apply-maintenance.sh" && echo 0 || echo 1)"
ok "deploy.sh --apply も同じ nginx ロックを取る" "$(grep -q "NGINX_LOCK_FILE=\"$NGINX_LOCK\"" "$ROOT/scripts/nginx/deploy.sh" && echo 0 || echo 1)"
ok "auto-apply のロックは同じパス（STATE_DIR/lock）" "$(grep -q '^STATE_DIR="\${NGINX_AUTO_STATE_DIR:-/var/lib/koinoyamai-nginx}"' "$APPLY" && grep -q 'exec 9>"\$STATE_DIR/lock"' "$APPLY" && echo 0 || echo 1)"
# （コメント中の説明は数えない。実際に開く・取る行だけを見る）
ok "nginx 系は一般ユーザー用の deploy.lock を使わない" "$(grep -lE '^[^#]*deploy\.lock' "$ROOT"/scripts/nginx/*.sh 2>/dev/null | grep -q . && echo 1 || echo 0)"
am_lock="$(grep -n '^exec 9>"\$NGINX_LOCK_FILE"' "$ROOT/scripts/nginx/apply-maintenance.sh" | head -1 | cut -d: -f1)"
am_root="$(grep -n 'id -u)" -eq 0' "$ROOT/scripts/nginx/apply-maintenance.sh" | head -1 | cut -d: -f1)"
am_args="$(grep -n '^  \*) echo "usage' "$ROOT/scripts/nginx/apply-maintenance.sh" | head -1 | cut -d: -f1)"
ok "apply-maintenance は引数検証・root 確認の後にロックを取る" "$([ -n "$am_lock" ] && [ -n "$am_root" ] && [ -n "$am_args" ] && [ "$am_lock" -gt "$am_root" ] && [ "$am_lock" -gt "$am_args" ] && echo 0 || echo 1)"
ok "deploy.sh は auto-apply から呼ばれたとき（PINNED）ロックを取り直さない" "$(grep -q 'NGINX_DEPLOY_PINNED:-}" != "1" ]; then' "$ROOT/scripts/nginx/deploy.sh" && echo 0 || echo 1)"
ok "一般ユーザー用の deploy.lock は auto-deploy と update-subscribers だけが使う" "$(diff <(grep -rlE '^[^#]*deploy\.lock' "$ROOT/scripts" --include='*.sh' | grep -v '/scripts/ci/' | sed "s#^$ROOT/##" | sort) <(printf '%s\n' scripts/ops/auto-deploy.sh scripts/ops/update-subscribers-and-commit.sh) >/dev/null && echo 0 || echo 1)"
for f in auto-apply.sh install-auto-apply.sh deploy.sh apply-maintenance.sh; do
  bash -n "$ROOT/scripts/nginx/$f"; ok "構文: $f" "$?"
done

echo "結果: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
