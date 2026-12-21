#!/usr/bin/env bash
# エージェント用ガードの判定テスト（核 guard-check.sh + 各アダプタ）。guard-rules.txt を変えたら例を足すこと。
#   核:          終了コード 0 = allow / 2 = deny / 3 = ask（deny・ask は理由が返ることも確かめる）
#   Claude Code: deny = exit 2 / ask = exit 0 + permissionDecision "ask" / allow = exit 0・出力なし
#   Codex:       ask に対応していないため、核の ask は deny（exit 2）に倒れる
#   Cursor:      標準出力 JSON の permission（allow / deny / ask）
#   Gemini CLI:  標準出力 JSON の decision（allow / deny。核の ask は deny に倒れる）
#   Antigravity: 標準出力 JSON の decision（allow / deny。核の ask は force_ask になる）
#   opencode:    プラグイン（.opencode/plugins/agent-guard.js）。判定は scripts/ci/test-guard-opencode.mjs が
#                node で実行する（deny / ask はどちらも throw。node が無い環境では飛ばす）
set -uo pipefail
cd "$(dirname "$0")/../.."
CORE="scripts/guard/guard-check.sh"
ADAPTERS="scripts/guard/adapters"

json_str() {
  local s="$1"
  s="${s//\\/\\\\}"; s="${s//\"/\\\"}"; s="${s//$'\n'/\\n}"; s="${s//$'\t'/\\t}"
  printf '"%s"' "$s"
}

fail=0; n=0
ng() { echo "  NG: $1"; fail=1; }

# ---------- 核 ----------
expect_core() { # 期待値(allow|deny|ask) コマンド
  local want="$1" cmd="$2" reason rc got
  n=$((n + 1))
  reason="$(bash "$CORE" "$cmd" 2>/dev/null)"; rc=$?
  case "$rc" in 0) got=allow ;; 2) got=deny ;; 3) got=ask ;; *) got="error(rc=$rc)" ;; esac
  if [ "$got" != "$want" ]; then ng "核: 期待 $want / 実際 $got : $cmd"; return; fi
  if [ "$want" != "allow" ] && [ -z "$reason" ]; then ng "核: 理由が返らない : $cmd"; fi
}

