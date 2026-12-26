#!/bin/bash
# 非公式 Wiki の定期自動更新 → Draft PR 作成ラッパー
#
# cron 例（毎週日曜 10:30、minutes-gen 09:30 の後）:
#   30 10 * * 0 /var/www/html/koinoyamai.love/scripts/ops/wiki-update-pr.sh >> /var/www/html/koinoyamai.love/logs/wiki-update-pr.log 2>&1
#
# 安全弁:
#   - 本番・staging の作業ツリーは一切変更しない（origin/main から一時 worktree を作成し終了時に削除）
#   - 既にオープンな wiki-update PR がある場合はスキップ（重複 PR 防止）
#   - 変更が無ければ何もしない
#   - 変更対象が webui/pages/wiki-data.json と webui/wiki.html のみであることを検証
#   - render-pages.mjs --check が失敗したら PR を作成しない
#   - PR 作成に失敗したら push 済みリモートブランチを削除し、ローカル一時ブランチも必ず後始末する
#   - 失敗時はログと Discord の双方へ通知する
#   - 自動マージは行わず、必ず Draft PR として作成して人間レビューを待つ
set -Eeuo pipefail

PROD_DIR="${PROD_DIR:-/var/www/html/koinoyamai.love}"
STG_DIR="${STG_DIR:-/home/yuzuki/koinoyamai.love-test}"
NODE_BIN="${NODE_BIN:-$HOME/.nvm/versions/node/v24.22.3/bin/node}"
[ -x "$NODE_BIN" ] || NODE_BIN="node"
WIKI_UPDATE_DAYS="${WIKI_UPDATE_DAYS:-14}"
source "$(dirname "$0")/discord-alert.sh"

env_val() {
    { grep -m1 "^$1=" "$PROD_DIR/.env" 2>/dev/null || true; } | cut -d= -f2- | tr -d "\"'" | tr -d ' \r\n'
}
DISCORD_BOT_TOKEN="${DISCORD_BOT_TOKEN:-$(env_val DISCORD_BOT_TOKEN)}"
DISCORD_CHANNEL_ID="${DISCORD_CHANNEL_ID:-$(env_val DISCORD_CHANNEL_ID)}"

send_alert() {
    local level="$1" title="$2" desc="$3"
    [ -z "$DISCORD_BOT_TOKEN" ] || [ -z "$DISCORD_CHANNEL_ID" ] && return 0
    send_discord_alert "$level" "$title" "$desc" "wiki-update-pr"
}

log() { echo "[$(date '+%F %T')] $*"; }

NOTIFIED_ERROR=0
notify() {
    if [ "$1" = "ERROR" ]; then NOTIFIED_ERROR=1; fi
    send_alert "$@" || log "WARN: Discord 通知に失敗しました（$2）"
}
on_err() {
    local file="$1" line="$2" rc="$3"
    log "ERROR: ${file}:${line} で失敗しました（rc=${rc}）"
    if [ "$NOTIFIED_ERROR" -eq 0 ]; then
        notify "ERROR" "Wiki-Update: 予期しない失敗" "${file}:${line} で失敗しました（rc=${rc}）。ログを確認してください。"
    fi
}
trap 'on_err "${BASH_SOURCE[0]##*/}" "$LINENO" "$?"' ERR

WORK_PARENT=""
WORKTREE=""
CREATED_BRANCH=""
PUSHED_BRANCH=""
PR_CREATED=0

cleanup() {
    if [ -n "$WORKTREE" ] && [ -d "$WORKTREE" ]; then
        git -C "$STG_DIR" worktree remove --force "$WORKTREE" >/dev/null 2>&1 || true
    fi
    git -C "$STG_DIR" worktree prune >/dev/null 2>&1 || true
    # PR 作成に至らず終了した場合は、push 済みリモートブランチを片付ける
    if [ "$PR_CREATED" -eq 0 ] && [ -n "$PUSHED_BRANCH" ]; then
        SKIP_PREPUSH=1 git -C "$STG_DIR" push origin --delete "$PUSHED_BRANCH" >/dev/null 2>&1 || true
    fi
    # ローカル一時ブランチは必ず削除する（同日再実行時の already exists 防止）
    if [ -n "$CREATED_BRANCH" ]; then
        git -C "$STG_DIR" branch -D "$CREATED_BRANCH" >/dev/null 2>&1 || true
    fi
    if [ -n "$WORK_PARENT" ] && [ -d "$WORK_PARENT" ]; then
        rm -rf "$WORK_PARENT"
    fi
}
trap cleanup EXIT

