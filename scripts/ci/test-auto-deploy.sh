#!/usr/bin/env bash
# scripts/ops/auto-deploy.sh の判定テスト（AGENTS.md §6.3.6）
#   使い捨ての git リポジトリ（リモート・本番ツリー・staging ツリー）と、pm2 / gh / curl / sleep の代役で
#   各場面を再現する。本物の本番・pm2・GitHub・Discord には一切触れない。
set -uo pipefail
# 呼び出し元から GIT_DIR などを引き継ぐと、git -C で指したリポジトリではなく別の（本物の）リポジトリを操作してしまう。
# 2026-12-03 実事故: GIT_DIR が設定された環境でこのテストが動き、使い捨てのつもりの init --bare・コミット・push が
#   本物のリポジトリに入った（main へ A / B / 「fix "quoted" title」 を push した。本番の .git/config が core.bare=true になったのも同じ経路と推定）。
unset $(git rev-parse --local-env-vars 2>/dev/null)
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEPLOY="$ROOT/scripts/ops/auto-deploy.sh"
W="$(mktemp -d "${TMPDIR:-/tmp}/auto-deploy-test.XXXXXX")"
trap 'rm -rf "$W"' EXIT

# ---- 代役（PATH の先頭に置く）----
mkdir -p "$W/bin"
# pm2 の代役: 呼び出しを記録。jlist には discord-bot の状態を返す
#   BOT_BAD   … 本番の app.txt がこの値なら errored（悪いコミットで Bot が落ちる）
#   BOT_CRASH … 本番の app.txt がこの値なら online のまま再起動回数が増え続ける（クラッシュループ）
#   BOT_INITIAL … stopped / missing。運用で止めている・未登録（自動デプロイは触らないので変わらない）
#   JLIST_NOISE=1 … JSON の前に pm2 の警告行を出す
cat > "$W/bin/pm2" <<'EOF'
#!/usr/bin/env bash
echo "pm2 $*" >> "$TEST_LOG"
[ -n "${AUTO_DEPLOY_SELF_COPY:-}" ] && echo "pm2-env SELF_COPY=$AUTO_DEPLOY_SELF_COPY" >> "$TEST_LOG"
[ -n "${AUTO_DEPLOY_CI_UNKNOWN_RETRY:-}" ] && echo "pm2-env CI_UNKNOWN_RETRY=$AUTO_DEPLOY_CI_UNKNOWN_RETRY" >> "$TEST_LOG"
if [ "${1:-}" = "jlist" ]; then
  content="$(tr -d '\r\n' < "$AUTO_DEPLOY_PROD_DIR/app.txt" 2>/dev/null)"
  st=online; rt=0
  [ -n "${BOT_INITIAL:-}" ] && st="$BOT_INITIAL"
  if [ -n "${BOT_BAD:-}" ] && [ "$content" = "$BOT_BAD" ]; then st=errored; fi
  if [ -n "${BOT_CRASH:-}" ] && [ "$content" = "$BOT_CRASH" ]; then
    rt=$(( $(cat "$TEST_LOG.rt" 2>/dev/null || echo 0) + 1 )); echo "$rt" > "$TEST_LOG.rt"
  fi
  if [ "${JLIST_NOISE:-}" = "1" ]; then
    echo ">>>> In-memory PM2 is out-of-date, do:"
    echo ">>>> \$ pm2 update"
  fi
  stg_st="${STG_API_INITIAL:-online}"
  if [ "$st" = "missing" ]; then
    printf '[{"name":"mai-push-api","pm2_env":{"status":"online","restart_time":0}},{"name":"mai-push-api-test","pm2_env":{"status":"%s","restart_time":0}}]\n' "$stg_st"
  else
    printf '[{"name":"mai-push-api","pm2_env":{"status":"online","restart_time":0}},{"name":"mai-push-api-test","pm2_env":{"status":"%s","restart_time":0}},{"name":"discord-bot","pm2_env":{"status":"%s","restart_time":%s}}]\n' "$stg_st" "$st" "$rt"
  fi
fi
EOF
cat > "$W/bin/gh" <<'EOF'
#!/usr/bin/env bash
# GH_FAIL_ONCE=1 … 最初の 1 回だけ失敗する（マージ直後の GitHub API の一時的な失敗を模す）
if [ "${GH_FAIL_ONCE:-}" = "1" ] && [ ! -e "$TEST_LOG.ghfail" ]; then
  : > "$TEST_LOG.ghfail"; echo "HTTP 422: No commit found for SHA" >&2; exit 1
fi
[ "$CI_STATE" = "error" ] && { echo "HTTP 401: Bad credentials" >&2; exit 1; }
# 実際の API と同じ形の JSON を返す（auto-deploy は必ず JSON として解釈する。状態の文字列を素通しする抜け道は無い）
#   CI_JSON … 応答をそのまま指定する（必須ジョブ欠落・skipped・壊れた JSON などの場面）
if [ -n "${CI_JSON:-}" ]; then printf '%s' "$CI_JSON"; exit 0; fi
req='検査（scripts/ci/check.sh）'
case "$CI_STATE" in
  pending) printf '{"total_count":2,"check_runs":[{"name":"%s","status":"in_progress","conclusion":null},{"name":"lint","status":"completed","conclusion":"success"}]}\n' "$req" ;;
  success) printf '{"total_count":2,"check_runs":[{"name":"%s","status":"completed","conclusion":"success"},{"name":"docs-only","status":"completed","conclusion":"skipped"}]}\n' "$req" ;;
  failure) printf '{"total_count":2,"check_runs":[{"name":"%s","status":"completed","conclusion":"failure"},{"name":"lint","status":"completed","conclusion":"success"}]}\n' "$req" ;;
  *) echo "unexpected CI_STATE=$CI_STATE" >&2; exit 1 ;;