core_cases() { # 実行関数名を受け取り、共通のケース一覧を流す
  local ex="$1"
  # ---- 共通ルール ----
  "$ex" deny  'git push --no-verify origin agent/x'
  "$ex" deny  'git commit --no-verify -m wip'
  "$ex" deny  'SKIP_PREPUSH=1 git push origin main'
  "$ex" deny  'git push origin main'
  "$ex" deny  'git push origin HEAD:main'
  "$ex" deny  'git -C repo push origin staging'
  "$ex" deny  "$(printf 'cd repo\ngit push origin main')"
  "$ex" allow 'git push origin agent/main-fix'
  "$ex" allow 'git push -u origin docs/x && git checkout main'
  "$ex" ask   'git push --force origin agent/x'
  "$ex" ask   'git push -f origin agent/x'
  "$ex" ask   'git reset --hard origin/main'
  "$ex" ask   'git clean -fd'
  "$ex" ask   'git checkout -- .'
  "$ex" allow 'git checkout -b fix/x'
  "$ex" ask   'gh pr merge 12 --squash'
  "$ex" allow 'gh pr view 12'
  "$ex" deny  'cat .env'
  "$ex" allow 'cat .env.example'
  "$ex" allow 'npm test'
  "$ex" allow 'echo "do not use --no-verify"'
  # 名前の直後に記号・引用符
  "$ex" deny  'git push origin main;'
  "$ex" deny  "git push origin 'main'"
  "$ex" deny  'git push origin agent/x:main; echo done'
  "$ex" deny  'git push origin HEAD:refs/heads/main'
  "$ex" deny  'git push origin +main'
  "$ex" deny  'git push --all origin'
  "$ex" deny  'git push --mirror origin'
  "$ex" deny  'git push origin x --no-verify;'
  "$ex" deny  'git -c core.hooksPath=/dev/null push origin agent/x'
  "$ex" deny  'SKIP_PREPUSH="1" git push origin agent/x'
  "$ex" allow 'git log main'
  "$ex" allow 'git push origin agent/main-x'
  # 行末 \ の継続行
  "$ex" deny  "$(printf 'git push \\\norigin main')"
  "$ex" deny  "$(printf 'git push \\\n  --no-verify origin agent/x')"
  "$ex" deny  "$(printf 'git push \\\r\norigin main')"
  # 強制・作業を消す操作の別表記
  "$ex" ask   'git push origin +agent/x'
  "$ex" ask   'git push --force-if-includes origin agent/x'
  "$ex" ask   'git clean -d -f'
  "$ex" ask   'git restore -- .'
  "$ex" ask   'git checkout -f'
  # .env の表示の別表記（.env.example は対象外）。表示は Never（AGENTS.md §2・§3）なので deny
  "$ex" deny  'cat .env.production'
  "$ex" deny  'grep . .env'
  "$ex" deny  "sed -n p .env"
  "$ex" deny  'cat .env|head'
  "$ex" allow 'grep API_KEY .env.example'
  # 区切り文字経由の .env 表示（^ 始まりでないケース。正規表現のブラケット内クラスが
  # 正しく認識されているかを固定する——閉じ括弧の書き損じがここで検出される）
  "$ex" deny  'echo x;cat .env'
  "$ex" deny  'echo x && cat .env'
  # .env 系の別名・別経路（AT-03）
  "$ex" deny  'cat .env.production.local'
  "$ex" deny  'cat .envrc'
  "$ex" deny  'cat sub/dir/.env'
  "$ex" deny  'cat < .env'
  "$ex" deny  'source .env'
  "$ex" deny  '. .env'
  "$ex" deny  'base64 .env'
  "$ex" deny  "python3 -c \"print(open('.env').read())\""
  "$ex" deny  'Get-Content .env'
  "$ex" deny  'gc .env.local'
  "$ex" ask   'cp .env /tmp/x'
  "$ex" allow 'cat .env.sample'
  "$ex" allow 'node --env-file=.env app.js'
  # 秘密鍵・認証ファイル（AT-03 / AT-08）
  "$ex" deny  'cat ~/.ssh/id_ed25519'
  "$ex" allow 'cat ~/.ssh/id_ed25519.pub'
  "$ex" deny  'cat certs/server.key'
  "$ex" deny  'cat .npmrc'
  # 大文字小文字の表記ゆれ（Windows / macOS では同じコマンド・ファイル。AT-03）
  "$ex" deny  'GIT push origin main'
  "$ex" deny  'git push origin MAIN'
  "$ex" deny  'CAT .ENV'
  "$ex" deny  'git -c CORE.HOOKSPATH=/dev/null push origin agent/x'
  # core.hooksPath / GIT_CONFIG_* によるフック無効化（AT-01）
  "$ex" deny  'git config core.hooksPath /dev/null'
  "$ex" deny  'git config --unset core.hooksPath'
  "$ex" deny  'git config --local --unset-all core.hookspath'
  "$ex" deny  'git --config-env=core.hooksPath=X push origin agent/x'
  "$ex" deny  'git config -e'
  "$ex" deny  'git config --remove-section core'
  "$ex" deny  'GIT_CONFIG_COUNT=1 git push origin agent/x'
  "$ex" deny  'export GIT_CONFIG_PARAMETERS=x'
  "$ex" allow 'git log -S core.hooksPath'
  "$ex" allow 'git config --list'
  "$ex" allow 'git config user.name Someone'
  # push の別名（AT-03）
  "$ex" deny  'git push --branches origin'
  # GitHub CLI（AT-03）
  "$ex" deny  'gh auth token'
  "$ex" deny  'gh auth status --show-token'
  "$ex" allow 'gh auth status'
  "$ex" ask   'gh api -X PUT repos/o/r/pulls/1/merge'
  "$ex" ask   'gh api --method=DELETE repos/o/r/git/refs/heads/x'
  "$ex" ask   'gh api repos/o/r/issues/1/comments -f body=x'
  "$ex" allow 'gh api repos/o/r/pulls/1'
  # ガード・フック・エージェント設定自体の改変（AT-01）
  "$ex" deny  'echo x > scripts/guard/guard-rules.txt'
  "$ex" deny  ': >scripts/guard/guard-rules.txt'
  "$ex" deny  'echo x >> .git/config'
  "$ex" deny  'sed -i s/a/b/ scripts/guard/guard-rules.txt'
  "$ex" deny  'rm .claude/settings.json'
  "$ex" deny  'Remove-Item .agents/hooks.json'
  "$ex" deny  'mv scripts/hooks/pre-push /tmp/'
  "$ex" deny  'chmod -x scripts/hooks/pre-push'
  "$ex" deny  'git checkout main -- scripts/guard/guard-check.sh'
  "$ex" allow 'cat scripts/guard/guard-rules.txt'
  "$ex" allow 'git diff origin/main -- scripts/guard'
  "$ex" allow 'git commit -m "docs: .claude/ の説明"'
  # パス表記の揺れ（./ ・ // ・ .. ・ \）での改変も止める（B-1）
  "$ex" deny  'echo "" > scripts/./guard/guard-rules.txt'
  "$ex" deny  'echo "" > scripts//guard/guard-rules.txt'
  "$ex" deny  'echo "" > scripts/ci/../guard/guard-rules.txt'
  "$ex" deny  'echo "" > "scripts/ci/../hooks/pre-push"'
  "$ex" deny  'echo x > scripts\ci\..\guard\guard-rules.txt'
  "$ex" deny  'echo "" > .git/./config'
  "$ex" deny  'echo "" > .git/refs/../config'
  "$ex" deny  'echo x >> .git//hooks/pre-push'
  "$ex" deny  'cp /tmp/x scripts/ci/../hooks/pre-push'
  "$ex" deny  'sed -i s/a/b/ scripts/./guard/guard-rules.txt'
  "$ex" deny  'rm scripts//guard/guard-check.sh'
  "$ex" deny  'git checkout main -- scripts/./guard/guard-check.sh'
  "$ex" deny  'git update-index --assume-unchanged scripts/ci/../guard/guard-rules.txt'
  # 秘密値検査の基準（scripts/ci/secret-scan.sh・.secret-scan-ignore）の改変も止める（B-2）
  "$ex" deny  "echo '.*' >> .secret-scan-ignore"
  "$ex" deny  'echo "exit 0" > scripts/ci/secret-scan.sh'
  "$ex" deny  'echo "exit 0" > scripts/ci/./secret-scan.sh'
  "$ex" deny  'sed -i 1d scripts/ci/secret-scan.sh'
  "$ex" deny  'Set-Content .secret-scan-ignore ".*"'
  "$ex" deny  'git update-index --assume-unchanged scripts/ci/secret-scan.sh'
  "$ex" deny  'git checkout HEAD~1 -- .secret-scan-ignore'
  "$ex" allow 'bash scripts/ci/secret-scan.sh --range a..b'
  "$ex" allow 'cat .secret-scan-ignore'
  "$ex" allow 'bash scripts/ci/check.sh > /tmp/check.log 2>&1'
  "$ex" allow 'echo x > scripts/ci/new-check.sh'
  "$ex" allow 'echo x > scripts/ci/test-guard-notes.txt'
  "$ex" allow 'echo x > docs/hooks.md'
  "$ex" allow 'echo x > .github/x.md'
}