# --- 既にオープンな wiki-update PR があるか確認 ---
# --search はブランチ名の前方一致検索にならない（常に 0 件になる）ため、一覧を取得して headRefName で判定する
if ! OPEN_PRS_JSON=$(cd "$PROD_DIR" && gh pr list --state open --limit 200 --json number,headRefName 2>&1); then
    log "ERROR: gh pr list に失敗しました（gh の認証・ネットワークを確認）。PR を重複作成しないよう中止します: $OPEN_PRS_JSON"
    notify "ERROR" "Wiki-Update: PR 一覧取得失敗" "gh pr list に失敗したため中止しました。"
    exit 1
fi
if ! OPEN_PR=$(printf '%s' "$OPEN_PRS_JSON" | "$NODE_BIN" -e '
const prs = JSON.parse(require("fs").readFileSync(0, "utf8"));
const hit = prs.find((p) => p.headRefName.startsWith("chore/wiki-update-"));
if (hit) console.log(hit.number);
' 2>/dev/null); then
    log "ERROR: gh pr list の応答を解釈できませんでした。PR を重複作成しないよう中止します。"
    notify "ERROR" "Wiki-Update: PR 一覧の解釈失敗" "gh pr list の応答 JSON を解釈できなかったため中止しました。"
    exit 1
fi
if [ -n "$OPEN_PR" ]; then
    log "オープンな wiki-update PR (#$OPEN_PR) が既に存在します。スキップ。"
    exit 0
fi

# --- origin/main から一時 worktree を作成 ---
if ! FETCH_OUT=$(git -C "$STG_DIR" fetch origin main 2>&1); then
    log "ERROR: git fetch origin main に失敗しました: $FETCH_OUT"
    notify "ERROR" "Wiki-Update: fetch 失敗" "origin/main の取得に失敗したため中止しました。"
    exit 1
fi
WORK_PARENT="$(mktemp -d "${TMPDIR:-/tmp}/wiki-update.XXXXXX")"
WORKTREE="$WORK_PARENT/wt"
PR_BODY_FILE="$WORK_PARENT/pr-body.md"
SUMMARY_FILE="$WORK_PARENT/summary.json"

git -C "$STG_DIR" worktree add --detach "$WORKTREE" origin/main >/dev/null
cd "$WORKTREE"

# 本番の .env（AI API キー参照用）・DB・スナップショットはコピーせず読み取り専用で参照
EXTRA_ARGS=()
if [ -f "$PROD_DIR/.env" ]; then
    EXTRA_ARGS+=(--env-file "$PROD_DIR/.env")
fi
if [ -f "$PROD_DIR/data.db" ]; then
    EXTRA_ARGS+=(--db "$PROD_DIR/data.db")
fi
if [ -f "$PROD_DIR/webui/archive-snapshot.json" ]; then
    EXTRA_ARGS+=(--archive-snapshot "$PROD_DIR/webui/archive-snapshot.json")
fi
if [ -f "$PROD_DIR/webui/data/koinoyamaich.txt" ]; then
    EXTRA_ARGS+=(--subscribers "$PROD_DIR/webui/data/koinoyamaich.txt")
fi
if [ -d "$PROD_DIR/tmp" ]; then
    export AI_QUOTA_STATE_PATH="$PROD_DIR/tmp/ai_quota_state.json"
fi

log "wiki-update.js を実行（days=$WIKI_UPDATE_DAYS）..."
if ! "$NODE_BIN" "$WORKTREE/scripts/ops/wiki-update.js" \
    --days "$WIKI_UPDATE_DAYS" \
    --pr-body-out "$PR_BODY_FILE" \
    --json-out "$SUMMARY_FILE" \
    "${EXTRA_ARGS[@]}"; then
    log "ERROR: wiki-update.js の実行に失敗しました。PR は作成しません。"
    notify "ERROR" "Wiki-Update: 更新処理失敗" "wiki-update.js の実行に失敗したため PR 作成を中止しました。"
    exit 1
fi

# AI 抽出が失敗していた場合（モデル廃止 410・出力途切れ等）は、更新有無にかかわらず WARN 通知する
if [ -f "$SUMMARY_FILE" ]; then
    AI_ERR_MSG=$("$NODE_BIN" -e '
const fs = require("fs");
try {
  const s = JSON.parse(fs.readFileSync(0, "utf8"));
  if (s && s.aiError && s.aiError.message) {
    const meta = [s.aiError.classification, s.aiError.status, s.aiError.provider, s.aiError.model].filter(Boolean).join("/");
    console.log(meta ? `[${meta}] ${s.aiError.message}` : s.aiError.message);
  }
} catch (_) {}
' < "$SUMMARY_FILE" 2>/dev/null || true)
    if [ -n "$AI_ERR_MSG" ]; then
        log "WARN: AI 抽出に失敗しました: $AI_ERR_MSG"
        notify "WARN" "Wiki-Update: AI 抽出失敗" "AI 抽出が失敗しました（モデル設定やトークン上限を確認してください）:\\n$AI_ERR_MSG"
    fi
fi

if git diff --quiet -- webui/pages/wiki-data.json webui/wiki.html; then
    log "Wiki に更新差分はありませんでした。終了。"
    exit 0
fi

# --- 変更ファイルが想定の 2 ファイルだけであることを厳格に検証 ---
CHANGED_FILES="$(git status --porcelain --untracked-files=all | awk '{print $2}' | sort)"
UNEXPECTED="$(printf '%s\n' "$CHANGED_FILES" | grep -vE '^(webui/pages/wiki-data\.json|webui/wiki\.html)$' || true)"
if [ -n "$UNEXPECTED" ]; then
    log "ERROR: 想定外のファイルに変更があります。PR 作成を中止します: $UNEXPECTED"
    notify "ERROR" "Wiki-Update: 想定外の変更を検知" "想定外ファイルが変更されたため PR 作成を中止しました: $UNEXPECTED"
    exit 1
fi

# --- 生成物鮮度・出典 ID 整合性チェック ---
if ! "$NODE_BIN" "$WORKTREE/scripts/build/render-pages.mjs" --check; then
    log "ERROR: render-pages.mjs --check に失敗しました。PR は作成しません。"
    notify "ERROR" "Wiki-Update: 生成チェック失敗" "render-pages.mjs --check に失敗したため PR 作成を中止しました。"
    exit 1
fi

# --- ブランチ作成 → commit → push → Draft PR ---
DATE_TAG="$(TZ=Asia/Tokyo date '+%Y%m%d')"
DATE_TITLE="$(TZ=Asia/Tokyo date '+%Y/%m/%d')"
BRANCH="chore/wiki-update-${DATE_TAG}"
if git show-ref --verify --quiet "refs/heads/$BRANCH" || git show-ref --verify --quiet "refs/remotes/origin/$BRANCH"; then
    BRANCH="chore/wiki-update-${DATE_TAG}-$(TZ=Asia/Tokyo date '+%H%M%S')"
fi

git checkout -b "$BRANCH" 2>&1 | tail -1
CREATED_BRANCH="$BRANCH"
git add webui/pages/wiki-data.json webui/wiki.html
git -c user.name="wiki-update-bot" -c user.email="wiki-update@local" commit -q -m "docs(wiki): ${DATE_TITLE} の自動更新提案" 2>&1 | tail -1

if ! PUSH_OUT=$(SKIP_PREPUSH=1 git push -u origin "$BRANCH" 2>&1); then
    log "ERROR: git push に失敗しました: $PUSH_OUT"
    notify "ERROR" "Wiki-Update: push 失敗" "ブランチ $BRANCH の push に失敗しました。"
    exit 1
fi
PUSHED_BRANCH="$BRANCH"

if ! PR_OUT=$(cd "$PROD_DIR" && gh pr create \
    --draft \
    --base main \
    --head "$BRANCH" \
    --title "docs(wiki): ${DATE_TITLE} の自動更新提案" \
    --body-file "$PR_BODY_FILE" 2>&1); then
    log "ERROR: gh pr create に失敗しました: $PR_OUT"
    notify "ERROR" "Wiki-Update: PR 作成失敗" "gh pr create に失敗しました（リモートブランチ $BRANCH は自動削除します）。"
    exit 1
fi
PR_CREATED=1
PR_URL="$(printf '%s\n' "$PR_OUT" | tail -1)"

log "Draft PR 作成: $PR_URL"
notify "INFO" "Wiki-Update: Draft PR 作成" "Wiki の自動更新提案（Draft PR）を作成しました。\\n$PR_URL\\n内容と根拠を確認してください。"

log "=== 完了 ==="
exit 0