esac
EOF
cat > "$W/bin/sleep" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
# pgrep の代役: pre-push フック経由で動くときは親の `git push` が稼働中のため、本物の pgrep -x git が
# 常にヒットして index.lock 復旧テスト（#14）が偽陰性になる。PGREP_GIT=1 のときだけ「git 稼働中」を模す。
cat > "$W/bin/pgrep" <<'EOF'
#!/usr/bin/env bash
if [ "${PGREP_GIT:-0}" = "1" ]; then echo "99999"; exit 0; fi
exit 1
EOF
# curl の代役:
#   - Discord 通知: 標準入力の本文が正しい JSON かを確かめて記録（壊れていれば BAD_JSON）
#   - smoke test: 本番に配置された app.txt の中身が PROD_BAD / WORKER_BAD と同じなら失敗を返す
#     （「悪いコミット」を表す。ロールバックで中身が戻れば成功に戻る）。PROD_CODE は常に返すコード
#   - CONCURRENT=1: 本番の smoke 中に、同じツリーへ cron のコミットを模して 1 件コミットする
#   - Bot トークンが引数に出ていないかも確かめる
cat > "$W/bin/curl" <<'EOF'
#!/usr/bin/env bash
args="$*"
case "$args" in *"$DISCORD_BOT_TOKEN"*) echo "TOKEN_IN_ARGV" >> "$TEST_LOG" ;; esac
content() { tr -d '\r\n' < "$AUTO_DEPLOY_PROD_DIR/app.txt" 2>/dev/null; }
case "$args" in
  *discord.com*)
    if title="$(python3 -c 'import sys,json; print(json.loads(sys.stdin.buffer.read().decode("utf-8"))["embeds"][0]["title"])' 2>/dev/null)"; then
      echo "ALERT $(printf '%s' "$title" | tr -d '\r')" >> "$TEST_LOG"
    else
      echo "BAD_JSON" >> "$TEST_LOG"
    fi
    exit 0 ;;
  *3002/api/health/live*)
    if [ -n "${WORKER_BAD:-}" ] && [ "$(content)" = "$WORKER_BAD" ]; then printf '500'; else printf '200'; fi
    exit 0 ;;
  *8080/api/notify*|*8081/api/notify*) printf '401'; exit 0 ;;
  *8080*)
    if [ -n "${PROD_CODE:-}" ]; then printf '%s' "$PROD_CODE"; exit 0; fi
    if [ -n "${PROD_BAD:-}" ] && [ "$(content)" = "$PROD_BAD" ]; then
      if [ "${CONCURRENT:-}" = "1" ] && [ ! -e "$TEST_LOG.concurrent" ]; then
        touch "$TEST_LOG.concurrent"
        ( cd "$AUTO_DEPLOY_PROD_DIR" && echo data > cron-data.txt && git add cron-data.txt \
          && git -c user.email=t@t -c user.name=t commit -q -m cron-data ) >/dev/null 2>&1
      fi
      printf '500'; exit 0
    fi
    printf '200'; exit 0 ;;
  *8081*) printf '%s' "${STG_CODE:-200}"; exit 0 ;;
esac
printf '000'
EOF
# node の代役（DRIFT_SIM=1 のときだけ使う）: node_modules の乖離検査を模す。
#   ツリーの app.txt（＝lockfile の代わり）と .nm-synced（＝node_modules の実体の代わり。未追跡）が一致すれば乖離なし
cat > "$W/bin/fake-node" <<'EOF'
#!/usr/bin/env bash
case "${1:-}" in
  *check-node-modules-drift.js)
    [ "${DRIFT_SIM:-}" = "1" ] || exit 0
    [ "$(tr -d '\r\n' < app.txt 2>/dev/null)" = "$(tr -d '\r\n' < .nm-synced 2>/dev/null)" ] && exit 0
    exit 10 ;;
esac
exit 0
EOF
if ! command -v flock >/dev/null 2>&1; then
  printf '#!/usr/bin/env bash\nexit 0\n' > "$W/bin/flock"
fi
chmod +x "$W/bin/"*
export PATH="$W/bin:$PATH"
export DISCORD_BOT_TOKEN="dummy-bot-token-for-test" DISCORD_CHANNEL_ID="123"
export NODE_BIN="$(type -P true)"   # node_modules の乖離検査を常に「乖離なし」にする（command -v は組み込みを返す）
export TEST_LOG="$W/log"
export PYTHONIOENCODING=utf-8

g() { git -c user.email=t@t -c user.name=t -c core.autocrlf=false "$@"; }

setup() { # 新しいリモート・本番・staging を作る（main に A、本番は A、staging は別ブランチ、main に B を追加）
  rm -rf "$W/remote.git" "$W/prod" "$W/stg" "$W/dev" "$W/state" "$W/state.gitcfg-warned" "$W/elsewhere" "$W/lock" "$TEST_LOG" "$TEST_LOG.concurrent" "$TEST_LOG.rt" "$TEST_LOG.ghfail" "$W/out"
  : > "$TEST_LOG"
  g init -q --bare -b main "$W/remote.git"
  g clone -q "$W/remote.git" "$W/dev" 2>/dev/null
  echo A > "$W/dev/app.txt"; echo K > "$W/dev/keep.txt"; echo S > "$W/dev/my file.txt"
  # npm-deploy.sh の代役（本番・staging ツリーの中から呼ばれる。巻き戻し後は旧コミットの版が呼ばれる）
  #   NPM_FAIL       … 空白区切り。app.txt の中身がこのどれかなら依存同期に失敗する（node_modules は壊れた状態で残る）
  #   NPM_FAIL_STAGE … stg / prod（未指定なら両方で NPM_FAIL を適用）
  mkdir -p "$W/dev/scripts/deploy"
  cat > "$W/dev/scripts/deploy/npm-deploy.sh" <<'EOF'
#!/usr/bin/env bash
c="$(tr -d '\r\n' < app.txt)"
stage="prod"
[ "${ROOT:-}" = "${AUTO_DEPLOY_STG_DIR:-}" ] && stage="stg"
echo "npm-deploy $c CALLER_ROLLBACK=${NPM_DEPLOY_CALLER_ROLLBACK:-}" >> "$TEST_LOG"
echo "npm-deploy-stage $stage ROOT=${ROOT:-} $c" >> "$TEST_LOG"
if [ -z "${NPM_FAIL_STAGE:-}" ] || [ "$NPM_FAIL_STAGE" = "$stage" ]; then
  case " ${NPM_FAIL:-} " in *" $c "*) echo broken > .nm-synced; exit 1 ;; esac