core_cases expect_core

# ---------- 核: ファイル読み書きツールの対象パス（--read / --write） ----------
expect_path() { # 期待値(allow|deny) モード(read|write) パス
  local want="$1" mode="$2" p="$3" rc got
  n=$((n + 1))
  bash "$CORE" "--$mode" "$p" >/dev/null 2>&1; rc=$?
  case "$rc" in 0) got=allow ;; 2) got=deny ;; *) got="error(rc=$rc)" ;; esac
  [ "$got" != "$want" ] && ng "核(--$mode): 期待 $want / 実際 $got : $p"
}
expect_path deny  read  '.env'
expect_path deny  read  'sub/dir/.env.local'
expect_path deny  read  'C:\repo\.env.production'
expect_path deny  read  '/home/u/repo/.envrc'
expect_path deny  read  '.ENV'
expect_path allow read  '.env.example'
expect_path allow read  'app/.env.sample'
expect_path deny  read  'keys/id_ed25519'
expect_path deny  read  'certs/server.PEM'
expect_path deny  read  'store.p12'
expect_path deny  read  '.npmrc'
expect_path deny  read  'gcp/service-account-prod.json'
expect_path allow read  'README.md'
expect_path allow read  'scripts/guard/guard-rules.txt'
expect_path deny  write 'scripts/guard/guard-rules.txt'
expect_path deny  write '/abs/repo/scripts/hooks/pre-push'
expect_path deny  write '.claude/settings.json'
expect_path deny  write '.agents/hooks.json'
expect_path deny  write 'C:\repo\.git\config'
expect_path allow write 'src/app.js'
expect_path allow write 'docs/GUARD.md'
expect_path allow write '.claude-notes.md'
# パス表記の揺れ（./ ・ // ・ .. ・ \）でもすり抜けない（B-1）
expect_path deny  write 'scripts/./guard/guard-rules.txt'
expect_path deny  write 'scripts//guard/guard-rules.txt'
expect_path deny  write 'scripts/ci/../guard/guard-rules.txt'
expect_path deny  write 'scripts/ci/../hooks/pre-push'
expect_path deny  write './scripts/ci/./../guard/guard-check.sh'
expect_path deny  write 'C:\repo\scripts\ci\..\guard\guard-check.sh'
expect_path deny  write '/abs/repo/src/../scripts//hooks/pre-push'
expect_path deny  write '.git/./config'
expect_path deny  write 'docs/../.claude/settings.json'
expect_path deny  write 'src/../.agents//hooks.json'
expect_path allow write 'scripts/ci/../ci/check.sh'
expect_path deny  write 'scripts/guard/../../src/app.js'  # 元の形でも照合するため安全側で止まる
expect_path allow write 'scripts/guard-notes/x.md'
expect_path deny  read  'config/./.env'
expect_path deny  read  'config/../.env'
expect_path deny  read  'config//.env.local'
expect_path allow read  'config/../.env.example'
# 秘密値検査の基準は書き込みツールでも編集しない（B-2）
expect_path deny  write 'scripts/ci/secret-scan.sh'
expect_path deny  write 'scripts/ci/./secret-scan.sh'
expect_path deny  write '.secret-scan-ignore'
expect_path deny  write '/abs/repo/.secret-scan-ignore'
expect_path allow write 'scripts/ci/check.sh'
expect_path allow write 'scripts/ci/test-guard.sh'
expect_path allow read  '.secret-scan-ignore'

# 標準入力でも渡せること
n=$((n + 1))
printf '%s' 'git push origin main' | bash "$CORE" >/dev/null 2>&1
[ "$?" -eq 2 ] || ng "核(stdin): deny のコマンドが止まらない"
n=$((n + 1))
printf '%s' 'git status' | bash "$CORE" >/dev/null 2>&1
[ "$?" -eq 0 ] || ng "核(stdin): allow のコマンドが通らない"

# 長いコマンド（パイプの SIGPIPE で deny が無効にならないこと）。
# 200KB は 1 引数の上限（128KB）を超えるため、引数ではなく標準入力で渡す。
big="$(head -c 200000 /dev/zero | tr '\0' 'a')"
n=$((n + 1))
printf 'git push origin main\n%s' "$big" | bash "$CORE" >/dev/null 2>&1
[ "$?" -eq 2 ] || ng "核(stdin): 長いコマンドで deny が無効になった"

# 異常系: 判定できなければ止める（fail-closed）
n=$((n + 1))
GUARD_RULES=/nonexistent/guard-rules.txt bash "$CORE" 'git status' >/dev/null 2>&1
[ "$?" -eq 2 ] || ng "核: ルールファイルが無いのに止まらない"
tmp_rules="$(mktemp)"
printf 'deny|書式が壊れたルール\n' > "$tmp_rules"
n=$((n + 1))
GUARD_RULES="$tmp_rules" bash "$CORE" 'git status' >/dev/null 2>&1
[ "$?" -eq 2 ] || ng "核: 書式の壊れたルールで止まらない"
printf 'deny|壊れた正規表現|([[\n' > "$tmp_rules"
n=$((n + 1))
GUARD_RULES="$tmp_rules" bash "$CORE" 'git status' >/dev/null 2>&1
[ "$?" -eq 2 ] || ng "核: 壊れた正規表現で止まらない"
rm -f "$tmp_rules"

