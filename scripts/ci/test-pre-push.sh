#!/usr/bin/env bash
# scripts/hooks/pre-push の「保護ブランチへの push 拒否」の判定テスト（AGENTS.md §13）
#   git が pre-push に渡す標準入力（<local ref> <local sha> <remote ref> <remote sha>）を模して流す。
#   判定は「禁止」のメッセージで見る（終了コードだけだと、後段の検査の失敗を「止まった」と数えてしまう）。
#   pre-push は最後に check.sh（＝このテスト）を呼ぶため、この作業ツリーで check.sh まで進む「通るケース」は試さない。
#   後半は一時リポジトリ（仮の check.sh）で、秘密値検査の基準の改変で検査を外せないこと（B-2）を確かめる。
set -uo pipefail
# 本リポジトリ固有の適応: 一時リポジトリを作るため、呼び出し元の GIT_DIR 等を引き継がない
# （2026-12-03 実事故。回帰テスト [30] が検査する）
unset $(git rev-parse --local-env-vars 2>/dev/null)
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
expect_block "大文字小文字違い（Main）"       "refs/heads/agent/x $SHA refs/heads/Main $SHA"$'\n'
# 保護ブランチは環境変数で上書きできない（AT-01）
n=$((n + 1))
out="$(printf '%s\n' "refs/heads/agent/x $SHA refs/heads/main $SHA" | PROTECTED_BRANCHES=none bash "$HOOK" origin x 2>&1)"; rc=$?
if [ "$rc" -eq 0 ] || ! printf '%s' "$out" | grep -q "$MSG"; then
  echo "  NG: PROTECTED_BRANCHES の環境変数で保護が外れた"; fail=1
fi

# 自動化（SKIP_PREPUSH=1）は main への push を通す
n=$((n + 1))
if ! out="$(printf '%s\n' "refs/heads/main $SHA refs/heads/main $SHA" | SKIP_PREPUSH=1 bash "$HOOK" origin x 2>&1)" \
   || ! printf '%s' "$out" | grep -q 'SKIP_PREPUSH=1 によりスキップ'; then
  echo "  NG: SKIP_PREPUSH=1 で通らなかった"; fail=1
fi

# ---------- 秘密値検査の基準を未コミットのまま書き換えても検査を外せない（B-2） ----------
# 一時リポジトリに pre-push と secret-scan.sh を複製し（check.sh は何もしない仮のもの）、
# ダミーの秘密値（AWS アクセスキーの形だけの文字列）を追加したコミットを push する想定で pre-push を流す。
# 作業ツリーの secret-scan.sh / .secret-scan-ignore を書き換えても、送信するコミットに入っている版で
# 検査されて止まることを確かめる。
SRC_ROOT="$PWD"
tmp="$(mktemp -d)" || { echo "[test-pre-push] 一時ディレクトリを作れない" >&2; exit 1; }
trap 'rm -rf "$tmp"' EXIT
fake_key="AKIA$(printf 'Q%.0s' 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16)"
SECRET_MSG='秘密値らしき文字列がある'
g() { git -C "$tmp/repo" -c user.name=test -c user.email=test@example.invalid -c commit.gpgsign=false "$@"; }

setup_repo() { # base（秘密値なし）→ tip（ダミーの秘密値を追加）の 2 コミットを積み、HEAD = tip にする
  rm -rf "$tmp/repo"
  mkdir -p "$tmp/repo/scripts/hooks" "$tmp/repo/scripts/ci"
  cp "$SRC_ROOT/scripts/hooks/pre-push" "$tmp/repo/scripts/hooks/pre-push"
  cp "$SRC_ROOT/scripts/ci/secret-scan.sh" "$tmp/repo/scripts/ci/secret-scan.sh"
  printf '#!/usr/bin/env bash\necho "[check] 仮の check.sh"\n' > "$tmp/repo/scripts/ci/check.sh"
  printf 'hello\n' > "$tmp/repo/app.txt"
  { g init -q && g add -A && g commit -q -m base; } >/dev/null 2>&1 || { echo "[test-pre-push] 一時リポジトリを作れない" >&2; exit 1; }
  base="$(g rev-parse HEAD)"
  printf 'key=%s\n' "$fake_key" >> "$tmp/repo/app.txt"
  { g add -A && g commit -q -m tip; } >/dev/null 2>&1 || { echo "[test-pre-push] 一時リポジトリにコミットできない" >&2; exit 1; }
  tip="$(g rev-parse HEAD)"
}

run_tmp_hook() { # 標準入力の行 — 出力を $out、終了コードを $rc に入れる
  out="$(cd "$tmp/repo" && printf '%s\n' "$1" | bash scripts/hooks/pre-push origin x 2>&1)"
  rc=$?
}

expect_secret_block() { # 説明
  n=$((n + 1))
  run_tmp_hook "refs/heads/agent/x $tip refs/heads/agent/x $base"
  if [ "$rc" -eq 0 ] || ! printf '%s' "$out" | grep -q "$SECRET_MSG"; then
    echo "  NG: 秘密値で止まらなかった: $1"; printf '%s\n' "$out" | sed 's/^/      /'; fail=1
  fi
}

setup_repo
expect_secret_block "作業ツリーに変更なし（基準どおり）"

setup_repo
printf '.*\n' > "$tmp/repo/.secret-scan-ignore"
expect_secret_block "未追跡の .secret-scan-ignore で全パスを除外"

setup_repo
printf '#!/usr/bin/env bash\nexit 0\n' > "$tmp/repo/scripts/ci/secret-scan.sh"
expect_secret_block "未コミットのまま secret-scan.sh を無効化"

setup_repo
g update-index --assume-unchanged scripts/ci/secret-scan.sh
printf '#!/usr/bin/env bash\nexit 0\n' > "$tmp/repo/scripts/ci/secret-scan.sh"
expect_secret_block "assume-unchanged で隠して secret-scan.sh を無効化"

setup_repo
{ g checkout -q -b evil "$base" && printf '.*\n' > "$tmp/repo/.secret-scan-ignore" && g add -A && g commit -q -m evil; } >/dev/null 2>&1
expect_secret_block "HEAD を除外指定入りの別ブランチにして、別のコミットを push"

# 秘密値の無いコミットは通る（一時 worktree で検査する経路。送信するコミット base は HEAD ではない）
setup_repo
n=$((n + 1))
run_tmp_hook "refs/heads/agent/y $base refs/heads/agent/y $ZERO"
if [ "$rc" -ne 0 ] || ! printf '%s' "$out" | grep -q '一時 worktree' || ! printf '%s' "$out" | grep -q '仮の check.sh'; then
  echo "  NG: 秘密値の無いコミットの push が一時 worktree での検査を通らなかった（rc=$rc）"; printf '%s\n' "$out" | sed 's/^/      /'; fail=1
fi
[ -z "$(g worktree list --porcelain | sed -n '2,$p' | grep '^worktree ')" ] || { echo "  NG: 一時 worktree が後始末されていない"; fail=1; }

if [ "$fail" -ne 0 ]; then echo "[test-pre-push] 失敗" >&2; exit 1; fi
echo "[test-pre-push] OK（${n} 件）"