fi
echo "$c" > .nm-synced
EOF
  g -C "$W/dev" add -A; g -C "$W/dev" commit -q -m A; g -C "$W/dev" push -q origin HEAD:main
  g clone -q "$W/remote.git" "$W/prod"; echo A > "$W/prod/.nm-synced"
  g clone -q "$W/remote.git" "$W/stg"; echo A > "$W/stg/.nm-synced"; g -C "$W/stg" checkout -q -b docs/other
  # 念のため: 本番役・staging 役・リモート役が使い捨てのディレクトリの中のリポジトリであること（外に触れていたら即中止）
  for r in "$W/prod" "$W/stg" "$W/dev"; do
    case "$(g -C "$r" rev-parse --absolute-git-dir 2>/dev/null)" in "$W"/*) ;; *) echo "[test-auto-deploy] 中止: $r が使い捨てのリポジトリではない" >&2; exit 2 ;; esac
  done
  A="$(g -C "$W/prod" rev-parse HEAD)"
  printf '{"lastDeployedCommit":"%s"}\n' "$A" > "$W/state"
  # 通知の JSON が壊れないか試すため、改行と " を含むコミットメッセージを 2 件にする
  echo B0 > "$W/dev/note.txt"; g -C "$W/dev" add note.txt; g -C "$W/dev" commit -q -m 'fix "quoted" title'
  echo B > "$W/dev/app.txt"; g -C "$W/dev" commit -q -am "B"$'\n\n'"body line"; g -C "$W/dev" push -q origin HEAD:main
  B="$(g -C "$W/dev" rev-parse HEAD)"
}
add_commit() { # 内容 → main に新しいコミット
  echo "$1" > "$W/dev/app.txt"; g -C "$W/dev" commit -q -am "$1"; g -C "$W/dev" push -q origin HEAD:main
  g -C "$W/dev" rev-parse HEAD
}
run() {
  AUTO_DEPLOY_PROD_DIR="$W/prod" AUTO_DEPLOY_STG_DIR="$W/stg" \
  AUTO_DEPLOY_STATE_FILE="$W/state" AUTO_DEPLOY_LOCK_FILE="$W/lock" AUTO_DEPLOY_REPO="test/repo" \
    bash "$DEPLOY" >> "$W/out" 2>&1
}
state() { python3 -c "import sys,json;print(json.load(sys.stdin).get('$1',''))" < "$W/state" | tr -d '\r'; }
prod_head() { g -C "$W/prod" rev-parse HEAD; }
alerts() { grep -c '^ALERT' "$TEST_LOG"; }

fail=0; n=0
check() { # 説明 条件（評価結果）
  n=$((n + 1))
  if [ "$2" != "0" ]; then echo "  NG: $1"; fail=1; fi
}
t() { "$@" >/dev/null 2>&1; echo $?; }
no_bad_json() { check "通知の JSON が正しい（$1）" "$(t bash -c "! grep -q -e BAD_JSON -e TOKEN_IN_ARGV '$TEST_LOG'")"; }

# 1. CI 実行中 → 何もしない（次の回へ）。状態も変えない
setup; CI_STATE=pending run
check "CI 実行中なら本番は A のまま" "$(t test "$(prod_head)" = "$A")"
check "CI 実行中なら通知しない" "$(t test "$(alerts)" = "0")"
check "CI 実行中なら pm2 を触らない" "$(t bash -c "! grep -q pm2 '$TEST_LOG'")"

# 2. CI 失敗 → 配置しない・1 回だけ通知・同じコミットで再試行しない
setup; CI_STATE=failure run; CI_STATE=failure run
check "CI 失敗なら本番は A のまま" "$(t test "$(prod_head)" = "$A")"
check "CI 失敗は failedCommit に記録" "$(t test "$(state failedCommit)" = "$B")"
check "CI 失敗の通知は 1 回だけ" "$(t test "$(alerts)" = "1")"
no_bad_json "CI 失敗"

# 3. gh が使えない → 保留（止める）。通知は 1 回、解消すれば同じコミットを再試行する
setup; CI_STATE=error run; CI_STATE=error run
check "CI 不明なら本番は A のまま" "$(t test "$(prod_head)" = "$A")"
check "CI 不明は ci-unknown" "$(t test "$(state status)" = "ci-unknown")"
check "CI 不明は failedCommit にしない" "$(t test -z "$(state failedCommit)")"
check "CI 不明の通知は 1 回だけ" "$(t test "$(alerts)" = "1")"
CI_STATE=success run
check "CI が取れるようになれば同じコミットを配置" "$(t test "$(prod_head)" = "$B")"

# 3b. webhook 経由（AUTO_DEPLOY_CI_UNKNOWN_RETRY=1）で CI が取れない → 保留にせず次の回へ（通知もしない）
#     マージ直後の GitHub API の一時的な失敗で webhook の追跡が止まらないように（2026-11-29 17:34 実例）
setup; AUTO_DEPLOY_CI_UNKNOWN_RETRY=1 CI_STATE=error run
check "webhook 経由で CI 不明なら本番は A のまま" "$(t test "$(prod_head)" = "$A")"
check "webhook 経由で CI 不明なら blockedCommit にしない" "$(t test -z "$(state blockedCommit)")"
check "webhook 経由で CI 不明なら通知しない" "$(t test "$(alerts)" = "0")"
AUTO_DEPLOY_CI_UNKNOWN_RETRY=1 CI_STATE=success run
check "webhook 経由で CI が取れるようになれば配置" "$(t test "$(prod_head)" = "$B")"
check "webhook 経由の目印を pm2 restart --update-env に持ち込まない" "$(t bash -c "! grep -q 'CI_UNKNOWN_RETRY=' '$TEST_LOG'")"
check "CI 不明のとき gh のエラーをログに残す" "$(t grep -q 'gh の照会に失敗: HTTP 401' "$W/out")"

# 3c. cron でも gh の失敗が 1 回だけなら、再試行で CI 成功を確認して配置する（保留・通知にしない）
setup; GH_FAIL_ONCE=1 CI_STATE=success run
check "gh が 1 回失敗しても再試行で配置" "$(t test "$(prod_head)" = "$B")"
check "gh が 1 回失敗しても保留にせず成功で終わる" "$(t test "$(state status)" = "success")"
check "gh が 1 回失敗しても CI 不明の通知は出さない" "$(t bash -c "! grep -q 'CI の結果を確認できません' '$TEST_LOG'")"

# 3d. 目印が 1 以外（cron の誤設定など）なら従来どおり保留＋通知
setup; AUTO_DEPLOY_CI_UNKNOWN_RETRY=0 CI_STATE=error run
check "目印が 1 以外なら CI 不明は保留" "$(t test "$(state status)" = "ci-unknown")"

# 4. 正常系 → 本番は B に ff、staging は staging ブランチ、API とワーカーを再起動
setup; CI_STATE=success run
check "成功なら本番は B" "$(t test "$(prod_head)" = "$B")"
check "成功なら lastDeployedCommit=B" "$(t test "$(state lastDeployedCommit)" = "$B")"
check "staging は staging ブランチ" "$(t test "$(g -C "$W/stg" branch --show-current)" = "staging")"
check "staging にいたブランチ（docs/other）は書き換えない" "$(t test "$(g -C "$W/stg" rev-parse docs/other)" = "$A")"
check "本番 API を再起動" "$(t grep -q 'pm2 restart mai-push-api --update-env' "$TEST_LOG")"
check "本番ワーカーを再起動" "$(t grep -q 'pm2 restart mai-push-worker --update-env' "$TEST_LOG")"
check "本番 discord-bot を再起動" "$(t grep -q 'pm2 restart discord-bot --update-env' "$TEST_LOG")"
no_bad_json "成功（新コミット 2 件・改行と \" を含む）"
CI_STATE=success run
check "成功後の再実行では何もしない" "$(t test "$(grep -c 'pm2 restart mai-push-api --update-env' "$TEST_LOG")" = "1")"

# 5. 本番ツリーに未コミットの変更 → 保留して変更を消さない。片付けば再試行
setup; echo local-edit >> "$W/prod/app.txt"; CI_STATE=success run
check "未コミットの変更があれば本番は A のまま" "$(t test "$(prod_head)" = "$A")"
check "未コミットの変更を消さない" "$(t grep -q local-edit "$W/prod/app.txt")"
check "prod-dirty を記録" "$(t test "$(state status)" = "prod-dirty")"
g -C "$W/prod" checkout -q -- app.txt; CI_STATE=success run
check "変更が片付けば同じコミットを配置" "$(t test "$(prod_head)" = "$B")"

# 6. 本番ツリーに未 push のコミット（cron の push 失敗）→ 保留してコミットを消さない
setup; echo data > "$W/prod/data.txt"; g -C "$W/prod" add data.txt; g -C "$W/prod" commit -q -m data
LOCAL="$(prod_head)"; CI_STATE=success run
check "未 push のコミットがあれば本番はそのまま" "$(t test "$(prod_head)" = "$LOCAL")"
check "prod-diverged を記録" "$(t test "$(state status)" = "prod-diverged")"

# 7. staging ツリーに未コミットの変更 → 保留（本番も触らない）
setup; echo stg-edit >> "$W/stg/app.txt"; CI_STATE=success run
check "staging が dirty なら本番は A のまま" "$(t test "$(prod_head)" = "$A")"
check "staging の変更を消さない" "$(t grep -q stg-edit "$W/stg/app.txt")"

# 8. staging の smoke 失敗 → 本番に触らない・再試行しない
setup; CI_STATE=success STG_CODE=500 run; CI_STATE=success STG_CODE=500 run
check "staging 失敗なら本番は A のまま" "$(t test "$(prod_head)" = "$A")"
check "staging 失敗の通知は 1 回だけ" "$(t test "$(alerts)" = "1")"

# 9. 本番の smoke 失敗（悪いコミット）→ A に戻して再起動・戻した後は PASS・再試行しない
setup; CI_STATE=success PROD_BAD=B run
check "本番失敗なら A に戻す" "$(t test "$(prod_head)" = "$A")"
check "rolled-back を記録" "$(t test "$(state status)" = "rolled-back")"
check "ロールバック後もワーカーを再起動" "$(t test "$(grep -c 'pm2 restart mai-push-worker' "$TEST_LOG")" = "2")"
before="$(grep -c pm2 "$TEST_LOG")"; CI_STATE=success PROD_BAD=B run
check "ロールバックしたコミットは再試行しない" "$(t test "$(grep -c pm2 "$TEST_LOG")" = "$before")"
C="$(add_commit C)"; CI_STATE=success PROD_BAD=B run
check "新しいコミットで再開し本番は C" "$(t test "$(prod_head)" = "$C")"

# 10. ワーカーだけ異常（API は正常）→ ロールバック（ワーカーの確認が効いていること）
setup; CI_STATE=success WORKER_BAD=B run
check "ワーカー異常なら A に戻す" "$(t test "$(prod_head)" = "$A")"
check "ワーカー異常も rolled-back" "$(t test "$(state status)" = "rolled-back")"

# 10b. discord-bot だけ異常（落ちる）→ ロールバック。成功時は discord-bot も再起動している
setup; CI_STATE=success BOT_BAD=B run
check "discord-bot 異常なら A に戻す" "$(t test "$(prod_head)" = "$A")"
check "discord-bot 異常も rolled-back" "$(t test "$(state status)" = "rolled-back")"
check "discord-bot を再起動（配置時とロールバック時）" "$(t test "$(grep -c 'pm2 restart discord-bot --update-env' "$TEST_LOG")" = "2")"

# 10c. discord-bot がクラッシュループ（online に見えるが再起動回数が増え続ける）→ ロールバック
setup; CI_STATE=success BOT_CRASH=B run
check "クラッシュループなら A に戻す" "$(t test "$(prod_head)" = "$A")"

# 10d. pm2 jlist の前に警告行が出ても、正しく読んで配置する（誤ってロールバックしない）
setup; CI_STATE=success JLIST_NOISE=1 run
check "jlist に警告行があっても本番は B" "$(t test "$(prod_head)" = "$B")"
check "jlist に警告行があっても success" "$(t test "$(state status)" = "success")"

# 10e. discord-bot を運用で止めている / 未登録 → 起こさず、確認もしない（配置は成功する）
for init in stopped missing; do
  setup; CI_STATE=success BOT_INITIAL=$init run
  check "discord-bot が $init なら配置は成功" "$(t test "$(prod_head)" = "$B")"
  check "discord-bot が $init なら再起動しない" "$(t bash -c "! grep -q 'pm2 restart discord-bot' '$TEST_LOG'")"
done

# 11. 戻しても直らない → rolled-back-unhealthy
setup; CI_STATE=success PROD_CODE=500 run
check "戻しても異常なら rolled-back-unhealthy" "$(t test "$(state status)" = "rolled-back-unhealthy")"

# 12. smoke の最中に cron が同じツリーへコミット → 自動ロールバックせず、コミットを消さない
setup; CI_STATE=success PROD_BAD=B CONCURRENT=1 run
check "同時コミットがあればロールバックしない" "$(t test "$(state status)" = "rollback-skipped")"
check "同時コミットを消さない" "$(t g -C "$W/prod" log -1 --format=%s HEAD)"
check "同時コミットが HEAD に残る" "$(t test "$(g -C "$W/prod" log -1 --format=%s HEAD)" = "cron-data")"
no_bad_json "ロールバック系"

# 13. 本番が「幻影 dirty」（index だけ staged・実ファイルは HEAD と一致）→ reset で復旧して配置する
setup
echo phantom > "$W/prod/app.txt"; g -C "$W/prod" add app.txt; echo A > "$W/prod/app.txt"
CI_STATE=success run
check "幻影 dirty（本番）は復旧して本番は B" "$(t test "$(prod_head)" = "$B")"
check "幻影 dirty（本番）復旧後は success" "$(t test "$(state status)" = "success")"

# 14. 幻影 dirty + 古い index.lock の残骸 → ロックを除去して復旧する
setup
echo phantom > "$W/prod/app.txt"; g -C "$W/prod" add app.txt; echo A > "$W/prod/app.txt"
touch -d "20 minutes ago" "$W/prod/.git/index.lock"
CI_STATE=success run
check "古い index.lock があっても復旧して本番は B" "$(t test "$(prod_head)" = "$B")"
check "index.lock の残骸は除去される" "$(t test ! -e "$W/prod/.git/index.lock")"

# 14b. 古い index.lock があっても git プロセス稼働中なら除去せず保留する
setup
echo phantom > "$W/prod/app.txt"; g -C "$W/prod" add app.txt; echo A > "$W/prod/app.txt"
touch -d "20 minutes ago" "$W/prod/.git/index.lock"
PGREP_GIT=1 CI_STATE=success run
check "git 稼働中なら古い index.lock を除去せず本番は A のまま" "$(t test "$(prod_head)" = "$A")"
check "git 稼働中なら index.lock は残る" "$(t test -e "$W/prod/.git/index.lock")"

# 15. 実ファイルも変わっている（本物の dirty）→ 復旧しない・消さない
setup
echo phantom > "$W/prod/app.txt"; g -C "$W/prod" add app.txt; echo real-edit >> "$W/prod/app.txt"
CI_STATE=success run
check "本物の dirty は復旧せず本番は A のまま" "$(t test "$(prod_head)" = "$A")"
check "本物の dirty は prod-dirty を記録" "$(t test "$(state status)" = "prod-dirty")"
check "本物の dirty の内容を消さない" "$(t grep -q real-edit "$W/prod/app.txt")"

# 16. staging が幻影 dirty → 復旧して配置する
setup
echo phantom > "$W/stg/app.txt"; g -C "$W/stg" add app.txt; echo A > "$W/stg/app.txt"
CI_STATE=success run
check "幻影 dirty（staging）は復旧して本番は B" "$(t test "$(prod_head)" = "$B")"

# 17. 起動元から AUTO_DEPLOY_SELF_COPY=1 を受け継いでも、本物のスクリプトを消さない
#     （2026-11-29 実事故: pm2 --update-env で API に残った変数が webhook 経由で伝わり、trap が本物を消した）
#     リポジトリのファイルを消さないよう、コピーを「本物」として起動して確かめる
setup
mkdir -p "$W/ops"; cp "$DEPLOY" "$W/ops/auto-deploy.sh"
AUTO_DEPLOY_SELF_COPY=1 AUTO_DEPLOY_PROD_DIR="$W/prod" AUTO_DEPLOY_STG_DIR="$W/stg" \
AUTO_DEPLOY_STATE_FILE="$W/state" AUTO_DEPLOY_LOCK_FILE="$W/lock" AUTO_DEPLOY_REPO="test/repo" CI_STATE=success \
  bash "$W/ops/auto-deploy.sh" >> "$W/out" 2>&1
check "AUTO_DEPLOY_SELF_COPY=1 を受け継いでも本物のスクリプトは残る" "$(t test -f "$W/ops/auto-deploy.sh")"
check "AUTO_DEPLOY_SELF_COPY=1 を受け継いでも配置は行われる" "$(t test "$(prod_head)" = "$B")"
check "pm2 へ AUTO_DEPLOY_SELF_COPY を渡さない" "$(t bash -c "! grep -q 'SELF_COPY=1' '$TEST_LOG'")"

# 13. 実行権限だけ変わった（中身は同じ）→ HEAD の権限に戻して配置を続ける（2026-12-03 実測）
setup; g -C "$W/prod" config core.fileMode true; g -C "$W/stg" config core.fileMode true
chmod +x "$W/prod/app.txt" "$W/prod/keep.txt" "$W/stg/app.txt"; CI_STATE=success run
check "実行権限だけの変更なら本番も配置する" "$(t test "$(prod_head)" = "$B")"
check "実行権限だけの変更なら success" "$(t test "$(state status)" = "success")"
check "本番の実行権限は HEAD に戻る" "$(t test ! -x "$W/prod/keep.txt")"
check "実行権限を戻したことをログに残す" "$(t grep -q '実行権限だけ変わっていた' "$W/out")"
check "実行権限だけの変更では警告を出さない（成功の通知だけ）" "$(t bash -c "! grep '^ALERT' '$TEST_LOG' | grep -qv 成功")"

# 14. 実行権限＋中身の変更 → 従来どおり保留して何も変えない（権限も中身も残す）
setup; g -C "$W/prod" config core.fileMode true
chmod +x "$W/prod/keep.txt"; echo local-edit >> "$W/prod/app.txt"; CI_STATE=success run
check "中身の変更もあれば本番は A のまま" "$(t test "$(prod_head)" = "$A")"
check "中身の変更もあれば prod-dirty" "$(t test "$(state status)" = "prod-dirty")"
check "中身の変更もあれば実行権限も戻さない" "$(t test -x "$W/prod/keep.txt")"
check "中身の変更を消さない（権限と一緒）" "$(t grep -q local-edit "$W/prod/app.txt")"

# 15. 本番の git 設定が core.bare=true → 保留して通知。直れば配置
setup; g -C "$W/prod" config core.bare true; CI_STATE=success run; CI_STATE=success run
check "core.bare=true なら本番は A のまま" "$(t test "$(g -C "$W/prod" --work-tree="$W/prod" rev-parse HEAD)" = "$A")"
check "core.bare=true なら git-config を記録" "$(t test "$(state status)" = "git-config")"
check "core.bare=true の通知は 1 回だけ" "$(t test "$(alerts)" = "1")"
check "core.bare=true なら staging にも配置しない" "$(t test "$(g -C "$W/stg" branch --show-current)" = "docs/other")"
check "core.bare=true の通知の JSON が正しい" "$(t bash -c "! grep -q -e BAD_JSON -e TOKEN_IN_ARGV '$TEST_LOG'")"
g -C "$W/prod" config core.bare false; CI_STATE=success run
check "core.bare を戻せば配置" "$(t test "$(prod_head)" = "$B")"

# 16. core.worktree が設定されている → 保留
setup; g -C "$W/prod" config core.worktree "$W/elsewhere"; CI_STATE=success run
check "core.worktree があれば git-config を記録" "$(t test "$(state status)" = "git-config")"

# 17. Windows の git が書く値（symlinks=false・ignorecase=true）→ 配置は続け、通知は内容が変わったときだけ
setup; g -C "$W/prod" config core.symlinks false; g -C "$W/prod" config core.ignorecase true
CI_STATE=success run; C="$(add_commit C)"; CI_STATE=success run
check "Windows の値があっても配置する" "$(t test "$(prod_head)" = "$C")"
check "Windows の値の通知は 1 回だけ" "$(t test "$(grep -c 'Windows の値' "$TEST_LOG")" = "1")"
check "Windows の値はログに毎回残す" "$(t test "$(grep -c 'Windows の git が書く値' "$W/out")" = "2")"
g -C "$W/prod" config --unset core.symlinks; g -C "$W/prod" config core.ignorecase false
D="$(add_commit D)"; CI_STATE=success run
check "Windows の値を戻せば警告の記録を消す" "$(t test ! -e "$W/state.gitcfg-warned")"

# 18. 実行権限の変更が index に登録されている（共有フォルダ越しの git add）→ 戻して配置（レビュー指摘）
setup; g -C "$W/prod" config core.fileMode true
chmod +x "$W/prod/keep.txt" "$W/prod/my file.txt"; g -C "$W/prod" add keep.txt "my file.txt"; CI_STATE=success run
check "staged の実行権限だけなら配置する" "$(t test "$(prod_head)" = "$B")"
check "staged の実行権限も HEAD に戻る" "$(t test ! -x "$W/prod/keep.txt")"
check "空白を含むパスも戻す" "$(t test ! -x "$W/prod/my file.txt")"

# 19. 作業ツリーは HEAD と同じだが別の中身が staged され、実行権限も変わっている → 止めて staged を消さない
setup; g -C "$W/prod" config core.fileMode true
echo staged-edit > "$W/prod/keep.txt"; g -C "$W/prod" add keep.txt; echo K > "$W/prod/keep.txt"; chmod +x "$W/prod/keep.txt"
CI_STATE=success run
check "staged の中身があれば本番は A のまま" "$(t test "$(prod_head)" = "$A")"
check "staged の中身を消さない" "$(t test "$(g -C "$W/prod" show :keep.txt)" = "staged-edit")"

# 20. ファイルがシンボリックリンクに変わった → 止める
setup; g -C "$W/prod" config core.fileMode true
rm -f "$W/prod/keep.txt"; ln -s app.txt "$W/prod/keep.txt"; CI_STATE=success run
check "シンボリックリンクへの変化では本番は A のまま" "$(t test "$(prod_head)" = "$A")"

# 21. 設定値の表記ゆれ（core.bare=1）も止める。core.worktree が本番自身を指すだけなら止めない
setup; g -C "$W/prod" config core.bare 1; CI_STATE=success run
check "core.bare=1 でも git-config を記録" "$(t test "$(state status)" = "git-config")"
check "core.bare=1 の理由をログに書く" "$(t grep -q '止める: core.bare=true' "$W/out")"
setup; g -C "$W/prod" config core.worktree "$W/prod"; CI_STATE=success run
check "core.worktree が本番自身なら配置する" "$(t test "$(prod_head)" = "$B")"

# ---- PR #299 レビュー対応 ----
# 22. CI 必須ジョブ（検査）がまだ check-run に無い（他のジョブだけ成功）→ pending（配置しない・通知しない）
setup; CI_STATE=success CI_JSON='{"check_runs":[{"name":"lint","status":"completed","conclusion":"success"}]}' run
check "必須ジョブが無ければ本番は A のまま" "$(t test "$(prod_head)" = "$A")"
check "必須ジョブが無ければ通知しない" "$(t test "$(alerts)" = "0")"
check "必須ジョブが無ければ failedCommit にしない" "$(t test -z "$(state failedCommit)")"

# 23. check-run が 0 件 → pending
setup; CI_STATE=success CI_JSON='{"total_count":0,"check_runs":[]}' run
check "check-run が 0 件なら本番は A のまま" "$(t test "$(prod_head)" = "$A")"

# 24. 必須ジョブが skipped（検査が走っていない）→ 成功扱いにしない（failure）
setup; CI_STATE=success CI_JSON='{"check_runs":[{"name":"検査（scripts/ci/check.sh）","status":"completed","conclusion":"skipped"}]}' run
check "必須ジョブが skipped なら本番は A のまま" "$(t test "$(prod_head)" = "$A")"
check "必須ジョブが skipped なら ci-failed" "$(t test "$(state status)" = "ci-failed")"

# 25. 必須ジョブは成功でも、他のジョブが失敗 → failure
setup; CI_STATE=success CI_JSON='{"check_runs":[{"name":"検査（scripts/ci/check.sh）","status":"completed","conclusion":"success"},{"name":"links","status":"completed","conclusion":"failure"}]}' run
check "他のジョブの失敗でも配置しない" "$(t test "$(state status)" = "ci-failed")"

# 26. 応答が JSON として読めない → unknown（保留して通知）。状態の文字列を素通しで信用しない
setup; CI_STATE=success CI_JSON='success' run
check "JSON でない応答は ci-unknown" "$(t test "$(state status)" = "ci-unknown")"
check "JSON でない応答なら本番は A のまま" "$(t test "$(prod_head)" = "$A")"

# 27. 依存同期（npm-deploy.sh）が本番で失敗 → 旧コミットへ戻し、旧 lockfile で依存を同期し直して再起動・確認（B2）
setup; NODE_BIN="$W/bin/fake-node" DRIFT_SIM=1 NPM_FAIL=B NPM_FAIL_STAGE=prod CI_STATE=success run
check "依存同期の失敗で本番を A に戻す" "$(t test "$(prod_head)" = "$A")"
check "依存同期の失敗は npm-deploy-failed" "$(t test "$(state status)" = "npm-deploy-failed")"
check "依存同期の失敗は failedCommit=B" "$(t test "$(state failedCommit)" = "$B")"
check "配置時は巻き戻しを呼び出し側に任せる（NPM_DEPLOY_CALLER_ROLLBACK=1）" "$(t grep -q 'npm-deploy B CALLER_ROLLBACK=1' "$TEST_LOG")"
check "戻した後に旧 lockfile（A）で依存を同期し直す" "$(t grep -q 'npm-deploy A CALLER_ROLLBACK=$' "$TEST_LOG")"
check "依存は A の状態に戻る" "$(t test "$(tr -d '\r\n' < "$W/prod/.nm-synced")" = "A")"
check "戻した後に本番を再起動（1 回だけ。新コミットのまま再起動しない）" "$(t test "$(grep -c 'pm2 restart mai-push-api --update-env' "$TEST_LOG")" = "1")"
check "本番ツリーに未コミットの変更を残さない" "$(t test -z "$(g -C "$W/prod" status --porcelain --untracked-files=no)")"
before="$(grep -c pm2 "$TEST_LOG")"; NODE_BIN="$W/bin/fake-node" DRIFT_SIM=1 NPM_FAIL=B NPM_FAIL_STAGE=prod CI_STATE=success run
check "依存同期に失敗したコミットは再試行しない" "$(t test "$(grep -c pm2 "$TEST_LOG")" = "$before")"
no_bad_json "依存同期の失敗"

# 28. 依存同期が本番で失敗し、旧 lockfile での同期も失敗 → 失敗として通知（本番は A のコード）
setup; NODE_BIN="$W/bin/fake-node" DRIFT_SIM=1 NPM_FAIL="B A" NPM_FAIL_STAGE=prod CI_STATE=success run
check "巻き戻しの依存同期も失敗なら npm-deploy-failed-rollback-failed" "$(t test "$(state status)" = "npm-deploy-failed-rollback-failed")"
check "巻き戻しの依存同期も失敗でもコードは A" "$(t test "$(prod_head)" = "$A")"

# 29. 依存を更新したコミットで本番 smoke が失敗 → コードと依存の両方を A に戻す
setup; NODE_BIN="$W/bin/fake-node" DRIFT_SIM=1 PROD_BAD=B CI_STATE=success run
check "smoke 失敗のロールバックで依存も A に戻す" "$(t test "$(tr -d '\r\n' < "$W/prod/.nm-synced")" = "A")"
check "smoke 失敗のロールバックは rolled-back" "$(t test "$(state status)" = "rolled-back")"

# 30. 状態ファイルに書けない → 成功を記録できなかったことを隠さない（通知して失敗で終わる）
setup; : > "$W/notadir"
AUTO_DEPLOY_PROD_DIR="$W/prod" AUTO_DEPLOY_STG_DIR="$W/stg" \
AUTO_DEPLOY_STATE_FILE="$W/notadir/state" AUTO_DEPLOY_LOCK_FILE="$W/lock" AUTO_DEPLOY_REPO="test/repo" CI_STATE=success \
  bash "$DEPLOY" >> "$W/out" 2>&1; rc=$?
check "状態ファイルに書けなければ失敗で終わる" "$(t test "$rc" != 0)"
check "状態ファイルに書けないことをログに残す" "$(t grep -q 'ERROR: 状態ファイル' "$W/out")"
check "状態ファイルに書けないことを通知する" "$(t grep -q '状態ファイルを書けません' "$TEST_LOG")"
rm -f "$W/notadir"

# 31. staging が本番リポジトリの worktree（本番と同じ構成）で、幻影 dirty ＋古い index.lock → 除去して配置
#     （worktree では index.lock が .git/worktrees/<名前>/ にある。--git-path で解決したパスを使う）
setup; rm -rf "$W/stg"; g -C "$W/prod" worktree add -q -b docs/other "$W/stg" 2>/dev/null
echo phantom > "$W/stg/app.txt"; g -C "$W/stg" add app.txt; echo A > "$W/stg/app.txt"
STG_LOCK="$(cd "$W/stg" && g rev-parse --git-path index.lock)"; case "$STG_LOCK" in /*) ;; *) STG_LOCK="$W/stg/$STG_LOCK" ;; esac
touch -d "20 minutes ago" "$STG_LOCK"
CI_STATE=success run
check "worktree の staging でも古い index.lock を除去して配置" "$(t test "$(prod_head)" = "$B")"
check "worktree の index.lock の残骸は除去される" "$(t test ! -e "$STG_LOCK")"

# 32. webui/data のみの変更（登録者数の日次コミット）→ 本番・staging とも再起動しない
setup; CI_STATE=success run
mkdir -p "$W/dev/webui/data"; echo 10 > "$W/dev/webui/data/count.txt"
g -C "$W/dev" add webui/data/count.txt; g -C "$W/dev" commit -q -m data-only; g -C "$W/dev" push -q origin HEAD:main
DATA_C="$(g -C "$W/dev" rev-parse HEAD)"; : > "$TEST_LOG"
CI_STATE=success run
check "データのみの変更でも本番は配置される" "$(t test "$(prod_head)" = "$DATA_C")"
check "データのみの変更は success" "$(t test "$(state status)" = "success")"
check "データのみの変更では本番 API を再起動しない" "$(t bash -c "! grep -q 'pm2 restart mai-push-api --update-env' '$TEST_LOG'")"
check "データのみの変更ではワーカーを再起動しない" "$(t bash -c "! grep -q 'pm2 restart mai-push-worker' '$TEST_LOG'")"
check "データのみの変更では discord-bot を再起動しない" "$(t bash -c "! grep -q 'pm2 restart discord-bot' '$TEST_LOG'")"
check "データのみの変更では staging を再起動しない" "$(t bash -c "! grep -q 'pm2 restart mai-push-api-test' '$TEST_LOG'")"
check "再起動省略をログに残す" "$(t grep -q 'webui/data のみの変更のため' "$W/out")"

# 33. webui/data とコードの混在 → 従来どおり再起動する
echo 11 > "$W/dev/webui/data/count.txt"; echo B2 > "$W/dev/app.txt"
g -C "$W/dev" commit -q -am mixed; g -C "$W/dev" push -q origin HEAD:main
MIX_C="$(g -C "$W/dev" rev-parse HEAD)"; : > "$TEST_LOG"
CI_STATE=success run
check "混在変更は本番に配置される" "$(t test "$(prod_head)" = "$MIX_C")"
check "混在変更では本番 API を再起動する" "$(t grep -q 'pm2 restart mai-push-api --update-env' "$TEST_LOG")"
check "混在変更では staging を再起動する" "$(t grep -q 'pm2 restart mai-push-api-test' "$TEST_LOG")"

# 34. データのみでも本番 smoke が失敗 → ロールバック経路では再起動する（省略しない）
echo 12 > "$W/dev/webui/data/count.txt"
g -C "$W/dev" commit -q -am data-only-2; g -C "$W/dev" push -q origin HEAD:main
: > "$TEST_LOG"
CI_STATE=success PROD_CODE=500 run
check "データのみでも smoke 失敗はロールバックする" "$(t test "$(prod_head)" = "$MIX_C")"
check "ロールバック経路では本番 API を再起動する" "$(t grep -q 'pm2 restart mai-push-api --update-env' "$TEST_LOG")"

# 35. staging に乖離あり → ROOT="$STG_DIR" で npm-deploy.sh --apply を実行して同期成功、二重再起動なし
setup; NODE_BIN="$W/bin/fake-node" DRIFT_SIM=1 CI_STATE=success run
check "staging 乖離同期成功なら本番は B" "$(t test "$(prod_head)" = "$B")"
check "staging 乖離同期成功なら status=success" "$(t test "$(state status)" = "success")"
check "staging の依存が B に同期される" "$(t test "$(tr -d '\r\n' < "$W/stg/.nm-synced")" = "B")"
check "staging 同期時に ROOT=STG_DIR を渡す" "$(t grep -q "npm-deploy-stage stg ROOT=$W/stg B" "$TEST_LOG")"
check "mai-push-api-test が online なら npm-deploy 後の二重再起動を省略する" "$(t bash -c "! grep -q 'pm2 restart mai-push-api-test' '$TEST_LOG'")"
check "二重再起動の省略をログに残す" "$(t grep -q '二重再起動を省略' "$W/out")"

# 36. staging に乖離あり & mai-push-api-test が停止中 → npm-deploy は起動しないため auto-deploy が再起動（再起動漏れ防止）
setup; NODE_BIN="$W/bin/fake-node" DRIFT_SIM=1 STG_API_INITIAL=stopped CI_STATE=success run
check "staging 停止中＋乖離同期でも本番は B" "$(t test "$(prod_head)" = "$B")"
check "mai-push-api-test が停止中だったときは再起動を省略しない" "$(t grep -q 'pm2 restart mai-push-api-test --update-env' "$TEST_LOG")"

# 37. staging の依存同期（npm-deploy.sh）が失敗 → 本番に触らず fail_commit、再試行しない
setup; NODE_BIN="$W/bin/fake-node" DRIFT_SIM=1 NPM_FAIL=B NPM_FAIL_STAGE=stg CI_STATE=success run
NODE_BIN="$W/bin/fake-node" DRIFT_SIM=1 NPM_FAIL=B NPM_FAIL_STAGE=stg CI_STATE=success run
check "staging 依存同期失敗なら本番は A のまま" "$(t test "$(prod_head)" = "$A")"
check "staging 依存同期失敗は staging-npm-deploy-failed" "$(t test "$(state status)" = "staging-npm-deploy-failed")"
check "staging 依存同期失敗は failedCommit=B" "$(t test "$(state failedCommit)" = "$B")"
check "staging 依存同期失敗の通知は 1 回だけ" "$(t test "$(alerts)" = "1")"
check "staging 依存同期失敗なら本番 API を再起動しない" "$(t bash -c "! grep -q 'pm2 restart mai-push-api --update-env' '$TEST_LOG'")"
check "staging 依存同期失敗なら本番の npm-deploy は呼ばない" "$(t bash -c "! grep -q 'npm-deploy-stage prod' '$TEST_LOG'")"
no_bad_json "staging 依存同期失敗"

# 38. webui/data のみの変更でも staging に既存乖離がある → 依存同期して二重再起動せず成功する
setup; NODE_BIN="$W/bin/fake-node" DRIFT_SIM=1 CI_STATE=success run
mkdir -p "$W/dev/webui/data"; echo 20 > "$W/dev/webui/data/count.txt"
g -C "$W/dev" add webui/data/count.txt; g -C "$W/dev" commit -q -m data-only-stg-drift; g -C "$W/dev" push -q origin HEAD:main
DATA_C="$(g -C "$W/dev" rev-parse HEAD)"
echo stale > "$W/stg/.nm-synced"; : > "$TEST_LOG"
NODE_BIN="$W/bin/fake-node" DRIFT_SIM=1 CI_STATE=success run
check "データのみ変更＋staging 既存乖離でも本番は配置される" "$(t test "$(prod_head)" = "$DATA_C")"
check "データのみ変更＋staging 既存乖離で staging 依存が同期される" "$(t test "$(tr -d '\r\n' < "$W/stg/.nm-synced")" = "B")"
check "データのみ変更＋staging 既存乖離で二重再起動しない" "$(t bash -c "! grep -q 'pm2 restart mai-push-api-test' '$TEST_LOG'")"
check "データのみ変更なので本番 API は再起動しない" "$(t bash -c "! grep -q 'pm2 restart mai-push-api --update-env' '$TEST_LOG'")"

if [ "$fail" -ne 0 ]; then
  echo "[test-auto-deploy] 失敗（出力の末尾）:" >&2; tail -20 "$W/out" >&2
  exit 1
fi
echo "[test-auto-deploy] OK（${n} 件）"