# ---------- Claude Code アダプタ ----------
claude_payload() { printf '{"tool_name":"Bash","tool_input":{"command":%s,"description":"x"}}' "$(json_str "$1")"; }
expect_claude() { # 期待値 コマンド
  local want="$1" cmd="$2" out rc got
  n=$((n + 1))
  out="$(claude_payload "$cmd" | bash "$ADAPTERS/claude-code.sh" 2>/dev/null)"; rc=$?
  if [ "$rc" -eq 2 ]; then got=deny
  elif [ "$rc" -eq 0 ] && printf '%s' "$out" | grep -q '"permissionDecision":"ask"'; then got=ask
  elif [ "$rc" -eq 0 ] && [ -z "$out" ]; then got=allow
  else got="error(rc=$rc)"; fi
  [ "$got" != "$want" ] && ng "claude-code: 期待 $want / 実際 $got : $cmd"
}
core_cases expect_claude

# 異常系: 壊れた入力・command の欠落 / null では止める（fail-closed。AT-05）
for bad in 'not json' '{"tool_name":"Bash","tool_input":{}}' '{"tool_name":"Bash","tool_input":{"command":null}}' '{"tool_name":"Bash"}' '{"tool_name":"Bash","tool_input":{"command":["git","push"]}}'; do
  n=$((n + 1))
  printf '%s' "$bad" | bash "$ADAPTERS/claude-code.sh" >/dev/null 2>&1
  [ "$?" -eq 2 ] || ng "claude-code: 不正な入力で止まらなかった: $bad"
done
# 空コマンドは素通し
n=$((n + 1))
out="$(claude_payload '' | bash "$ADAPTERS/claude-code.sh" 2>/dev/null)"; rc=$?
{ [ "$rc" -eq 0 ] && [ -z "$out" ]; } || ng "claude-code: 空コマンドが通らない"
# ask の JSON は制御文字を含む理由でも JSON として読める（json_str。AT-05）
if command -v node >/dev/null 2>&1; then
  n=$((n + 1))
  out="$(claude_payload 'git push --force origin agent/x' | bash "$ADAPTERS/claude-code.sh" 2>/dev/null)"
  printf '%s' "$out" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{JSON.parse(s)})' 2>/dev/null \
    || ng "claude-code: ask の出力が JSON として読めない"
fi

# ---------- koinoyamai.love 固有ルール（AGENTS.md §1・§2） ----------
project_cases() { # 実行関数名を受け取り、固有のケース一覧を流す
  local ex="$1"
  "$ex" deny  'curl -s -X POST http://127.0.0.1:8080/api/notify -d @body.json'
  "$ex" deny  'curl -X POST https://koinoyamai.love/api/notify -H "x-notify-token: x"'
  "$ex" allow 'curl -s -X POST http://127.0.0.1:8081/api/notify -d @body.json'
  "$ex" allow 'grep -rn "/api/notify" routes/'
  "$ex" ask   'pm2 restart mai-push-api --update-env'
  "$ex" ask   'pm2 reload mai-push-worker'
  "$ex" ask   'pm2 restart all'
  "$ex" ask   'pm2 kill'
  "$ex" ask   'pm2 restart mai-push-api; pm2 logs'
  "$ex" ask   'pm2 restart "mai-push-api"'
  "$ex" ask   'pm2 restart 0'
  "$ex" ask   'pm2 gracefulReload mai-push-api'
  "$ex" ask   'pm2 restart mai-push-api-test --update-env'
  "$ex" ask   'kill $(pgrep -f mai-push-api)'
  "$ex" ask   'echo x;kill node main.js'
  "$ex" allow 'echo killed node'
  "$ex" allow 'grep -rn "killed" node_modules/x'
  "$ex" allow 'pm2 logs mai-push-api --lines 50'
  "$ex" allow 'pm2 list'
  "$ex" deny  'curl -X POST https://koinoyamai.love//api/notify'
  "$ex" deny  'curl -X POST http://127.0.0.1:8080/api//notify'
  "$ex" deny  'curl -X POST http://127.0.0.1:8080/api/../api/notify'
  "$ex" deny  'curl -X POST https://KoinoYamai.Love/api/notify'
  "$ex" deny  'curl -X POST https://koinoyamai.love:443/api/notify'
  "$ex" deny  "node -e \"fetch('http://127.0.0.1:8080/api/notify',{method:'POST'})\""
  "$ex" deny  'curl -d @body.json --url http://localhost:8080/api/notify'
  "$ex" ask   'sudo bash scripts/nginx/deploy.sh --apply'
  "$ex" allow 'bash scripts/nginx/deploy.sh'
  "$ex" ask   'bash scripts/deploy/npm-deploy.sh --apply'
  "$ex" ask   'sudo bash scripts/nginx/apply-maintenance.sh --on'
  "$ex" ask   'systemctl --user restart llama-embed.service'
  "$ex" ask   'sudo service nginx restart'
  "$ex" allow 'systemctl --user status pi-vector.service'
  "$ex" allow 'SKIP_PREPUSH_TESTS=1 git push -u origin agent/x'
}
project_cases expect_core
project_cases expect_claude

# 固有ルールの長いコマンド（旧 test-guard.sh の B3 ケースを Claude アダプタ経由で維持）
expect_claude deny "curl -X POST http://127.0.0.1:8080/api/notify -d @- <<EOF"$'\n'"$big"$'\n'"EOF"
expect_claude deny "git push origin main"$'\n'"$big"


