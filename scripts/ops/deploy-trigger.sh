#!/usr/bin/env bash
# scripts/ops/deploy-trigger.sh - webhook から呼ばれ、対象コミットが本番に載るまで
# auto-deploy.sh を繰り返し起動するラッパー。
#
# なぜ必要か:
#   push webhook はマージ直後に届くが、その時点では CI がまだ実行中で、auto-deploy.sh は
#   「CI 実行中のため次の回へ」で即終了する（状態も残らない）。cron の次回（最大 5 分後）を
#   待たずに反映させるため、ここで状態ファイルを見ながら再試行する。
#
# 終了条件:
#   - lastDeployedCommit が対象 sha になった（または対象 sha を含む後続コミットになった）
#   - failedCommit / blockedCommit が対象 sha になった（失敗・保留は auto-deploy 側の判断。
#     blocked は cron が 5 分ごとに再試行するので、ここでは追わない）
#   - 試行上限（既定 20 回 × 30 秒 = 最大 10 分）
#
# auto-deploy.sh 自体は flock で多重起動を防ぐため、cron と競合しても二重に走らない。
#
# テスト用 env（scripts/ci/test-deploy-trigger.sh）:
#   DEPLOY_TRIGGER_SCRIPT      … 起動するスクリプト（既定: 同じディレクトリの auto-deploy.sh）
#   DEPLOY_TRIGGER_STATE_FILE  … 状態ファイル（既定: /var/lib/mai-push/auto-deploy-state.json）
#   DEPLOY_TRIGGER_PROD_DIR    … 本番ツリー（後続コミット判定用。既定: /var/www/html/koinoyamai.love）
#   DEPLOY_TRIGGER_INTERVAL    … 再試行間隔 秒（既定: 30）
#   DEPLOY_TRIGGER_MAX_TRIES   … 試行上限（既定: 20）
set -uo pipefail

SHA="${1:-}"
if ! [[ "$SHA" =~ ^[0-9a-f]{40}$ ]]; then
    echo "[deploy-trigger] invalid sha: ${SHA:-<empty>}" >&2
    exit 2
fi

SCRIPT="${DEPLOY_TRIGGER_SCRIPT:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/auto-deploy.sh}"
STATE_FILE="${DEPLOY_TRIGGER_STATE_FILE:-/var/lib/mai-push/auto-deploy-state.json}"
PROD_DIR="${DEPLOY_TRIGGER_PROD_DIR:-/var/www/html/koinoyamai.love}"
INTERVAL="${DEPLOY_TRIGGER_INTERVAL:-30}"
MAX_TRIES="${DEPLOY_TRIGGER_MAX_TRIES:-20}"
# auto-deploy.sh の出力の追記先（cron と同じ logs/auto-deploy.log）。以前は /dev/null に捨てていたため、
# webhook 経由の実行が途中で止まっても原因を追えなかった（2026-11-29）。
DEPLOY_LOG="${DEPLOY_TRIGGER_DEPLOY_LOG:-$PROD_DIR/logs/auto-deploy.log}"
# 書けない（ディレクトリが無い・root 所有になった等）ときは /dev/null に落とす。ログのせいでデプロイを止めない
{ : >> "$DEPLOY_LOG"; } 2>/dev/null || DEPLOY_LOG=/dev/null

log() { echo "[$(date '+%F %T')] [deploy-trigger] $*"; }

state_get() {
    [ -f "$STATE_FILE" ] || { echo ""; return; }
    python3 -c "import sys,json; print(json.load(open('$STATE_FILE')).get('$1',''))" 2>/dev/null | tr -d '\r'
}

# auto-deploy.sh は cron と同じ「ほぼ空の環境」で起動する（許可リスト方式）。
#   起動元は webhook を受けた API プロセスで、その環境には PORT=8080 / NODE_ENV=production や本番 .env の値、
#   pm2 --update-env 経由で残った AUTO_DEPLOY_SELF_COPY=1 が入っている。受け継ぐと
#   (1) auto-deploy.sh が本物を一時コピーと誤認して消す（2026-11-29 実事故）
#   (2) auto-deploy.sh の `pm2 restart <app> --update-env` で staging API・ワーカーへ PORT などが移る
#   ため、必要最小限だけを渡す。DEPLOY_TRIGGER_PASS_ENV（空白区切りの変数名）はテスト用の追加の受け渡し。
run_deploy() {
    # AUTO_DEPLOY_CI_UNKNOWN_RETRY=1: マージ直後の GitHub API の一時的な失敗（CI の結果を取れない）を
    # 保留にせず「次の回へ」として扱わせる（この trigger が 30 秒ごとに再試行するため）。cron は付けない
    local args=(PATH="${PATH:-/usr/local/bin:/usr/bin:/bin}" HOME="${HOME:-}" USER="${USER:-}" \
        LOGNAME="${LOGNAME:-}" LANG="${LANG:-C.UTF-8}" AUTO_DEPLOY_CI_UNKNOWN_RETRY=1)
    local v
    for v in ${DEPLOY_TRIGGER_PASS_ENV:-}; do
        [ -n "${!v+x}" ] && args+=("$v=${!v}")
    done
    env -i "${args[@]}" bash "$SCRIPT"
}

log "start: target $SHA (script=$SCRIPT)"
for i in $(seq 1 "$MAX_TRIES"); do
    run_deploy >> "$DEPLOY_LOG" 2>&1 || true

    deployed="$(state_get lastDeployedCommit)"
    if [ "$deployed" = "$SHA" ]; then
        log "deployed: $SHA"
        exit 0
    fi
    # 対象より新しいコミットが先に載った場合も達成とみなす（対象が含まれているかで判定）
    if [ -n "$deployed" ] && [ -d "$PROD_DIR/.git" ] \
        && git -C "$PROD_DIR" merge-base --is-ancestor "$SHA" "$deployed" 2>/dev/null; then
        log "deployed (superseded by $deployed): $SHA"
        exit 0
    fi
    if [ "$(state_get failedCommit)" = "$SHA" ]; then
        log "terminal: $SHA marked as failedCommit by auto-deploy"
        exit 1
    fi
    if [ "$(state_get blockedCommit)" = "$SHA" ]; then
        log "terminal: $SHA marked as blockedCommit by auto-deploy (cron keeps retrying)"
        exit 1
    fi
    [ "$i" -lt "$MAX_TRIES" ] && sleep "$INTERVAL"
done

log "timeout: $SHA not deployed after $MAX_TRIES tries (cron keeps retrying)"
exit 1
