#!/usr/bin/env bash
# scripts/hooks/pre-push の「保護ブランチへの push 拒否」の判定テスト（AGENTS.md §13）
#   git が pre-push に渡す標準入力（<local ref> <local sha> <remote ref> <remote sha>）を模して流す。
#   判定は「禁止」のメッセージで見る（終了コードだけだと、後段の検査の失敗を「止まった」と数えてしまう）。
#   pre-push は最後に check.sh（＝このテスト）を呼ぶため、check.sh まで進む「通るケース」はここでは試さない。
set -uo pipefail
cd "$(dirname "$0")/../.."
HOOK="scripts/hooks/pre-push"
export IN_PREPUSH_TEST=1  # check.sh にこのテストを再帰させない
SHA="$(git rev-parse HEAD)"
ZERO="0000000000000000000000000000000000000000"
MSG='への直接 push は禁止'

fail=0; n=0
expect_block() { # 説明 標準入力（末尾の改行は呼び出し側で付ける）
  n=$((n + 1))
  local out rc
  out="$(printf '%s' "$2" | bash "$HOOK" origin x 2>&1)"; rc=$?
  if [ "$rc" -eq 0 ] || ! printf '%s' "$out" | grep -q "$MSG"; then
    echo "  NG: 止まらなかった: $1"; fail=1
  fi
}

expect_block "main へ"                       "refs/heads/agent/x $SHA refs/heads/main $SHA"$'\n'
expect_block "agent/x:main（別名で main へ）" "refs/heads/agent/x $SHA refs/heads/main $ZERO"$'\n'
expect_block "staging へ"                    "refs/heads/agent/x $SHA refs/heads/staging $SHA"$'\n'
expect_block "main の削除"                   "(delete) $ZERO refs/heads/main $SHA"$'\n'
expect_block "複数 ref のうち 1 つが main"    "refs/heads/agent/x $SHA refs/heads/agent/x $ZERO"$'\n'"refs/heads/agent/x $SHA refs/heads/main $SHA"$'\n'
expect_block "最終行に改行が無い"             "refs/heads/agent/x $SHA refs/heads/main $SHA"

# 自動化（SKIP_PREPUSH=1）は main への push を通す
n=$((n + 1))
if ! out="$(printf '%s\n' "refs/heads/main $SHA refs/heads/main $SHA" | SKIP_PREPUSH=1 bash "$HOOK" origin x 2>&1)" \
   || ! printf '%s' "$out" | grep -q 'SKIP_PREPUSH=1 によりスキップ'; then
  echo "  NG: SKIP_PREPUSH=1 で通らなかった"; fail=1
fi

if [ "$fail" -ne 0 ]; then echo "[test-pre-push] 失敗" >&2; exit 1; fi
echo "[test-pre-push] OK（${n} 件）"
