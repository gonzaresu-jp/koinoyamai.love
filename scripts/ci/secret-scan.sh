#!/usr/bin/env bash
# 秘密値（トークン・鍵）らしき文字列の検出（AGENTS.md §3）
#   bash scripts/ci/secret-scan.sh              … Git 管理下の全ファイルを検査
#   bash scripts/ci/secret-scan.sh --range A..B … A..B の各コミットで「追加された行」を検査（pre-push 用。
#                                                  途中で追加して後で消したものも見つける）
#   bash scripts/ci/secret-scan.sh --new TIP    … TIP から辿れてリモートに無いコミットをすべて検査
#                                                  （新規ブランチの push 用。ルートコミットも含む）
#   bash scripts/ci/secret-scan.sh --file PATH  … Git 管理外の任意のファイル（PR コメントの下書き等）を検査
#                                                  （docs/REVIEW-GUIDE.md「投稿前のチェック」。除外指定は効かない）
#
# 見つけた値そのものは表示しない（先頭 4 文字だけ）。誤検出は次のどちらかで除外する:
#   - 行に `secret-scan: allow` と書く（ダミー値の行など）
#   - .secret-scan-ignore にパス（grep -E の正規表現・1 行 1 つ）を書く
set -euo pipefail
# --file の相対パスは呼び出し元の作業ディレクトリ基準なので、リポジトリ直下へ移る前に絶対パスにする
if [ "${1:-}" = "--file" ] && [ -n "${2:-}" ]; then
  case "$2" in
    /*|[A-Za-z]:[/\\]*) ;;
    *) set -- "$1" "$PWD/$2" "${@:3}" ;;
  esac
fi
cd "$(dirname "$0")/../.."

# 名前|正規表現（ERE）
PATTERNS=(
  'AWS アクセスキー|AKIA[0-9A-Z]{16}'
  'GitHub トークン|gh[pousr]_[A-Za-z0-9]{36,}'
  'GitHub fine-grained トークン|github_pat_[A-Za-z0-9_]{40,}'
  'OpenAI / Anthropic 等の API キー|(^|[^A-Za-z0-9_-])sk-(ant-|proj-)?[A-Za-z0-9_-]{32,}'
  'Discord Bot トークン|[MNO][A-Za-z0-9_-]{23,27}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,40}'
  'Slack トークン|xox[baprs]-[A-Za-z0-9-]{20,}'
  'Google API キー|AIza[0-9A-Za-z_-]{35}'
  'Stripe 本番キー|[rs]k_live_[0-9A-Za-z]{24,}'
  'Discord Webhook URL|discord(app)?\.com/api/webhooks/[0-9]+/[A-Za-z0-9_-]{30,}'
  '秘密鍵（PEM）|-----BEGIN ([A-Z]+ )*PRIVATE KEY-----'
)

SELF="scripts/ci/secret-scan.sh"
IGNORE_FILE=".secret-scan-ignore"

ignored_path() {
  local p="$1"
  [ "$p" = "$SELF" ] && return 0
  [ -f "$IGNORE_FILE" ] || return 1
  # CRLF で保存された場合の \r を除く。不正な正規表現は grep が rc=2 を返し「除外しない」側に倒れる
  tr -d '\r' < "$IGNORE_FILE" | grep -vE '^\s*(#|$)' | while IFS= read -r re; do
    if printf '%s\n' "$p" | grep -Eq -- "$re"; then echo hit; break; fi
  done | grep -q hit
}

mask() { local s="$1"; printf '%s…(%d文字)' "${s:0:4}" "${#s}"; }

found=0
report() { # path line name match
  echo "  $1:$2 [$3] $(mask "$4")"
  found=1
}

check_line() { # path lineno text
  local path="$1" ln="$2" text="$3" entry name re m
  case "$text" in *"secret-scan: allow"*) return 0 ;; esac
  for entry in "${PATTERNS[@]}"; do
    name="${entry%%|*}"; re="${entry#*|}"
    if m="$(printf '%s\n' "$text" | grep -Eo -- "$re" | head -n1)" && [ -n "$m" ]; then
      report "$path" "$ln" "$name" "$m"
    fi
  done
}

all_re="$(printf '%s\n' "${PATTERNS[@]}" | sed 's/^[^|]*|//' | paste -sd'|' -)"

if [ "${1:-}" = "--file" ]; then
  file="${2:?--file にはファイルを指定してください}"
  if [ ! -f "$file" ] || [ ! -r "$file" ]; then
    echo "[secret-scan] ファイルを読めません（$file）。検査できないため止めます" >&2
    exit 2
  fi
  echo "[secret-scan] ファイルを検査: $file"
  while IFS= read -r hit; do
    ln="${hit%%:*}"; text="${hit#*:}"
    # 投稿前の検査では行内の除外指定（secret-scan: allow）も信用しない
    for entry in "${PATTERNS[@]}"; do
      name="${entry%%|*}"; re="${entry#*|}"
      if m="$(printf '%s\n' "$text" | grep -Eo -- "$re" | head -n1)" && [ -n "$m" ]; then
        report "$file" "$ln" "$name" "$m"
      fi
    done
  done < <(grep -nE -- "$all_re" "$file" || true)
elif [ "${1:-}" = "--range" ] || [ "${1:-}" = "--new" ]; then
  # 範囲が解決できないと git log が何も出さず「OK」になってしまう（fail-open）ので先に確かめる
  verify_rev() {
    if ! git rev-parse --verify --quiet "${1}^{commit}" >/dev/null; then
      echo "[secret-scan] 範囲を解決できません（$1）。検査できないため止めます" >&2
      exit 2
    fi
  }
  if [ "$1" = "--range" ]; then
    range="${2:?--range には A..B を指定してください}"
    case "$range" in
      *..*) from="${range%%..*}"; to="${range#*..}" ;;
      *) echo "[secret-scan] --range は A..B の形で指定してください: $range" >&2; exit 2 ;;
    esac
    verify_rev "$from"; verify_rev "${to:-HEAD}"
    log_revs=("$range")
  else
    tip="${2:?--new にはコミットを指定してください}"
    verify_rev "$tip"
    range="$tip（リモートに無いコミット）"
    log_revs=("$tip" --not --remotes)
  fi
  echo "[secret-scan] 追加行を検査（コミットごと）: $range"
  while IFS=$'\t' read -r path ln text; do
    ignored_path "$path" && continue
    check_line "$path" "$ln" "$text"
  done < <(git -c core.quotePath=false log -p -U0 --no-color --no-ext-diff --diff-merges=first-parent --format= "${log_revs[@]}" -- \
    | awk '
      /^diff --git / { path = ""; rem = 0; next }
      rem > 0 {
        c = substr($0, 1, 1)
        if (c == "+") { if (path != "") print path "\t" ln "\t" substr($0, 2); ln++; rem-- }
        next
      }
      /^\+\+\+ / {
        p = substr($0, 5)
        if (p ~ /^".*"$/) p = substr(p, 2, length(p) - 2)
        path = (p ~ /^b\//) ? substr(p, 3) : ""
        next
      }
      /^@@ / {
        if (match($0, /\+[0-9]+(,[0-9]+)?/)) {
          s = substr($0, RSTART + 1, RLENGTH - 1)
          n = split(s, a, ",")
          ln = a[1] + 0
          rem = (n > 1) ? a[2] + 0 : 1
        }
        next
      }
    ' \
    | grep -E -- "$all_re" || true)
else
  echo "[secret-scan] Git 管理下の全ファイルを検査"
  while IFS= read -r hit; do
    path="${hit%%:*}"; rest="${hit#*:}"; ln="${rest%%:*}"; text="${rest#*:}"
    ignored_path "$path" && continue
    check_line "$path" "$ln" "$text"
  done < <(git grep -nIE -- "$all_re" || true)
fi

if [ "$found" -ne 0 ]; then
  echo "[secret-scan] 秘密値らしき文字列が見つかりました。本物なら直ちに無効化（ローテーション）し、コミットから除いてください。" >&2
  echo "  誤検出なら行に 'secret-scan: allow' を書くか、$IGNORE_FILE にパスを追加してください。" >&2
  exit 1
fi
echo "[secret-scan] OK"