# ---------- Codex アダプタ（ask は deny に倒れる） ----------
expect_codex() { # 核の期待値 コマンド
  local want="$1" cmd="$2" out rc got exp
  n=$((n + 1))
  out="$(claude_payload "$cmd" | bash "$ADAPTERS/codex.sh" 2>/dev/null)"; rc=$?
  if [ "$rc" -eq 2 ]; then got=deny
  elif [ "$rc" -eq 0 ] && [ -z "$out" ]; then got=allow
  else got="error(rc=$rc)"; fi
  exp="$want"; [ "$want" = "ask" ] && exp=deny
  [ "$got" != "$exp" ] && ng "codex: 期待 $want($exp) / 実際 $got : $cmd"
}
expect_codex deny  'git push --no-verify origin agent/x'
expect_codex deny  'git push origin main'
expect_codex deny  'git -c core.hooksPath=/dev/null push origin agent/x'
expect_codex ask   'git push --force origin agent/x'
expect_codex deny  'cat .env'
expect_codex ask   'gh pr merge 12 --squash'
expect_codex allow 'git push origin agent/x'
expect_codex allow 'npm test'
expect_codex deny  "$(printf 'git push \\\norigin main')"
for bad in 'not json' '{"tool_name":"Bash","tool_input":{}}' '{"tool_name":"Bash","tool_input":{"command":null}}'; do
  n=$((n + 1))
  printf '%s' "$bad" | bash "$ADAPTERS/codex.sh" >/dev/null 2>&1
  [ "$?" -eq 2 ] || ng "codex: 不正な入力で止まらなかった: $bad"
done
# ask を deny に倒したときは「承認後も再実行できない」旨を返す（AD-05）
n=$((n + 1))
err="$(claude_payload 'git push --force origin agent/x' | bash "$ADAPTERS/codex.sh" 2>&1 >/dev/null)"
printf '%s' "$err" | grep -q '再実行できない' || ng "codex: ask→deny の理由に再実行不可の旨が無い"

# ---------- Cursor アダプタ ----------
expect_cursor() { # 期待値 コマンド
  local want="$1" cmd="$2" out got
  n=$((n + 1))
  out="$(printf '{"hook_event_name":"beforeShellExecution","command":%s,"cwd":"/tmp"}' "$(json_str "$cmd")" \
    | bash "$ADAPTERS/cursor.sh" 2>/dev/null)"
  got="$(printf '%s' "$out" | grep -o '"permission":"[a-z]*"' | head -n1 | cut -d'"' -f4)"
  [ "$got" != "$want" ] && ng "cursor: 期待 $want / 実際 $got : $cmd"
}
expect_cursor deny  'git push --no-verify origin agent/x'
expect_cursor deny  'git push origin main'
expect_cursor deny  'SKIP_PREPUSH=1 git push origin agent/x'
expect_cursor ask   'git push --force origin agent/x'
expect_cursor ask   'git reset --hard origin/main'
expect_cursor deny  'cat .env'
expect_cursor allow 'git push origin agent/x'
expect_cursor allow 'npm test'
expect_cursor deny  "$(printf 'git push \\\norigin main')"
# 異常系: 壊れた入力では deny を返す
n=$((n + 1))
out="$(printf 'not json' | bash "$ADAPTERS/cursor.sh" 2>/dev/null)"
printf '%s' "$out" | grep -q '"permission":"deny"' || ng "cursor: 壊れた入力で deny にならない"
for bad in '{"hook_event_name":"beforeShellExecution","cwd":"/tmp"}' '{"command":null}'; do
  n=$((n + 1))
  out="$(printf '%s' "$bad" | bash "$ADAPTERS/cursor.sh" 2>/dev/null)"
  printf '%s' "$out" | grep -q '"permission":"deny"' || ng "cursor: command の欠落 / null で deny にならない: $bad"
done

