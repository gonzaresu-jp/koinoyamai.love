#!/usr/bin/env bash
# scripts/ci/check.sh 自体の判定テスト（追跡された秘密ファイルの検知と .secret-scan-ignore の除外指定。AT-04 / AT-08）
#   末尾で scripts/ci/secret-scan.sh --file の相対パス解決も確かめる。
#   一時ディレクトリに Git リポジトリを作り、check.sh だけを複製して実行する。
#   一時リポジトリにはガードや他のテストを置かないので、check.sh のうち秘密ファイル検知以外の検査は
#   何もせずに通る（ガードの判定テストは scripts/guard/guard-check.sh が無ければ飛ばされる）。
#   本リポジトリ固有の適応: check.sh の「プロジェクト固有の検査」が呼ぶスクリプト
#   （check-app-version.sh / render-pages.mjs / test-auto-deploy.sh 等）は一時リポジトリに
#   無いため、そのままでは通るはずのケースまで失敗する。setup_repo で成功するスタブを置く
#   （check.sh 側を緩めて fail-open にしないため。プロジェクト固有の検査を増やしたら
#   ここにもスタブを足すこと）。
#   ファイルの中身はダミー（秘密値ではない）。
set -uo pipefail
# 本リポジトリ固有の適応: 一時リポジトリを作るため、呼び出し元の GIT_DIR 等を引き継がない
# （2026-12-03 実事故。回帰テスト [30] が検査する）
unset $(git rev-parse --local-env-vars 2>/dev/null)
cd "$(dirname "$0")/../.."
SRC="$PWD/scripts/ci/check.sh"

fail=0; n=0
ng() { echo "  NG: $1"; fail=1; }

tmp="$(mktemp -d)" || { echo "[test-check] 一時ディレクトリを作れない" >&2; exit 1; }
trap 'rm -rf "$tmp"' EXIT

# 準備: 一時リポジトリ（$1 = .secret-scan-ignore の中身。空文字ならファイルを作らない）
setup_repo() {
  rm -rf "$tmp/repo"
  mkdir -p "$tmp/repo/scripts/ci" "$tmp/repo/config" \
    "$tmp/repo/scripts/ops" "$tmp/repo/scripts/build"
  cp "$SRC" "$tmp/repo/scripts/ci/check.sh"
  # プロジェクト固有の検査のスタブ（上の適応メモ参照）
  printf '#!/usr/bin/env bash\nexit 0\n' > "$tmp/repo/scripts/ops/check-app-version.sh"
  printf '// stub for test-check\n' > "$tmp/repo/scripts/build/render-pages.mjs"
  for s in test-auto-deploy.sh test-npm-deploy.sh test-deploy-trigger.sh test-nginx-auto-apply.sh test-log-anomaly.sh; do
    printf '#!/usr/bin/env bash\nexit 0\n' > "$tmp/repo/scripts/ci/$s"
  done
  (
    cd "$tmp/repo" || exit 1
    git init -q . || exit 1
    printf 'DUMMY=1\n' > .env
    printf 'registry=https://registry.example.invalid/\n' > config/.npmrc
    if [ -n "$1" ]; then printf '%s' "$1" > .secret-scan-ignore; fi
    git add -f -- . >/dev/null 2>&1
  ) || { echo "[test-check] 一時リポジトリを作れない" >&2; exit 1; }
}

run_check() { # 出力を $out、終了コードを $rc に入れる
  out="$(cd "$tmp/repo" && IN_CHECK_TEST=1 IN_PREPUSH_TEST=1 SKIP_FULL_SECRET_SCAN=1 SKIP_PREPUSH_TESTS=1 \
    bash scripts/ci/check.sh 2>&1)"
  rc=$?
}

expect() { # 説明 期待(pass|fail) 出力に含まれるべき文字列（空なら見ない）
  n=$((n + 1))
  run_check
  if [ "$2" = "pass" ] && [ "$rc" -ne 0 ]; then ng "$1: 通るはずが失敗した（rc=$rc）"; printf '%s\n' "$out" | sed 's/^/      /'; return; fi
  if [ "$2" = "fail" ] && [ "$rc" -eq 0 ]; then ng "$1: 止まるはずが通った（fail-open）"; return; fi
  if [ -n "$3" ] && ! printf '%s' "$out" | grep -qF -- "$3"; then ng "$1: 出力に「$3」が無い"; fi
}

# 除外指定なし: .env と config/.npmrc の両方を検知する
setup_repo ""
expect "除外指定なし" fail ".env"

# 正しい除外指定: .npmrc だけ除外され、.env は検知される
setup_repo $'# コメント\n^config/\\.npmrc$\n'
expect ".npmrc だけ除外" fail ".env"

# すべて除外: 通る
setup_repo $'^config/\\.npmrc$\n^\\.env$\n'
expect "すべて除外" pass ""

# CRLF の除外指定でも同じく除外される（\r を除いて照合する）
setup_repo $'^config/\\.npmrc$\r\n^\\.env$\r\n'
expect "CRLF の除外指定" pass ""

# 不正な正規表現（未閉じの [ や (）: 除外を握りつぶして全件見逃すのではなく、失敗にする（fail-closed）
setup_repo $'[\n'
expect "不正な正規表現 [" fail "正規表現を解釈できません"
setup_repo $'^config/\\.npmrc$\n(\n'
expect "不正な正規表現 (" fail "正規表現を解釈できません"

# secret-scan.sh --file は、相対パスを呼び出し元の作業ディレクトリ基準で解決する
# （リポジトリ直下へ移ってから解決すると、別のディレクトリから渡した下書きを見失う）
n=$((n + 1))
mkdir -p "$tmp/draft"
printf 'key=AKIA%s\n' "$(printf 'Q%.0s' 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16)" > "$tmp/draft/comment.md"
out="$(cd "$tmp/draft" && bash "$(dirname "$SRC")/secret-scan.sh" --file comment.md 2>&1)"; rc=$?
if [ "$rc" -ne 1 ] || ! printf '%s' "$out" | grep -q 'AWS'; then
  ng "secret-scan.sh --file: 相対パスの下書きを検査できない（rc=$rc）"; printf '%s\n' "$out" | sed 's/^/      /'
fi

if [ "$fail" -ne 0 ]; then echo "[test-check] 失敗" >&2; exit 1; fi
echo "[test-check] OK（${n} 件）"
