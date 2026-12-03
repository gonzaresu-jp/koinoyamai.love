#!/usr/bin/env bash
# scripts/ops/deploy-trigger.sh の判定テスト
#   代役の auto-deploy（状態ファイルを書き換えるだけ）と使い捨ての状態ファイルで、
#   「載ったら終わる / 失敗・保留が確定したら追わない / 上限で打ち切る」を確かめる。
#   本物の auto-deploy・本番には一切触れない。
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TRIGGER="$ROOT/scripts/ops/deploy-trigger.sh"
W="$(mktemp -d "${TMPDIR:-/tmp}/deploy-trigger-test.XXXXXX")"
trap 'rm -rf "$W"' EXIT

SHA="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
STATE="$W/state.json"
CALLS="$W/calls"
: > "$CALLS"
printf '{"lastDeployedCommit":"","failedCommit":"","blockedCommit":"","status":""}' > "$STATE"

# 代役 auto-deploy: 呼ばれた回数を数え、FAKE_MODE に応じて状態を書き換える
cat > "$W/fake-deploy.sh" <<'EOF'
#!/usr/bin/env bash
n=$(cat "$FAKE_CALLS" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$FAKE_CALLS"
echo "FAKE-RUN $n"
case "$FAKE_MODE" in
  deploy-on-3)
    [ "$n" -ge 3 ] && printf '{"lastDeployedCommit":"%s","failedCommit":"","blockedCommit":"","status":"success"}' "$FAKE_SHA" > "$FAKE_STATE"
    ;;
  blocked)
    printf '{"lastDeployedCommit":"","failedCommit":"","blockedCommit":"%s","status":"prod-dirty"}' "$FAKE_SHA" > "$FAKE_STATE"
    ;;
  failed)
    printf '{"lastDeployedCommit":"","failedCommit":"%s","blockedCommit":"","status":"ci-failed"}' "$FAKE_SHA" > "$FAKE_STATE"
    ;;
  never)
    :
    ;;
  envcheck)
    # 起動元の環境が漏れていないか記録してから「載った」ことにする
    echo "PORT=${PORT:-} NODE_ENV=${NODE_ENV:-} SELF_COPY=${AUTO_DEPLOY_SELF_COPY:-} SECRET=${SOME_SECRET:-} HOME_SET=${HOME:+1} CI_RETRY=${AUTO_DEPLOY_CI_UNKNOWN_RETRY:-}" > "$FAKE_STATE.env"
    printf '{"lastDeployedCommit":"%s","failedCommit":"","blockedCommit":"","status":"success"}' "$FAKE_SHA" > "$FAKE_STATE"
    ;;
esac
exit 0
EOF
chmod +x "$W/fake-deploy.sh"
export FAKE_CALLS="$CALLS" FAKE_STATE="$STATE" FAKE_SHA="$SHA"

fail=0; n=0
check() { # 説明 期待する終了コード 実際の終了コード
    n=$((n + 1))
    if [ "$2" != "$3" ]; then echo "  NG: $1 (expected rc=$2, got rc=$3)"; fail=1; fi
}
check_calls() { # 説明 期待回数
    n=$((n + 1))
    got="$(cat "$CALLS")"
    if [ "$got" != "$2" ]; then echo "  NG: $1 (expected $2 calls, got $got)"; fail=1; fi
}
run_trigger() {
    DEPLOY_TRIGGER_SCRIPT="$W/fake-deploy.sh" DEPLOY_TRIGGER_STATE_FILE="$STATE" \
    DEPLOY_TRIGGER_PROD_DIR="$W/no-such-dir" DEPLOY_TRIGGER_INTERVAL=0 \
    DEPLOY_TRIGGER_MAX_TRIES="${MAX_TRIES:-20}" \
    DEPLOY_TRIGGER_PASS_ENV="FAKE_CALLS FAKE_STATE FAKE_SHA FAKE_MODE" \
    DEPLOY_TRIGGER_DEPLOY_LOG="$W/auto-deploy.log" \
        bash "$TRIGGER" "$SHA" >/dev/null 2>&1
    echo $?
}
reset_case() {
    mode="$1"; tries="${2:-20}"
    : > "$CALLS"
    printf '{"lastDeployedCommit":"","failedCommit":"","blockedCommit":"","status":""}' > "$STATE"
    FAKE_MODE="$mode" MAX_TRIES="$tries" run_trigger
}