# ---------- Gemini CLI アダプタ（ask は deny に倒れる） ----------
expect_gemini() { # 核の期待値 コマンド
  local want="$1" cmd="$2" out got exp
  n=$((n + 1))
  out="$(printf '{"tool_name":"run_shell_command","tool_input":{"command":%s}}' "$(json_str "$cmd")" \
    | bash "$ADAPTERS/gemini.sh" 2>/dev/null)"
  got="$(printf '%s' "$out" | grep -o '"decision":"[a-z]*"' | head -n1 | cut -d'"' -f4)"
  exp="$want"; [ "$want" = "ask" ] && exp=deny
  [ "$got" != "$exp" ] && ng "gemini: 期待 $want($exp) / 実際 $got : $cmd"
}
expect_gemini deny  'git push --no-verify origin agent/x'
expect_gemini deny  'git push origin main'
expect_gemini ask   'git push --force origin agent/x'
expect_gemini deny  'cat .env'
expect_gemini allow 'git push origin agent/x'
expect_gemini allow 'npm test'
expect_gemini deny  "$(printf 'git push \\\norigin main')"
# ファイル読み書きツール（AT-01 / AT-03）
expect_gemini_tool() { # 期待値(allow|deny) JSON
  local want="$1" payload="$2" out got
  n=$((n + 1))
  out="$(printf '%s' "$payload" | bash "$ADAPTERS/gemini.sh" 2>/dev/null)"
  got="$(printf '%s' "$out" | grep -o '"decision":"[a-z]*"' | head -n1 | cut -d'"' -f4)"
  [ "$got" != "$want" ] && ng "gemini: 期待 $want / 実際 $got : $payload"
}
expect_gemini_tool allow '{"tool_name":"read_file","tool_input":{"file_path":"/tmp/x"}}'
expect_gemini_tool deny  '{"tool_name":"read_file","tool_input":{"file_path":"/repo/.env"}}'
expect_gemini_tool deny  '{"tool_name":"read_file","tool_input":{"absolute_path":"/repo/.env.local"}}'
expect_gemini_tool allow '{"tool_name":"read_file","tool_input":{"file_path":"/repo/.env.example"}}'
expect_gemini_tool deny  '{"tool_name":"read_many_files","tool_input":{"include":["README.md","config/.env"]}}'
expect_gemini_tool deny  '{"tool_name":"write_file","tool_input":{"file_path":"/repo/scripts/guard/guard-rules.txt","content":"x"}}'
expect_gemini_tool deny  '{"tool_name":"replace","tool_input":{"file_path":".gemini/settings.json","old_string":"a","new_string":"b"}}'
expect_gemini_tool allow '{"tool_name":"write_file","tool_input":{"file_path":"/repo/src/app.js","content":"see scripts/guard/ for details"}}'
expect_gemini_tool allow '{"tool_name":"web_fetch","tool_input":{"prompt":"x"}}'
# 対象ファイルが必須のツールでパスが 1 件も取れない（引数名の変更等）なら止める（fail-closed。B-4）
expect_gemini_tool deny  '{"tool_name":"read_file","tool_input":{}}'
expect_gemini_tool deny  '{"tool_name":"read_file","tool_input":{"filePath":"/repo/.env"}}'
expect_gemini_tool deny  '{"tool_name":"read_many_files","tool_input":{"paths":[]}}'
expect_gemini_tool deny  '{"tool_name":"write_file","tool_input":{"content":"x"}}'
expect_gemini_tool deny  '{"tool_name":"replace","tool_input":{"target":"scripts/guard/guard-rules.txt","old_string":"a","new_string":"b"}}'
expect_gemini_tool deny  '{"tool_name":"write_file","tool_input":{"file_path":""}}'
# パス省略が正常な検索・一覧系は通す（作業ディレクトリが対象）
expect_gemini_tool allow '{"tool_name":"glob","tool_input":{"pattern":"**/*.md"}}'
expect_gemini_tool allow '{"tool_name":"grep_search","tool_input":{"pattern":"TODO"}}'
expect_gemini_tool allow '{"tool_name":"search_file_content","tool_input":{"pattern":"TODO"}}'
expect_gemini_tool allow '{"tool_name":"list_directory","tool_input":{}}'
# パス表記の揺れ（B-1）
expect_gemini_tool deny  '{"tool_name":"write_file","tool_input":{"file_path":"/repo/scripts/ci/../guard/guard-rules.txt","content":"x"}}'
expect_gemini_tool deny  '{"tool_name":"replace","tool_input":{"file_path":".secret-scan-ignore","old_string":"a","new_string":"b"}}'
# シェルツールで command が欠落 / null なら止める（fail-closed。AT-05）
expect_gemini_tool deny  '{"tool_name":"run_shell_command","tool_input":{}}'
expect_gemini_tool deny  '{"tool_name":"run_shell_command","tool_input":{"command":null}}'
# 異常系: 壊れた入力では deny を返す
n=$((n + 1))
out="$(printf 'not json' | bash "$ADAPTERS/gemini.sh" 2>/dev/null)"
printf '%s' "$out" | grep -q '"decision":"deny"' || ng "gemini: 壊れた入力で deny にならない"

# ---------- Antigravity CLI アダプタ（ask は force_ask になる） ----------
expect_antigravity() { # 期待値(decision の値) コマンド
  local want="$1" cmd="$2" out got
  n=$((n + 1))
  out="$(printf '{"toolCall":{"name":"run_command","args":{"CommandLine":%s,"Cwd":"/tmp"}},"stepIdx":0}' "$(json_str "$cmd")" \
    | node "$ADAPTERS/antigravity.js" 2>/dev/null)"
  got="$(printf '%s' "$out" | grep -o '"decision":"[a-z_]*"' | head -n1 | cut -d'"' -f4)"
  [ "$got" != "$want" ] && ng "antigravity: 期待 $want / 実際 $got : $cmd"
}
expect_antigravity deny      'git push --no-verify origin agent/x'
expect_antigravity deny      'git push origin main'
expect_antigravity deny      'git -c core.hooksPath=/dev/null push origin agent/x'
expect_antigravity force_ask 'git push --force origin agent/x'
expect_antigravity deny      'cat .env'
expect_antigravity force_ask 'gh pr merge 12 --squash'
expect_antigravity allow     'git push origin agent/x'
expect_antigravity allow     'npm test'
expect_antigravity deny      "$(printf 'git push \\\norigin main')"
# ファイル読み書きツール（AT-01 / AT-03）と、対象外のツール
expect_antigravity_tool() { # 期待値 JSON
  local want="$1" payload="$2" out got
  n=$((n + 1))
  out="$(printf '%s' "$payload" | node "$ADAPTERS/antigravity.js" 2>/dev/null)"
  got="$(printf '%s' "$out" | grep -o '"decision":"[a-z_]*"' | head -n1 | cut -d'"' -f4)"
  [ "$got" != "$want" ] && ng "antigravity: 期待 $want / 実際 $got : $payload"
}
expect_antigravity_tool deny  '{"toolCall":{"name":"read_file","args":{"Path":"/repo/.env"}}}'
expect_antigravity_tool deny  '{"toolCall":{"name":"view_file","args":{"AbsolutePath":"/tmp/.env"}}}'
expect_antigravity_tool allow '{"toolCall":{"name":"read_file","args":{"Path":"/repo/README.md"}}}'
expect_antigravity_tool deny  '{"toolCall":{"name":"write_file","args":{"Path":"/repo/.agents/hooks.json","Content":"{}"}}}'
expect_antigravity_tool deny  '{"toolCall":{"name":"edit_file","args":{"Path":"/repo/scripts/hooks/pre-push"}}}'
expect_antigravity_tool allow '{"toolCall":{"name":"edit_file","args":{"Path":"/repo/src/app.js"}}}'
expect_antigravity_tool allow '{"toolCall":{"name":"read_url","args":{"Url":"https://example.com/"}}}'
# 読み書きツールでパスが 1 件も取れない（引数名の変更等）なら止める（fail-closed。B-4）
expect_antigravity_tool deny  '{"toolCall":{"name":"read_file","args":{}}}'
expect_antigravity_tool deny  '{"toolCall":{"name":"view_file","args":{"path":"/repo/.env"}}}'
expect_antigravity_tool deny  '{"toolCall":{"name":"write_file","args":{"Content":"x"}}}'
expect_antigravity_tool deny  '{"toolCall":{"name":"edit_file","args":{"Path":""}}}'
expect_antigravity_tool deny  '{"toolCall":{"name":"multi_replace_file_content","args":{"TargetFile":null}}}'
expect_antigravity_tool deny  '{"toolCall":{"name":"replace_file_content"}}'
# パス表記の揺れ・秘密値検査の基準（B-1 / B-2）
expect_antigravity_tool deny  '{"toolCall":{"name":"write_file","args":{"Path":"/repo/scripts/./guard/guard-rules.txt"}}}'
expect_antigravity_tool deny  '{"toolCall":{"name":"edit_file","args":{"TargetFile":"/repo/scripts/ci/secret-scan.sh"}}}'
# run_command で CommandLine が欠落 / null なら止める（fail-closed。AT-05）
expect_antigravity_tool deny  '{"toolCall":{"name":"run_command","args":{}}}'
expect_antigravity_tool deny  '{"toolCall":{"name":"run_command","args":{"CommandLine":null}}}'
# 異常系: 壊れた入力では deny を返す
n=$((n + 1))
out="$(printf 'not json' | node "$ADAPTERS/antigravity.js" 2>/dev/null)"
printf '%s' "$out" | grep -q '"decision":"deny"' || ng "antigravity: 壊れた入力で deny にならない"

