#!/bin/bash
# 自動デプロイパイプライン: main の新コミットを検知し、CI 確認 → staging → smoke test → 本番に反映する
#
# cron: */5 * * * * /var/www/html/koinoyamai.love/scripts/ops/auto-deploy.sh >> /var/www/html/koinoyamai.love/logs/auto-deploy.log 2>&1
#
# 前提:
#   - staging ツリーは /home/yuzuki/koinoyamai.love-test（canonical。ローカルの staging ブランチを使う）
#   - 本番ツリーは /var/www/html/koinoyamai.love（main）
#   - pm2 で mai-push-api / mai-push-worker / discord-bot / mai-push-api-test が稼働中
#   - gh がログイン済み（CI の結果を参照する）
#
# 安全弁（AGENTS.md §6.3.6）:
#   - 多重起動しない（flock）。新コミットが無ければ何もしない
#   - そのコミットの CI が成功していなければ配置しない（実行中なら次の回へ、失敗なら止めて通知）
#   - staging / 本番の作業ツリーに未コミットの変更があれば止める（reset --hard で消さない）
#   - 本番ツリーに origin/main に無いコミット（push 失敗で溜まった cron のデータ等）があれば止める
#   - 本番は fast-forward でのみ進める
#   - staging で node_modules 乖離があれば npm-deploy.sh --apply で同期する（失敗時は本番に触らず fail_commit）
#   - staging で smoke test が失敗したら本番には触らない
#   - 本番で smoke test が失敗したらロールバック（前コミットに戻し API とワーカーを再起動）
#   - 失敗したコミットは記録し、新しいコミットが来るまで再試行しない（5 分ごとの再起動・通知の連発を防ぐ）
#   - 全ステップで Discord 通知（Bot トークンはコマンド引数に出さない）
set -uo pipefail

# 呼び出し元から GIT_DIR などを引き継ぐと、git -C で指したリポジトリではなく別の（本物の）リポジトリを操作してしまう。
# フックや worktree の中から起動されたときに起きうる（2026-12-03 の事故は判定テスト側で起きた。本体も同じ穴をふさぐ）。
unset $(git rev-parse --local-env-vars 2>/dev/null)

# 本番ツリーを更新すると、実行中のこのファイル自体も書き換わる。bash はスクリプトを少しずつ読むため、
# 途中で変わると新しいファイルの途中から実行が続いてしまう。一時コピーに移ってから実行する。
#
# 「自分が一時コピーか」は**実行中のパス（$0）で判定する**。以前は環境変数 AUTO_DEPLOY_SELF_COPY=1 で
# 判定していたが、コピー実行中の `pm2 restart --update-env` でその変数が API プロセスに残り、webhook
# （routes/deploy-hook.js → deploy-trigger.sh）から起動された本物がコピー扱いになって、終了時の trap で
# **本物の auto-deploy.sh を消した**（2026-11-29 07:43 実事故。docs/agents/INCIDENTS.md）。
# 消すのも /tmp/auto-deploy.XXXXXX（mktemp の形）に一致するときだけにする。
unset AUTO_DEPLOY_SELF_COPY  # 旧方式の名残。これ以上 pm2 --update-env で足さない（既に入った値は消えない点に注意）
case "$0" in
    /tmp/auto-deploy.??????) ;;
    *)
        self_copy="$(mktemp /tmp/auto-deploy.XXXXXX)" && cp "$0" "$self_copy" \
            && exec bash "$self_copy" "$@"
        echo "[auto-deploy] 一時コピーを作れないため中止" >&2
        exit 1
        ;;
esac
trap 'case "$0" in /tmp/auto-deploy.??????) rm -f "$0" ;; esac' EXIT

# webhook 経由の目印（deploy-trigger.sh が付ける）。ローカル変数に取ってから環境からは消す。
# 残すと `pm2 restart --update-env` で常駐プロセスに移り、そこから起動された実行で CI 不明の保留・通知が
# 黙って出なくなる（AUTO_DEPLOY_SELF_COPY と同じ事故の形）。一時コピーへの exec の後なので、コピーにも届いている
CI_UNKNOWN_RETRY="${AUTO_DEPLOY_CI_UNKNOWN_RETRY:-}"
unset AUTO_DEPLOY_CI_UNKNOWN_RETRY

# AUTO_DEPLOY_* は判定テスト（scripts/ci/test-auto-deploy.sh）が使い捨てのツリーに差し替えるためのもの
PROD_DIR="${AUTO_DEPLOY_PROD_DIR:-/var/www/html/koinoyamai.love}"
STG_DIR="${AUTO_DEPLOY_STG_DIR:-/home/yuzuki/koinoyamai.love-test}"
STATE_FILE="${AUTO_DEPLOY_STATE_FILE:-/var/lib/mai-push/auto-deploy-state.json}"
# deploy.lock は一般ユーザーで動く本番ツリー更新（auto-deploy / update-subscribers-and-commit.sh）専用。
# root で動く nginx 系（apply-maintenance.sh / nginx/deploy.sh / auto-apply.sh）は別のロックを使う
# （root が作ると root 所有になり、一般ユーザー側が開けずに止まり続けるため）。
LOCK_FILE="${AUTO_DEPLOY_LOCK_FILE:-/var/lib/mai-push/deploy.lock}"
NODE_BIN="${NODE_BIN:-$HOME/.nvm/versions/node/v24.22.3/bin/node}"
[ -x "$NODE_BIN" ] || NODE_BIN="node"
SMOKE_TIMEOUT=15
WORKER_HEALTH="http://127.0.0.1:3002/api/health/live"
REQUIRED_CI_CHECKS="${AUTO_DEPLOY_REQUIRED_CI_CHECKS:-検査（scripts/ci/check.sh）}"

log() { echo "[$(date '+%F %T')] $*"; }

