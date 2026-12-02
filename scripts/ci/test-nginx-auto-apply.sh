#!/usr/bin/env bash
# scripts/nginx/auto-apply.sh の判定テスト
#   使い捨ての「GitHub 役」リポジトリ・root クローン・状態ファイルと、代役の deploy.sh（呼ばれ方を記録するだけ）で、
#   「自動デプロイが済んだコミットだけ / 差分があるときだけ配置 / 失敗は再試行しない / メンテナンス中は保留」を確かめる。
#   本物の nginx・/etc には一切触れない。
set -uo pipefail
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
printf 'TAILNET_ADMIN_SECRET=x\nAUTO_DEPLOY_STATE=%s\n' "$DEPLOY_STATE" > "$W/conf.env"
CALLS="$W/calls"

# 代役 deploy.sh: 引数を記録。FAKE_DIFF=1 なら dry-run で「差分あり」、FAKE_FAIL=1 なら --apply が失敗
cat > "$W/fake-deploy.sh" <<'EOF'
#!/usr/bin/env bash
echo "${1:-dry-run} $(cat "$PWD_CLONE/scripts/nginx/marker")" >> "$FAKE_CALLS"
if [ "${1:-}" = "--apply" ]; then [ "${FAKE_FAIL:-0}" = 1 ] && exit 1; exit 0; fi
if [ "${FAKE_DIFF:-0}" = 1 ]; then echo "  差分あり: nginx.conf"; else echo "  一致: nginx.conf"; fi
EOF

run() {
  : > "$CALLS"
  NGINX_AUTO_TEST=1 NGINX_AUTO_CONF="$W/conf.env" NGINX_AUTO_STATE_DIR="$W/state" NGINX_AUTO_CLONE="$W/clone" \
    NGINX_AUTO_SELF="$W/none" NGINX_DIR="$W/nginx" NGINX_AUTO_DEPLOY_SH="$W/fake-deploy.sh" \
    FAKE_CALLS="$CALLS" PWD_CLONE="$W/clone" "$@" bash "$APPLY" > "$W/out" 2>&1
  echo $?
}
deployed() { printf '{"lastDeployedCommit":"%s","failedCommit":"","status":"success"}' "$1" > "$DEPLOY_STATE"; }
status() { grep -o '"result":"[a-z-]*"' "$W/state/status.json" 2>/dev/null | cut -d'"' -f4; }

echo "[nginx auto-apply]"
deployed ""
rc=$(run env)
ok "自動デプロイがまだのコミットには触らない" "$([ "$rc" = 0 ] && [ ! -s "$CALLS" ] && echo 0 || echo 1)" "rc=$rc calls=$(cat "$CALLS")"

deployed "$C1"
rc=$(run env FAKE_DIFF=0)
ok "差分が無ければ配置しない（dry-run だけ）・済みとして記録" "$([ "$rc" = 0 ] && [ "$(cat "$CALLS")" = "dry-run v1" ] && [ "$(status)" = unchanged ] && echo 0 || echo 1)" "$(cat "$CALLS")"
rc=$(run env FAKE_DIFF=1)
ok "済みのコミットは 2 回目以降なにもしない" "$([ "$rc" = 0 ] && [ ! -s "$CALLS" ] && echo 0 || echo 1)"

echo v2 > "$W/origin/scripts/nginx/marker"; git -C "$W/origin" commit -qam c2
C2="$(git -C "$W/origin" rev-parse HEAD)"
rc=$(run env FAKE_DIFF=1)
ok "origin/main が自動デプロイより先に進んでいる間は待つ" "$([ "$rc" = 0 ] && [ ! -s "$CALLS" ] && echo 0 || echo 1)"

deployed "$C2"
rc=$(run env FAKE_DIFF=1)
ok "差分があれば、自動デプロイ済みのコミットのテンプレートで配置する" "$([ "$rc" = 0 ] && [ "$(tr '\n' '|' < "$CALLS")" = "dry-run v2|--apply v2|" ] && [ "$(status)" = applied ] && echo 0 || echo 1)" "$(tr '\n' '|' < "$CALLS")"

echo v3 > "$W/origin/scripts/nginx/marker"; git -C "$W/origin" commit -qam c3
C3="$(git -C "$W/origin" rev-parse HEAD)"
deployed "$C3"
rc=$(run env FAKE_DIFF=1 FAKE_FAIL=1)
ok "配置に失敗したら失敗として記録" "$([ "$rc" != 0 ] && [ "$(status)" = failed ] && echo 0 || echo 1)" "rc=$rc"
rc=$(run env FAKE_DIFF=1)
ok "失敗したコミットは再試行しない" "$([ "$rc" = 0 ] && [ ! -s "$CALLS" ] && echo 0 || echo 1)"

echo v4 > "$W/origin/scripts/nginx/marker"; git -C "$W/origin" commit -qam c4
C4="$(git -C "$W/origin" rev-parse HEAD)"
deployed "$C4"
mkdir -p "$W/nginx/snippets"; touch "$W/nginx/snippets/maintenance.conf"
rc=$(run env FAKE_DIFF=1)
ok "メンテナンス ON の間は配置しない（保留）" "$([ "$rc" = 0 ] && [ ! -s "$CALLS" ] && [ "$(status)" = waiting-maintenance ] && echo 0 || echo 1)"
rm -f "$W/nginx/snippets/maintenance.conf"
rc=$(run env FAKE_DIFF=1)
ok "メンテナンス解除後に自動で配置する" "$([ "$rc" = 0 ] && grep -q -- '--apply v4' "$CALLS" && echo 0 || echo 1)"

# 自動デプロイの状態ファイルに origin/main ではないコミットが書かれていても使わない
git -C "$W/clone" fetch -q origin
deployed "0123456789abcdef0123456789abcdef01234567"
rc=$(run env FAKE_DIFF=1)
ok "状態ファイルのコミットが origin/main と違えば何もしない（任意のコミットを選ばせない）" "$([ "$rc" = 0 ] && [ ! -s "$CALLS" ] && echo 0 || echo 1)"

ok "状態は誰でも読める（0644）" "$([ "$(stat -c %a "$W/state/status.json")" = 644 ] && echo 0 || echo 1)"

# deploy.sh: root で実行しても git は持ち主として動かす（2026-12-02 実事故の再発防止）
ok "deploy.sh の git はすべて rgit（持ち主として実行）経由" "$(grep -nE '^[^#]*\bgit -C "\$REPO_ROOT"' "$ROOT/scripts/nginx/deploy.sh" | grep -v '^[0-9]*:rgit()' | grep -q . && echo 1 || echo 0)"
for f in auto-apply.sh install-auto-apply.sh deploy.sh; do
  bash -n "$ROOT/scripts/nginx/$f"; ok "構文: $f" "$?"
done

echo "結果: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