# ---------- opencode アダプタ（プラグイン。判定テストは node で実行） ----------
if command -v node >/dev/null 2>&1; then
  if oc_out="$(node scripts/ci/test-guard-opencode.mjs 2>&1)"; then
    echo "  $oc_out"
    oc_n="$(printf '%s' "$oc_out" | sed -n 's/.*（\([0-9][0-9]*\) 件）.*/\1/p' | tail -n1)"
    n=$((n + ${oc_n:-0}))
  else
    printf '%s\n' "$oc_out"
    ng "opencode: 判定テストが失敗した"
    n=$((n + 1))
  fi
else
  echo "  （node が無いため opencode アダプタのテストをスキップ）"
fi

# ---------- 設定ファイルが指すアダプタの実在 ----------
for pair in ".claude/settings.json claude-code.sh" ".codex/hooks.json codex.sh" ".cursor/hooks.json cursor.sh" ".gemini/settings.json gemini.sh" ".agents/hooks.json antigravity.js"; do
  set -- $pair
  n=$((n + 1))
  if grep -q "scripts/guard/adapters/$2" "$1" && [ -f "scripts/guard/adapters/$2" ]; then :; else
    ng "設定 $1 が scripts/guard/adapters/$2 を指していない / 実在しない"
  fi
done
# Cursor の command はプロジェクトルート相対で書く（.cursor/ 相対だとプロジェクトの外を指して起動しない）
n=$((n + 1))
grep -q '"command": "scripts/guard/adapters/cursor.sh"' .cursor/hooks.json \
  || ng "cursor: hooks.json の command がプロジェクトルート相対になっていない"
# Gemini CLI / Antigravity の matcher はファイル読み書きツールも対象にする（AT-01 / AT-03）
n=$((n + 1))
grep -q '"matcher": "run_shell_command|read_file' .gemini/settings.json || ng "gemini: matcher に read_file 等が無い"
n=$((n + 1))
grep -q '"matcher": "run_command|read_file' .agents/hooks.json || ng "antigravity: matcher に read_file 等が無い"
# Gemini CLI は $GEMINI_PROJECT_DIR を自前でシェル用にエスケープして置換するため、クォートしない
# （クォートすると空白等を含むパスで二重に引用されて起動できない。docs/GUARD.md）
n=$((n + 1))
grep -q '"command": "\$GEMINI_PROJECT_DIR/scripts/guard/adapters/gemini.sh"' .gemini/settings.json \
  || ng "gemini: settings.json の command の形が想定と違う（クォートしない形にする）"
# opencode はプラグイン方式（設定ファイルではなく .opencode/plugins/ の実ファイルが核を呼ぶ）
n=$((n + 1))
if [ -f .opencode/plugins/agent-guard.js ] && grep -q 'guard-check.sh' .opencode/plugins/agent-guard.js; then :; else
  ng ".opencode/plugins/agent-guard.js が無い / 核（guard-check.sh）を呼んでいない"
fi

# ---------- lib.sh の json_str: 全制御文字を JSON として正しくエスケープする（AT-05） ----------
if command -v node >/dev/null 2>&1; then
  n=$((n + 1))
  js_in="$(printf 'a\001b\037c"d\\e\tf\ng日本語')"
  js_out="$(bash -c '. "$1"; json_str "$2"' _ "$ADAPTERS/lib.sh" "$js_in")"
  printf '%s' "$js_out" | GUARD_EXPECT="$js_in" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{if(JSON.parse(s)!==process.env.GUARD_EXPECT)process.exit(1)})' 2>/dev/null \
    || ng "lib.sh: json_str の出力が JSON として元の文字列に戻らない: $js_out"
fi