# --- 多重起動の防止（npm-deploy などで 5 分を超えると次の cron と重なる）---
mkdir -p "$(dirname "$LOCK_FILE")"
if ! { exec 9>"$LOCK_FILE"; } 2>/dev/null; then
    # 開けないまま flock すると「前回の実行中」と誤認して黙ってスキップし続ける
    log "ERROR: ロックファイルを開けない（$LOCK_FILE）。権限を確認してください"
    exit 1
fi
if ! flock -n 9; then
    log "前回の実行が続いているためスキップ"
    exit 0
fi

env_val() {
    grep -m1 "^$1=" "$PROD_DIR/.env" 2>/dev/null | cut -d= -f2- | tr -d "\"'" | tr -d ' \r\n'
}
DISCORD_BOT_TOKEN="${DISCORD_BOT_TOKEN:-$(env_val DISCORD_BOT_TOKEN)}"
DISCORD_CHANNEL_ID="${DISCORD_CHANNEL_ID:-$(env_val DISCORD_CHANNEL_ID)}"
HOSTNAME=$(hostname)

send_alert() {
    local level="$1" title="$2" desc="$3"
    [ -z "$DISCORD_BOT_TOKEN" ] || [ -z "$DISCORD_CHANNEL_ID" ] && return 0
    local color=3066993
    [ "$level" = "ERROR" ] && color=16711680
    [ "$level" = "WARN" ] && color=16776960
    # 本文の JSON は python で組み立てる（コミットメッセージの改行や " で JSON が壊れて通知が届かなくなるため）。
    # 呼び出し側の "\\n" は改行として扱う。
    # トークンを curl の引数に渡すと ps から見える（AGENTS.md §3）。組み込みの printf から設定（-K）として渡す
    AD_TITLE="$title" AD_DESC="$desc" AD_COLOR="$color" AD_HOST="$HOSTNAME" python3 -c '
import json, os, datetime
print(json.dumps({"embeds": [{
    "title": os.environ["AD_TITLE"],
    "description": os.environ["AD_DESC"].replace("\\n", "\n")[:4000],
    "color": int(os.environ["AD_COLOR"]),
    "footer": {"text": "Host: " + os.environ["AD_HOST"] + " | auto-deploy"},
    "timestamp": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
}]}, ensure_ascii=True))' | curl -s \
         -K <(printf 'header = "Authorization: Bot %s"\n' "$DISCORD_BOT_TOKEN") \
         -H "Content-Type: application/json" \
         -H "User-Agent: mai-push-auto-deploy (https://koinoyamai.love, 1.0)" \
         -X POST "https://discord.com/api/v10/channels/$DISCORD_CHANNEL_ID/messages" \
         --data-binary @- > /dev/null 2>&1
}

# --- 状態ファイルの読み書き ---
#   lastDeployedCommit … 最後に本番へ出したコミット
#   failedCommit       … コミット自体が悪くて失敗したもの（CI 失敗・smoke 失敗・ロールバック）。
#                        同じコミットは再試行しない（新しいコミットが来たら再開）。手動で再試行するには
#                        状態ファイルの failedCommit を空にする（docs/agents/06-automation.md §6.3.6）
#   blockedCommit / status … 環境の都合で保留したもの（CI 結果を取れない・ツリーが dirty・未 push のコミット）。
#                        毎回再試行し、通知は「コミットと理由」が変わったときだけ出す
STATE_JSON=""
state_get() {
    printf '%s' "$STATE_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin).get('$1',''))" 2>/dev/null | tr -d '\r'
}
save_state() { # lastDeployed failedCommit status [blockedCommit]
    local tmp
    # 書けなかったことを隠さない（成功を記録できないと、同じコミットを次の回に再配置してしまう）
    if ! mkdir -p "$(dirname "$STATE_FILE")" 2>/dev/null || ! tmp="$(mktemp "${STATE_FILE}.XXXXXX" 2>/dev/null)"; then
        log "ERROR: 状態ファイルの一時ファイルを作れない（$STATE_FILE）"
        return 1
    fi
    if ! printf '{"lastDeployedCommit":"%s","failedCommit":"%s","blockedCommit":"%s","status":"%s","lastAttempt":"%s"}\n' \
            "$1" "$2" "${4:-}" "$3" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$tmp" \
        || ! mv -f "$tmp" "$STATE_FILE"; then
        rm -f "$tmp"
        log "ERROR: 状態ファイルを書けない（$STATE_FILE。status=$3）"
        return 1
    fi
}
if [ -f "$STATE_FILE" ]; then STATE_JSON="$(cat "$STATE_FILE")"; else STATE_JSON='{}'; fi

# コミットが悪くて失敗: 記録して止める（同じコミットでは二度と試さず、通知も 1 回だけ）
fail_commit() { # status title desc
    save_state "$LAST_DEPLOYED" "$REMOTE_HEAD" "$1"
    send_alert "ERROR" "$2" "$3"
    exit 1
}
# 環境の都合で保留: 次の回にまた試す。通知は同じコミット・同じ理由では 1 回だけ
block_commit() { # status title desc
    local prev_blocked prev_status
    prev_blocked="$(state_get blockedCommit)"; prev_status="$(state_get status)"
    save_state "$LAST_DEPLOYED" "$(state_get failedCommit)" "$1" "$REMOTE_HEAD"
    if [ "$prev_blocked" != "$REMOTE_HEAD" ] || [ "$prev_status" != "$1" ]; then
        send_alert "WARN" "$2" "$3\\n解消すれば次の回（5 分以内）に自動で再試行します。"
    fi
    exit 1
}

