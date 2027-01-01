#!/usr/bin/env bash
# コード行数集計スクリプト（updateLogs の "lines" 値の公式計測方法）
#
# 集計対象: git 追跡ファイル
# 除外対象: 生成物・ビルド出力・素材・ドキュメント、およびアプリ本体
#   （Web サーバー側のコード量を追うため、デスクトップ/Android アプリは含めない）
#   - webui/dist/ 全体（esbuild による minify 済み出力）
#   - *.min.js / *.min.css（分散している minify 済みファイル）
#   - package-lock.json（npm が自動生成するロックファイル）
#   - *.svg（アイコン素材）
#   - webui/compare.html（比較レポート用の自動生成HTML）
#   - docs/ と *.md（ドキュメント。本文はコードではないため、2027-01-01 から除外）
#   - mai_notification/（Android アプリ）
#   - Windows/（デスクトップアプリ）
#
#   ※ アプリ2種は git 追跡の開始時期が違う（Windows 2026-06-14 /
#      Android 2026-09-27）ため、除外しないとグラフが段差になる。
#
# 使い方:
#   scripts/ops/count-lines.sh                 # 現在の作業ツリーで集計
#   scripts/ops/count-lines.sh <rev>           # 過去のコミット時点の内容を集計（例: a033353）
#
# 過去時点は git archive で当時のファイルを一時展開してから集計する。
# ファイル名だけ過去・中身は作業ツリーから読む方式では、後から増えた行まで
# 過去値に混ざってしまうため（実測で 09-19 と 09-10 が同値になる等）使わない。
#
# 出力: cloc の SUM code 行数（最終行の SUM の code 列）

set -euo pipefail

if [ $# -gt 1 ]; then
    echo "usage: $0 [<git-rev>]" >&2
    exit 2
fi

REV="${1:-}"
# updatelogs.json は更新履歴の本文（コードではない。旧 updatelogs.php は cloc が全行コメント扱いで 0 行だった）
EXCL='(^webui/dist/|\.min\.(js|css)$|package-lock\.json$|\.svg$|^webui/compare\.html$|^webui/updatelogs\.json$|^docs/|\.md$|^mai_notification/|^Windows/)'

# 静的ページの生成物（webui/pages/<name>.html から作る webui/<name>.html）を除く。
# 元ファイル（pages/）は数え、生成物の二重計上を避ける。ページを増やしても自動で追従する。
drop_generated() { # 標準入力: パス一覧 → 標準出力: 生成物を除いた一覧
    awk '{ lines[NR] = $0; if ($0 ~ /^webui\/pages\/[^\/]+\.html$/) { n = $0; sub(/^webui\/pages\//, "webui/", n); gen[n] = 1 } }
         END { for (i = 1; i <= NR; i++) if (!(lines[i] in gen)) print lines[i] }'
}

# cloc は「現在の作業ディレクトリ」基準でファイルを開くため、展開先で実行すること。
# パイプで渡すとスクリプト起動時の CWD（作業ツリー）を読んでしまう。
count_tree() {
    local root="$1" list
    list="$(mktemp)"
    find "$root" -type f | sed "s|^$root/||" | grep -vE "$EXCL" | drop_generated > "$list" || true
    (
        cd "$root"
        cloc --list-file="$list" --quiet 2>/dev/null
    ) | awk -F' ' '/^SUM:/ {print $NF}'
    rm -f "$list"
}

if [ -z "$REV" ]; then
    git ls-files | grep -vE "$EXCL" | drop_generated | cloc --list-file=/dev/stdin --quiet 2>/dev/null \
        | awk -F' ' '/^SUM:/ {print $NF}'
    exit 0
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
git archive --format=tar "$REV" | tar -x -C "$TMP"
count_tree "$TMP"