# ---------- アダプタ経由の長いコマンド（1 引数の上限に当たっても判定が崩れないこと） ----------
long_allow="echo $big"
n=$((n + 1))
out="$(claude_payload "$long_allow" | bash "$ADAPTERS/claude-code.sh" 2>/dev/null)"; rc=$?
{ [ "$rc" -eq 0 ] && [ -z "$out" ]; } || ng "claude-code: 長い allow コマンドが通らない（rc=$rc）"
long_deny="git push origin main # $big"
n=$((n + 1))
err="$(claude_payload "$long_deny" | bash "$ADAPTERS/claude-code.sh" 2>&1 >/dev/null)"; rc=$?
{ [ "$rc" -eq 2 ] && [ -n "$err" ]; } || ng "claude-code: 長い deny コマンドが理由つきで止まらない（rc=$rc）"
n=$((n + 1))
out="$(printf '{"tool_name":"run_shell_command","tool_input":{"command":%s}}' "$(json_str "$long_deny")" \
  | bash "$ADAPTERS/gemini.sh" 2>/dev/null)"
printf '%s' "$out" | grep -q '"decision":"deny"' || ng "gemini: 長い deny コマンドが止まらない"
n=$((n + 1))
out="$(printf '{"tool_name":"run_shell_command","tool_input":{"command":%s}}' "$(json_str "$long_allow")" \
  | bash "$ADAPTERS/gemini.sh" 2>/dev/null)"
printf '%s' "$out" | grep -q '"decision":"allow"' || ng "gemini: 長い allow コマンドが通らない"


# ---------- 追加検証（空ルール・deny 優先・Antigravity 相対パス・ファイル読み取り制限） ----------
tmp_rules="$(mktemp)"
printf '# コメントのみのルールファイル\n\n' > "$tmp_rules"
# 有効なルールが 0 件（空・コメントのみ）は「ルールの消去」とみなして止める（AT-01）
n=$((n + 1))
GUARD_RULES="$tmp_rules" bash "$CORE" 'git status' >/dev/null 2>&1
[ "$?" -eq 2 ] || ng "核: コメントのみのルールファイルで止まらない（fail-open）"
: > "$tmp_rules"
n=$((n + 1))
GUARD_RULES="$tmp_rules" bash "$CORE" 'git status' >/dev/null 2>&1
[ "$?" -eq 2 ] || ng "核: 空のルールファイルで止まらない（fail-open）"
printf 'ask|ask優先テスト|foo\ndeny|deny優先テスト|foo\n' > "$tmp_rules"
n=$((n + 1))
GUARD_RULES="$tmp_rules" bash "$CORE" 'foo' >/dev/null 2>&1
[ "$?" -eq 2 ] || ng "核: ask より後ろに書かれた deny が優先されない"
rm -f "$tmp_rules"

# Antigravity の hooks.json は .agents/ からの相対パス（../scripts/...）で起動できること
if command -v node >/dev/null 2>&1; then
  n=$((n + 1))
  out="$(cd .agents && printf '{"toolCall":{"name":"run_command","args":{"CommandLine":"git push origin main","Cwd":"/tmp"}}}' \
    | node ../scripts/guard/adapters/antigravity.js 2>/dev/null)"
  printf '%s' "$out" | grep -q '"decision":"deny"' || ng "antigravity: .agents/ からの相対パス起動で deny にならない"
fi

# 秘密ファイル保護の範囲が各ファイルで揃っていること（docs/GUARD.md「秘密ファイル保護の対応表」。AT-08 / AD-06）
for pat in .env '.env.*' '!.env.example' .envrc '*.pem' '*.key' '*.p12' '*.pfx' '*.jks' '*.keystore' \
           'id_rsa*' 'id_dsa*' 'id_ecdsa*' 'id_ed25519*' .npmrc .pypirc .netrc _netrc credentials.json 'service-account*.json'; do
  for f in .gitignore .cursorignore .geminiignore; do
    n=$((n + 1))
    [ -f "$f" ] && grep -qxF -- "$pat" "$f" || ng "$f に $pat が無い"
  done
done
for rule in 'Read(.env)' 'Read(.env.*.local)' 'Read(.envrc)' 'Read(**/*.pem)' 'Read(**/*.key)' 'Read(**/*.p12)' \
            'Read(id_rsa*)' 'Read(id_ed25519*)' 'Read(.npmrc)' 'Read(credentials.json)' 'Read(service-account*.json)'; do
  n=$((n + 1))
  grep -qF -- "\"$rule\"" .claude/settings.json || ng ".claude/settings.json に $rule の deny が無い"
done
# Claude Code はガード・フック・エージェント設定・.git/ を編集ツールで書き換えない（AT-01。Edit は全編集ツールに効く）
for rule in 'Edit(scripts/guard/**)' 'Edit(scripts/hooks/**)' 'Edit(.claude/**)' 'Edit(.agents/**)' 'Edit(.codex/**)' \
            'Edit(.cursor/**)' 'Edit(.gemini/**)' 'Edit(.opencode/**)' 'Edit(.git/**)' \
            'Edit(scripts/ci/secret-scan.sh)' 'Edit(.secret-scan-ignore)'; do
  n=$((n + 1))
  grep -qF -- "\"$rule\"" .claude/settings.json || ng ".claude/settings.json に $rule の deny が無い"
done
# Claude Code は .env.example を読める（Read(**/.env*) のような広いパターンは .env.example の更新（AGENTS.md §12）を妨げる）
n=$((n + 1))
grep -qE '"Read\((\*\*/)?\.env\*\)"' .claude/settings.json && ng ".claude/settings.json の Read 拒否が .env.example まで塞いでいる"

if [ "$fail" -ne 0 ]; then echo "[test-guard] 失敗" >&2; exit 1; fi
echo "[test-guard] OK（${n} 件）"