# --- smoke test ---
# 戻り値: 0=pass, 1=fail
smoke_test() {
    local base="$1" label="$2"
    local ok=1
    # 1. health endpoint
    local health_code
    health_code=$(curl -s -o /dev/null -w "%{http_code}" --max-time "$SMOKE_TIMEOUT" "$base/api/health" 2>&1)
    if [ "$health_code" != "200" ]; then
        log "smoke FAIL ($label): /api/health returned $health_code"
        ok=0
    fi
    # 2. archive search (basic)
    local archive_code
    archive_code=$(curl -s -o /dev/null -w "%{http_code}" --max-time "$SMOKE_TIMEOUT" "$base/api/archive/videos?limit=1" 2>&1)
    if [ "$archive_code" != "200" ]; then
        log "smoke FAIL ($label): /api/archive/videos returned $archive_code"
        ok=0
    fi
    # 3. scraper-status (should have items)
    local status_code
    status_code=$(curl -s -o /dev/null -w "%{http_code}" --max-time "$SMOKE_TIMEOUT" "$base/api/scraper-status" 2>&1)
    if [ "$status_code" != "200" ]; then
        log "smoke FAIL ($label): /api/scraper-status returned $status_code"
        ok=0
    fi
    # 4. notify endpoint (should reject without auth: 401 or 503, not 500/502)
    local notify_code
    notify_code=$(curl -s -o /dev/null -w "%{http_code}" --max-time "$SMOKE_TIMEOUT" -X POST "$base/api/notify" -H "Content-Type: application/json" -d '{"test":true}' 2>&1)
    if [ "$notify_code" != "401" ] && [ "$notify_code" != "503" ] && [ "$notify_code" != "400" ]; then
        log "smoke FAIL ($label): /api/notify returned $notify_code (expected 401/400/503)"
        ok=0
    fi
    return $((1 - ok))
}

# ワーカー（main.js）の起動確認。起動直後は準備中なので最大 60 秒待つ
worker_ok() {
    local i code
    for i in $(seq 1 30); do
        code=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 "$WORKER_HEALTH" 2>/dev/null || true)
        [ "$code" = "200" ] && return 0
        sleep 2
    done
    log "smoke FAIL (worker): $WORKER_HEALTH returned ${code:-none}"
    return 1
}

# pm2 上の指定アプリの状態を見る。出力は「status restart_time」
#   - pm2 jlist は、デーモンと CLI の版ずれ等で JSON の前に警告行を出すことがある。最初の "[" から読む
#     （JSON として読めないと毎回「異常」と判定し、デプロイのたびにロールバックしてしまう）
pm2_app_status() { # app_name
    pm2 jlist 2>/dev/null | PM2_APP_NAME="$1" python3 -c '
import sys, json, os
name = os.environ["PM2_APP_NAME"]
raw = sys.stdin.buffer.read().decode("utf-8", "replace")
i = raw.find("[")
try:
    apps = json.loads(raw[i:]) if i >= 0 else None
except Exception:
    apps = None
if apps is None:
    print("unknown -"); sys.exit(0)
for a in apps:
    if a.get("name") == name:
        env = a.get("pm2_env", {})
        print(env.get("status", "unknown"), env.get("restart_time", "-")); sys.exit(0)
print("missing -")' 2>/dev/null | tr -d '\r'
}
# discord-bot は HTTP の口が無いので、pm2 上の状態を見る。出力は「status restart_time」
bot_status() { pm2_app_status "discord-bot"; }
# 起動直後に落ちる（クラッシュループ）場合を拾うため、間を空けて 2 回続けて online で、
# その間に pm2 の再起動回数が増えていないことを確かめる（pm2 がすぐ再起動するので online だけでは見逃す。最大およそ 30 秒）
bot_ok() {
    local i st prev_rt="" cur streak=0
    for i in $(seq 1 6); do
        cur="$(bot_status)"; st="${cur%% *}"
        if [ "$st" = "online" ] && { [ -z "$prev_rt" ] || [ "${cur#* }" = "$prev_rt" ]; }; then
            streak=$((streak + 1)); [ "$streak" -ge 2 ] && return 0
        else
            streak=$([ "$st" = "online" ] && echo 1 || echo 0)
        fi
        prev_rt="${cur#* }"
        sleep 5
    done
    log "smoke FAIL (discord-bot): pm2 ${cur:-none}（status restart_time）"
    return 1
}

# discord-bot は、配置前に online だったときだけ再起動・確認する。運用で止めている（stopped）・
# 未登録（missing）のときは触らない（毎回起こしてしまう・毎回異常扱いになるのを防ぐ）
BOT_MANAGED=0

# 本番の確認: API の smoke ＋ ワーカー ＋（管理対象なら）discord-bot
prod_ok() {
    smoke_test "http://127.0.0.1:8080" "$1" && worker_ok || return 1
    [ "$BOT_MANAGED" = "1" ] || return 0
    bot_ok
}