# 1. 3 回目で載る → 終了コード 0、呼び出しは 3 回で止まる
rc="$(reset_case deploy-on-3)"
check "3 回目で配置されたら成功で終わる" 0 "$rc"
check_calls "配置されたらそれ以上呼ばない" 3

# 2. blocked が確定 → 終了コード 1、その時点で追わない
rc="$(reset_case blocked)"
check "blocked が確定したら失敗で終わる" 1 "$rc"
check_calls "blocked では 1 回で追わない" 1

# 3. failed が確定 → 終了コード 1、その時点で追わない
rc="$(reset_case failed)"
check "failed が確定したら失敗で終わる" 1 "$rc"
check_calls "failed では 1 回で追わない" 1

# 4. 永遠に載らない → 上限（3 回）で打ち切り、終了コード 1
rc="$(reset_case never 3)"
check "載らなければ上限で打ち切る" 1 "$rc"
check_calls "上限の回数だけ呼ぶ" 3

# 5. 不正な sha → 終了コード 2、代役は呼ばない
printf 0 > "$CALLS"
DEPLOY_TRIGGER_SCRIPT="$W/fake-deploy.sh" DEPLOY_TRIGGER_STATE_FILE="$STATE" \
DEPLOY_TRIGGER_INTERVAL=0 bash "$TRIGGER" "not-a-sha" >/dev/null 2>&1
check "不正な sha は終了コード 2" 2 "$?"
check_calls "不正な sha では呼ばない" 0

# 6. 起動元（webhook を受けた API プロセス）の環境を auto-deploy に渡さない（2026-11-29 実事故）
#    PORT / NODE_ENV / 本番 .env の値 / AUTO_DEPLOY_SELF_COPY は漏れず、HOME などの最小限だけ渡る
rm -f "$STATE.env"
rc="$(PORT=8080 NODE_ENV=production AUTO_DEPLOY_SELF_COPY=1 SOME_SECRET=s3cr3t reset_case envcheck)"
check "envcheck は配置されて成功で終わる" 0 "$rc"
envline="$(cat "$STATE.env" 2>/dev/null)"
n=$((n + 1))
if [ "$envline" != "PORT= NODE_ENV= SELF_COPY= SECRET= HOME_SET=1 CI_RETRY=1" ]; then
    echo "  NG: 起動元の環境が auto-deploy に漏れている: ${envline:-<記録なし>}"; fail=1
fi

# 7. routes/deploy-hook.js の childEnv も許可リスト（PORT・秘密値・AUTO_DEPLOY_* を渡さない）
n=$((n + 1))
if ! node -e '
const { childEnv } = require(process.argv[1]);
const out = childEnv({ PATH: "/bin", HOME: "/h", PORT: "8080", NODE_ENV: "production", AUTO_DEPLOY_SELF_COPY: "1", NOTIFY_API_TOKEN: "x" });
const keys = Object.keys(out).sort().join(",");
if (keys !== "HOME,PATH") { console.error(keys); process.exit(1); }
' "$ROOT/routes/deploy-hook.js"; then
    echo "  NG: deploy-hook.js の childEnv が許可リスト以外を渡している"; fail=1
fi

# 8. auto-deploy の出力を捨てずにログ（cron と同じ auto-deploy.log）へ追記する
: > "$W/auto-deploy.log"
reset_case deploy-on-3 >/dev/null
n=$((n + 1))
if [ "$(grep -c '^FAKE-RUN ' "$W/auto-deploy.log")" != "3" ]; then
    echo "  NG: auto-deploy の出力がログに残っていない（$(wc -l < "$W/auto-deploy.log") 行）"; fail=1
fi

# 9. deploy-hook は setsid -f で API（pm2）のプロセスツリーから切り離して起動する
#    （API の子のままだと、auto-deploy の pm2 restart mai-push-api でデプロイ自身が殺される）
n=$((n + 1))
if ! node -e '
const { triggerCommand } = require(process.argv[1]);
const [cmd, args] = triggerCommand("a".repeat(40));
if (cmd !== "setsid" || args[0] !== "-f" || args[1] !== "bash" || !/deploy-trigger\.sh$/.test(args[2])) { console.error(cmd, args); process.exit(1); }
' "$ROOT/routes/deploy-hook.js"; then
    echo "  NG: deploy-hook.js が setsid -f で deploy-trigger を起動していない"; fail=1
fi

if [ "$fail" -ne 0 ]; then
    echo "[test-deploy-trigger] 失敗" >&2
    exit 1
fi
echo "[test-deploy-trigger] OK（${n} 件）"