# 変更が webui/data/ 配下だけか（登録者数の日次コミット等）。データは静的配信・都度読み取りで
# 反映されるため、プロセス再起動は不要。判定できない（差分取得失敗・空・想定外のパス）ときは
# 1 を返し、従来どおり再起動する（安全側）。引数: 変更前コミット 変更後コミット（現在のツリーで判定）
data_only_change() {
    local from="$1" to="$2" files f
    [ -n "$from" ] && [ -n "$to" ] || return 1
    files="$(git -c core.quotepath=false diff --name-only "$from" "$to" 2>/dev/null)" || return 1
    [ -n "$files" ] || return 1
    while IFS= read -r f; do
        case "$f" in
            webui/data/*) ;;
            *) return 1 ;;
        esac
    done <<< "$files"
    return 0
}

restart_prod() {
    pm2 restart mai-push-api --update-env >/dev/null 2>&1
    pm2 restart mai-push-worker --update-env >/dev/null 2>&1
    [ "$BOT_MANAGED" = "1" ] && pm2 restart discord-bot --update-env >/dev/null 2>&1
    sleep 3
}

# 本番ツリーを配置前のコミット（PREV_COMMIT）へ戻し、node_modules も旧 lockfile に同期し直す。
#   コードだけ戻すと、新しい lockfile で入れ替えた（または入れ替え途中の）node_modules のまま
#   旧コードが動いてしまう。乖離があれば旧コミットの npm-deploy.sh で同期する。
#   戻り値: 0=戻せた / 1=コードを戻せなかった / 2=依存の同期に失敗した
revert_prod() {
    ( umask 002; git reset -q --hard "$PREV_COMMIT" ) 2>&1 | tail -1
    if [ "$(git rev-parse HEAD 2>/dev/null)" != "$PREV_COMMIT" ]; then
        log "ロールバック: HEAD を $PREV_COMMIT に戻せない"
        return 1
    fi
    if ! "$NODE_BIN" scripts/deploy/check-node-modules-drift.js >/dev/null 2>&1; then
        log "ロールバック: node_modules を旧 lockfile（$PREV_COMMIT）に同期し直す"
        if ! bash scripts/deploy/npm-deploy.sh --apply 2>&1 | tail -5; then
            log "ロールバック: 旧 lockfile での依存同期に失敗"
            return 2
        fi
    fi
    return 0
}

# 配置後に本番ツリーが変わっていないか（同時に動いた cron 等の作業を reset --hard で消さないため）
prod_tree_untouched() {
    [ "$(git rev-parse HEAD 2>/dev/null)" = "$REMOTE_HEAD" ] && ! tree_dirty "$PROD_DIR"
}

# --- CI の結果（そのコミットの GitHub Actions）---
# 出力: success / pending / failure / unknown（gh が使えない等）
ci_status() {
    local sha="$1" repo out
    repo="${AUTO_DEPLOY_REPO:-$(git -C "$PROD_DIR" remote get-url origin 2>/dev/null | sed -E 's#^.*github\.com[:/]##; s#/+$##; s#\.git$##')}"
    [[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo unknown; return; }
    # check-run が 0 件（まだ登録されていない）は pending。どのワークフローの失敗も配置を止める（安全側）
    # gh の照会が失敗したら 1 回だけ 10 秒後に再試行する（マージ直後は GitHub API が一時的に失敗することがある。
    # 2026-11-29 17:34 実例）。それでも失敗したら、原因を追えるよう gh のエラー 1 行目をログ（標準エラー）に出す
    local errf try
    errf="$(mktemp)"
    for try in 1 2; do
        # 必須ジョブ（REQUIRED_CI_CHECKS。カンマ区切りの check-run 名）がまだ無ければ pending。
        # 必須ジョブが「skipped / neutral」で終わった場合は成功扱いにしない（実際に検査が走っていないため）。
        # 応答は必ず JSON として解釈する（判定テストも実際の API と同じ形の JSON を返す）。読めなければ unknown。
        if raw="$(gh api "repos/$repo/commits/$sha/check-runs?per_page=100" 2>"$errf")"; then
            out="$(printf '%s' "$raw" | REQUIRED_CI_CHECKS="$REQUIRED_CI_CHECKS" python3 -c '
import json, os, sys
d = json.loads(sys.stdin.buffer.read().decode("utf-8"))
runs = d.get("check_runs", [])
required = [x.strip() for x in os.environ.get("REQUIRED_CI_CHECKS", "").split(",") if x.strip()]
by_name = {}
for r in runs:
    by_name.setdefault(str(r.get("name", "")), []).append(r)
if not runs or any(n not in by_name for n in required): print("pending")
elif any(r.get("status") != "completed" for r in runs): print("pending")
elif any(r.get("conclusion") not in ("success", "skipped", "neutral") for r in runs): print("failure")
elif any(not any(r.get("conclusion") == "success" for r in by_name[n]) for n in required): print("failure")
else: print("success")
' 2>>"$errf")" || out="__error__"
            [ "$out" = "__error__" ] || break
        else
            out="__error__"
        fi
        [ "$try" = 1 ] && sleep 10
    done
    if [ "$out" = "__error__" ]; then
        echo "[$(date '+%F %T')] gh の照会に失敗: $(head -n 1 "$errf" | tr -d '\r' | cut -c1-200)" >&2
    fi
    rm -f "$errf"
    case "$out" in success|pending|failure) echo "$out" ;; *) echo unknown ;; esac
}

# 作業ツリーに未コミットの追跡変更があるか（未追跡ファイルは対象外）
tree_dirty() { [ -n "$(git -C "$1" status --porcelain --untracked-files=no 2>/dev/null)" ]; }

# 「幻影 dirty」の自動復旧（2026-11-29 実測）:
#   配置後や git 操作の中断で、実ファイルはすべて HEAD と一致しているのに index だけが
#   別コミットの内容で staged され、`git status` が MM/D を出すことがある。この状態は
#   tree_dirty が真になるため配置が止まり続けるが、実ファイルに変更は無いので
#   `git reset`（mixed）で index を HEAD に同期すれば安全に戻せる。
#   戻せるのは「実ファイルがすべて HEAD と一致」する場合だけ。1 つでも違えば本物の
#   未コミット変更なので何もしない（呼び出し側が従来どおり止める）。
#   reset が index.lock で失敗する場合は、git プロセスが存在せず 10 分以上残っている
#   ロック（中断した git 操作の残骸）だけを取り除いて 1 回だけ再試行する。
recover_phantom_index() { # dir
    local dir="$1" lock
    lock="$(git -C "$dir" rev-parse --git-path index.lock 2>/dev/null)" || return 1
    # --git-path は $dir からの相対パス（.git/index.lock 等）を返すことがある。呼び出し時の cwd に依らないよう正規化する
    case "$lock" in /*) ;; *) lock="$dir/$lock" ;; esac
    git -C "$dir" diff --quiet HEAD -- . 2>/dev/null || return 1
    if ! git -C "$dir" reset -q 2>/dev/null; then
        if [ -f "$lock" ] \
            && [ -z "$(find "$lock" -mmin -10 2>/dev/null)" ] \
            && ! pgrep -x git >/dev/null 2>&1; then
            log "index.lock の残骸を取り除きます: $lock"
            rm -f "$lock" 2>/dev/null || return 1
            git -C "$dir" reset -q 2>/dev/null || return 1
        else
            return 1
        fi
    fi
    ! tree_dirty "$dir"
}

# 「実行権限だけ変わった」dirty の自動復旧（2026-12-03 実測）:
#   別のエージェントや Windows 側の操作で、中身は HEAD と同じなのに実行権限だけが付く
#   （100644 → 100755）ことがある。core.fileMode=true なのでこれも変更として数えられ、
#   staging・本番の配置が止まり続けた（10:35〜12:15、21 回）。
#   戻すのは次の条件をすべて満たすときだけ:
#     - 変わったファイルの中身が HEAD の blob と同じ（hash-object で確かめる）
#     - index に中身の変更が staged されていない（実行権限だけの登録は可）
#     - 違いは通常ファイルの 100644 / 100755 の入れ替わりだけ（シンボリックリンク等は扱わない）
#   HEAD の権限に chmod で戻し、index も HEAD に合わせる（中身は触らない）。
#   戻したファイルはログに残す。1 つでも条件を外れれば何も変えない（呼び出し側が従来どおり止める）。
recover_mode_only() { # dir
    local dir="$1" raw craw line meta p old new osha nsha n=0 names="" done_list=""
    raw="$(git -C "$dir" -c core.quotePath=false diff --raw --no-abbrev HEAD -- . 2>/dev/null)" || return 1
    craw="$(git -C "$dir" -c core.quotePath=false diff --cached --raw --no-abbrev HEAD -- . 2>/dev/null)" || return 1
    [ -n "$raw" ] || return 1
    # index 側（staged）: 実行権限だけの登録なら戻してよい。中身が staged されていれば止める（消さない）
    if [ -n "$craw" ]; then
        while IFS= read -r line; do
            meta="${line%%$'\t'*}"; p="${line#*$'\t'}"
            read -r old new osha nsha _ <<< "${meta#:}"
            case "$old:$new" in 100644:100755|100755:100644|100644:100644|100755:100755) ;; *) return 1 ;; esac
            [ "$osha" = "$nsha" ] || return 1
        done <<< "$craw"
    fi
    # 作業ツリー側: 先に全部を確かめてから直す（途中で条件外が見つかったら何も変えない）
    while IFS= read -r line; do
        meta="${line%%$'\t'*}"; p="${line#*$'\t'}"
        read -r old new osha nsha _ <<< "${meta#:}"
        case "$old:$new" in 100644:100755|100755:100644) ;; *) return 1 ;; esac
        # 引用符付きのパス（改行など特殊な文字を含む）は扱わない
        case "$p" in \"*) return 1 ;; esac
        if [ ! -f "$dir/$p" ] || [ -L "$dir/$p" ]; then return 1; fi
        # 中身が HEAD の blob と同じこと（index の状態や core.fileMode に左右されないよう、ファイルそのものを見る）
        [ "$(git -C "$dir" hash-object -- "$p" 2>/dev/null)" = "$osha" ] || return 1
    done <<< "$raw"
    while IFS= read -r line; do
        meta="${line%%$'\t'*}"; p="${line#*$'\t'}"
        old="${meta#:}"; old="${old%% *}"
        if [ "$old" = "100755" ]; then chmod +x "$dir/$p"; else chmod -x "$dir/$p"; fi || {
            log "実行権限の復旧が途中で失敗（$p）。ここまでに HEAD の権限へ戻したもの:${done_list:- なし}"
            return 1
        }
        done_list="$done_list $p"
        n=$((n + 1))
        if [ "$n" -le 5 ]; then names="$names $p"; fi
    done <<< "$raw"
    git -C "$dir" reset -q 2>/dev/null || return 1
    if tree_dirty "$dir"; then
        log "実行権限を戻したが dirty が残った。HEAD の権限へ戻したもの:$names$([ "$n" -gt 5 ] && echo ' ほか')"
        return 1
    fi
    if [ "$n" -gt 5 ]; then names="$names ほか"; fi
    log "実行権限だけ変わっていた ${n} 件を HEAD の権限に戻して続行:$names"
    return 0
}

# 作業ツリーの「中身は同じ」dirty を戻す（幻影 index → 実行権限だけの変更の順に試す）
recover_tree() { # dir label
    if recover_phantom_index "$1"; then
        log "$2: index だけの幻影 dirty を reset で復旧して続行"
        return 0
    fi
    recover_mode_only "$1"
}

# 本番リポジトリの git 設定の検査（2026-12-03 実測）:
#   別のエージェント（Windows 側から共有フォルダ経由）が本番の .git/config を書き換え、
#   core.bare=true になって本番の配置が「this operation must be run in a work tree」で失敗した。
#   staging は本番リポジトリの worktree なので設定を共有している（staging は通り、本番だけ落ちる）。
#   配置できない設定（bare・core.worktree・作業ツリーでない）は保留して通知する。
#   Windows の git が書く値（symlinks=false・ignorecase=true）は配置は止めず、通知だけ（内容が変わったときに 1 回）。
GITCFG_WARNED_FILE="${STATE_FILE%.json}.gitcfg-warned"
check_git_config() {
    local dir="$PROD_DIR" bad="" warn="" v
    v="$(git -C "$dir" config --local --type=bool --get core.bare 2>/dev/null)"
    if [ "$v" = "true" ]; then bad="$bad core.bare=true"; fi
    v="$(git -C "$dir" config --local --get core.worktree 2>/dev/null)"
    # 本番ディレクトリ自身を指すだけなら無害（git が解決した作業ツリーの最上位で比べる）
    if [ -n "$v" ] && [ "$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null)" != "$(cd "$dir" && pwd -P)" ]; then bad="$bad core.worktree=$v"; fi
    if [ -z "$bad" ] && [ "$(git -C "$dir" rev-parse --is-inside-work-tree 2>/dev/null)" != "true" ]; then
        bad="$bad 作業ツリーとして認識されない"
    fi
    v="$(git -C "$dir" config --local --type=bool --get core.symlinks 2>/dev/null)"
    if [ "$v" = "false" ]; then warn="$warn core.symlinks=false"; fi
    v="$(git -C "$dir" config --local --type=bool --get core.ignorecase 2>/dev/null)"
    if [ "$v" = "true" ]; then warn="$warn core.ignorecase=true"; fi
    if [ -n "$warn" ]; then
        log "WARNING: 本番の git 設定に Windows の git が書く値があります:$warn"
        if [ "$(cat "$GITCFG_WARNED_FILE" 2>/dev/null)" != "$warn" ]; then
            { printf '%s' "$warn" > "$GITCFG_WARNED_FILE"; } 2>/dev/null || log "WARNING: $GITCFG_WARNED_FILE に書けない（警告の通知が繰り返される）"
            send_alert "WARN" "Auto-Deploy: 本番の git 設定に Windows の値" "$PROD_DIR/.git/config:$warn\\n配置は続けます。別の環境から本番リポジトリを git で触った跡です。\\n戻す: git -C $PROD_DIR config --unset core.symlinks; git -C $PROD_DIR config core.ignorecase false"
        fi
    else
        rm -f "$GITCFG_WARNED_FILE" 2>/dev/null
    fi
    if [ -n "$bad" ]; then
        log "本番の git 設定が配置できない状態のため止める:$bad"
        block_commit "git-config" "Auto-Deploy: 本番の git 設定が壊れています" "$PROD_DIR/.git/config:$bad\\n戻す: git -C $PROD_DIR config core.bare false（core.worktree があれば git -C $PROD_DIR config --unset core.worktree）\\nコミット: $REMOTE_HEAD"
    fi
}

# --- main ---
cd "$PROD_DIR" || { log "ERROR: PROD_DIR not found"; exit 1; }

if ! git fetch origin main --quiet 2>&1; then
    log "WARNING: git fetch に失敗（次の回に再試行）"
    exit 0
fi
REMOTE_HEAD=$(git rev-parse --verify --quiet 'origin/main^{commit}' 2>/dev/null)
if ! [[ "$REMOTE_HEAD" =~ ^[0-9a-f]{40}$ ]]; then
    log "ERROR: origin/main を解決できない（${REMOTE_HEAD:-空}）"
    exit 1
fi
LAST_DEPLOYED="$(state_get lastDeployedCommit)"
FAILED_COMMIT="$(state_get failedCommit)"

# 新コミットが無い／既に失敗と判定したコミット → 何もしない
[ "$REMOTE_HEAD" = "$LAST_DEPLOYED" ] && exit 0
[ "$REMOTE_HEAD" = "$FAILED_COMMIT" ] && exit 0

NEW_COMMITS=$(git log --oneline "${LAST_DEPLOYED:+$LAST_DEPLOYED..}$REMOTE_HEAD" 2>/dev/null | head -5)

# --- 本番リポジトリの git 設定（配置できない設定なら保留して通知）---
check_git_config

# --- Step 0: CI ゲート ---
CI="$(ci_status "$REMOTE_HEAD")"
case "$CI" in
    pending)
        log "CI 実行中のため次の回に回す: $REMOTE_HEAD"
        exit 0 ;;
    failure)
        log "CI 失敗のため配置しない: $REMOTE_HEAD"
        fail_commit "ci-failed" "Auto-Deploy: CI 失敗のため配置しません" "コミット: $REMOTE_HEAD\\n新コミット:\\n$NEW_COMMITS" ;;
    unknown)
        # webhook 経由（deploy-trigger.sh が AUTO_DEPLOY_CI_UNKNOWN_RETRY=1 を付けて呼ぶ）では、マージ直後に
        # GitHub API が一時的に失敗することがある（2026-11-29 17:34: マージ 1 秒後の照会が失敗し、保留扱い＋通知に
        # なって webhook の追跡が止まった）。trigger は 30 秒ごとに再試行するので、ここでは保留にせず次の回へ回す。
        # cron からの起動（変数なし）は従来どおり保留にして通知する（gh の認証切れ等を見逃さないため）。
        if [ "$CI_UNKNOWN_RETRY" = "1" ]; then
            log "CI の結果をまだ取得できないため次の回に回す（webhook 経由）: $REMOTE_HEAD"
            exit 0
        fi
        log "CI の結果を取得できないため配置しない（gh の認証・ネットワークを確認）: $REMOTE_HEAD"
        block_commit "ci-unknown" "Auto-Deploy: CI の結果を確認できません" "コミット: $REMOTE_HEAD\\ngh の認証・ネットワークを確認してください。確認できるまで配置しません。" ;;
esac

log "=== 新コミット検出（CI 成功）: $REMOTE_HEAD (前回: ${LAST_DEPLOYED:-none}) ==="
log "新コミット:"
echo "$NEW_COMMITS" | sed 's/^/  /'

# --- Step 1: staging にデプロイ ---
log "Step 1: staging にデプロイ"
cd "$STG_DIR" || block_commit "staging-missing" "Auto-Deploy: staging ツリーなし" "STG_DIR=$STG_DIR が見つかりません"
if tree_dirty "$STG_DIR"; then
    if recover_tree "$STG_DIR" "staging"; then
        :
    else
        log "staging ツリーに未コミットの変更があるため止める"
        block_commit "staging-dirty" "Auto-Deploy: staging ツリーに未コミットの変更" "$STG_DIR に未コミットの変更があるため配置しません（消さないため）。コミット: $REMOTE_HEAD"
    fi
fi
if ! git fetch origin "$REMOTE_HEAD" --quiet 2>&1; then
    block_commit "staging-fetch-failed" "Auto-Deploy: staging のコミット取得に失敗" "$REMOTE_HEAD を staging に取得できませんでした"
fi
STG_PREV="$(git rev-parse --abbrev-ref HEAD 2>/dev/null) @ $(git rev-parse --short HEAD 2>/dev/null)"
STG_PREV_HEAD="$(git rev-parse HEAD 2>/dev/null)"
# deploy-staging.sh と同じく、ローカルの staging ブランチに配置する（§14。今いるブランチを上書きしない）。
# umask 002: 書き換わる webui/*.php が php-fpm から読めなくなる事故を防ぐ（§6.1）
( umask 002; git checkout -q -B staging "$REMOTE_HEAD" ) 2>&1 | tail -1
if [ "$(git rev-parse HEAD 2>/dev/null)" != "$REMOTE_HEAD" ] || [ "$(git branch --show-current)" != "staging" ]; then
    block_commit "staging-checkout-failed" "Auto-Deploy: staging の切り替えに失敗" "staging ブランチを $REMOTE_HEAD にできませんでした（$STG_DIR）"
fi
log "staging: $STG_PREV → staging @ $(git rev-parse --short HEAD)"
STG_API_RESTARTED_BY_NPM=0
if ! "$NODE_BIN" scripts/deploy/check-node-modules-drift.js >/dev/null 2>&1; then
    log "WARNING: staging の node_modules に乖離あり → npm-deploy.sh --apply を実行"
    STG_API_BEFORE="$(pm2_app_status mai-push-api-test)"
    if ! ROOT="$STG_DIR" bash scripts/deploy/npm-deploy.sh --apply 2>&1 | tail -5; then
        log "staging の依存同期に失敗 → 本番には触らない"
        fail_commit "staging-npm-deploy-failed" "Auto-Deploy: staging の依存同期に失敗" "コミット: $REMOTE_HEAD\\n新コミット:\\n$NEW_COMMITS\\n\\nstaging の npm-deploy.sh が失敗したため、本番には反映していません。新しいコミットが来るまで再試行しません。"
    fi
    if [ "${STG_API_BEFORE%% *}" = "online" ]; then
        STG_API_RESTARTED_BY_NPM=1
    fi
fi
if [ "$STG_API_RESTARTED_BY_NPM" = "1" ]; then
    log "staging: npm-deploy.sh で mai-push-api-test を再起動済みのため二重再起動を省略"
    sleep 3
elif data_only_change "$STG_PREV_HEAD" "$REMOTE_HEAD"; then
    log "staging: webui/data のみの変更のため mai-push-api-test の再起動を省略"
else
    pm2 restart mai-push-api-test --update-env >/dev/null 2>&1
    sleep 3
fi

# --- Step 2: staging で smoke test ---
log "Step 2: staging smoke test"
if smoke_test "http://127.0.0.1:8081" "staging"; then
    log "staging smoke test: PASS"
else
    log "staging smoke test: FAIL → 本番には触らない"
    fail_commit "staging-failed" "Auto-Deploy: staging smoke test 失敗" "コミット: $REMOTE_HEAD\\n新コミット:\\n$NEW_COMMITS\\n\\nstaging の smoke test が失敗したため、本番には反映していません。新しいコミットが来るまで再試行しません。"
fi

# --- Step 3: 本番にデプロイ（fast-forward のみ）---
log "Step 3: 本番にデプロイ"
cd "$PROD_DIR" || { log "ERROR: PROD_DIR not found"; exit 1; }
if tree_dirty "$PROD_DIR"; then
    if recover_tree "$PROD_DIR" "本番"; then
        :
    else
        log "本番ツリーに未コミットの変更があるため止める"
        block_commit "prod-dirty" "Auto-Deploy: 本番ツリーに未コミットの変更" "$PROD_DIR に未コミットの変更があるため配置しません（消さないため）。コミット: $REMOTE_HEAD"
    fi
fi
LOCAL_ONLY="$(git rev-list --count origin/main..HEAD 2>/dev/null || echo unknown)"
if [ "$LOCAL_ONLY" != "0" ]; then
    log "本番ツリーに origin/main に無いコミットが ${LOCAL_ONLY} 件あるため止める"
    block_commit "prod-diverged" "Auto-Deploy: 本番ツリーに未 push のコミット" "$PROD_DIR に origin/main に無いコミットが ${LOCAL_ONLY} 件あります（cron の push 失敗など）。消さないため配置しません。push されれば再試行されます。"
fi
PREV_COMMIT=$(git rev-parse HEAD)
BOT_BEFORE="$(bot_status)"
if [ "${BOT_BEFORE%% *}" = "online" ]; then
    BOT_MANAGED=1
else
    log "discord-bot は配置前に online ではない（${BOT_BEFORE:-不明}）ため、再起動・確認の対象にしない"
fi
if ! ( umask 002; git merge -q --ff-only "$REMOTE_HEAD" ) 2>&1 | tail -1; then
    block_commit "prod-ff-failed" "Auto-Deploy: 本番を fast-forward できません" "コミット: $REMOTE_HEAD"
fi
if [ "$(git rev-parse HEAD)" != "$REMOTE_HEAD" ]; then
    block_commit "prod-ff-failed" "Auto-Deploy: 本番を fast-forward できません" "HEAD が $REMOTE_HEAD になりませんでした"
fi

if ! "$NODE_BIN" scripts/deploy/check-node-modules-drift.js >/dev/null 2>&1; then
    log "WARNING: 本番の node_modules に乖離あり → npm-deploy.sh --apply を実行"
    # NPM_DEPLOY_CALLER_ROLLBACK=1: 失敗時の復旧（旧コミット＋旧 lockfile への巻き戻し）はこちらで行う。
    #   npm-deploy.sh 自身の復旧は「merge 後の（新しい）lockfile」に戻すことしかできないため、
    #   失敗した lockfile での再 install はさせない（lockfile のファイルだけ元に戻して終わる）。
    if ! NPM_DEPLOY_CALLER_ROLLBACK=1 bash scripts/deploy/npm-deploy.sh --apply 2>&1 | tail -5; then
        log "依存同期に失敗 → 本番を $PREV_COMMIT に戻す"
        if ! prod_tree_untouched; then
            log "本番ツリーが配置後に変わっているため、自動ロールバックしない（手動対応）"
            fail_commit "npm-deploy-failed-rollback-skipped" "Auto-Deploy: 依存同期に失敗（自動ロールバックできず）" "コミット: $REMOTE_HEAD\\nnpm-deploy.sh が失敗しましたが、本番ツリーが配置後に変わっていたため作業を消さないよう自動では戻していません。至急手動で確認してください（戻し先: $PREV_COMMIT）。"
        fi
        revert_prod; rc=$?
        if [ "$rc" -ne 0 ]; then
            # rc=2: コードは戻っている。依存が戻らないまま再起動はするが、結果は必ず失敗として通知する
            [ "$rc" -eq 2 ] && restart_prod
            fail_commit "npm-deploy-failed-rollback-failed" "Auto-Deploy: 依存同期に失敗 → ロールバックも失敗" "コミット: $REMOTE_HEAD\\nnpm-deploy.sh が失敗し、$PREV_COMMIT への巻き戻し（$([ "$rc" = 1 ] && echo コード || echo 旧 lockfile での依存同期)）にも失敗しました。至急手動で確認してください。"
        fi
        restart_prod
        if prod_ok "production(rolled-back)"; then
            fail_commit "npm-deploy-failed" "Auto-Deploy: 依存同期に失敗 → ロールバック" "コミット: $REMOTE_HEAD\\nnpm-deploy.sh が失敗したため、前回のコミット ($PREV_COMMIT) と旧 lockfile の依存に戻して再起動しました（戻した後の確認は PASS）。新しいコミットが来るまで再試行しません。"
        else
            fail_commit "npm-deploy-failed-unhealthy" "Auto-Deploy: 依存同期に失敗 → ロールバック後も本番が異常" "コミット: $REMOTE_HEAD\\n前回のコミット ($PREV_COMMIT) と旧 lockfile の依存に戻しましたが、本番の確認が失敗しています。至急手動で確認してください。"
        fi
    fi
fi

# 本番 API・ワーカー・discord-bot を再起動（各プロセスのコード変更をここで反映する）。
# webui/data のみの変更（登録者数の日次コミット等）は再起動なしで反映されるため省略する
if data_only_change "$PREV_COMMIT" "$REMOTE_HEAD"; then
    log "本番: webui/data のみの変更のため API・ワーカー・discord-bot の再起動を省略"
else
    restart_prod
fi

# --- Step 4: 本番で smoke test（API + ワーカー + discord-bot）---
log "Step 4: 本番 smoke test"
if prod_ok "production"; then
    log "本番 smoke test: PASS"
    if ! save_state "$REMOTE_HEAD" "" "success"; then
        send_alert "ERROR" "Auto-Deploy: 状態ファイルを書けません" "コミット: $REMOTE_HEAD\\n本番への配置は成功しましたが、$STATE_FILE に記録できませんでした（次の回に同じコミットを再配置します）。権限・空き容量を確認してください。"
        exit 1
    fi
    send_alert "INFO" "Auto-Deploy: 成功" "コミット: $REMOTE_HEAD\\n新コミット:\\n$NEW_COMMITS\\n\\nCI・staging・本番（API + ワーカー + discord-bot）の確認がすべて PASS しました。"
else
    log "本番 smoke test: FAIL → ロールバック"
    # smoke の最中に、同じツリーで cron（webui/data の日次コミット等）がコミット・編集していたら、
    # reset --hard で消してしまう。HEAD が配置したコミットのままで、未コミットの変更も無いときだけ戻す。
    if ! prod_tree_untouched; then
        log "本番ツリーが配置後に変わっているため、自動ロールバックしない（手動対応）"
        fail_commit "rollback-skipped" "Auto-Deploy: 本番 smoke test 失敗（自動ロールバックできず）" "コミット: $REMOTE_HEAD\\n本番の smoke test が失敗しましたが、配置後に本番ツリーが変わっていた（同時に動いた cron 等）ため、作業を消さないよう自動では戻していません。手動で確認してください（戻し先: $PREV_COMMIT）。"
    fi
    revert_prod; rc=$?
    if [ "$rc" -eq 1 ]; then
        fail_commit "rollback-failed" "Auto-Deploy: 本番 smoke test 失敗 → ロールバックに失敗" "コミット: $REMOTE_HEAD\\n$PREV_COMMIT に戻せませんでした。至急手動で確認してください。"
    elif [ "$rc" -eq 2 ]; then
        # コードは戻っている。依存が戻らないまま再起動はするが、結果は必ず失敗として通知する
        restart_prod
        fail_commit "rollback-deps-failed" "Auto-Deploy: ロールバック後の依存復元に失敗" "コミット: $REMOTE_HEAD\\nロールバック先: $PREV_COMMIT\\nコードは戻しましたが、旧 lockfile での npm-deploy.sh が失敗しました。至急手動で確認してください。"
    fi
    restart_prod
    # 戻した後も確かめる（node_modules の入れ替え等で、戻しても直らない場合がある）
    if prod_ok "production(rolled-back)"; then
        fail_commit "rolled-back" "Auto-Deploy: 本番 smoke test 失敗 → ロールバック" "コミット: $REMOTE_HEAD\\n前回のコミット ($PREV_COMMIT) に戻し、API・ワーカー・discord-bot を再起動しました（戻した後の確認は PASS）。新しいコミットが来るまで再試行しません。"
    else
        fail_commit "rolled-back-unhealthy" "Auto-Deploy: ロールバック後も本番が異常" "コミット: $REMOTE_HEAD\\n前回のコミット ($PREV_COMMIT) に戻しましたが、本番の確認がまだ失敗しています。至急手動で確認してください（npm-deploy による node_modules の入れ替え等）。"
    fi
fi

log "=== デプロイ完了 ==="
exit 0
