#!/usr/bin/env bash
# check-app-version.sh - Windows アプリのバージョン2箇所の整合を検査する
#
# なぜ必要か:
#   バージョンは2箇所に分散している。
#     1) Windows/mai-push-winui/MaiPushWinUI.csproj  <Version>（x.y.z）
#     2) Windows/mai-push-winui/Package.appxmanifest  Identity Version（x.y.z.0）
#   1箇所だけ更新すると、Store 提出パッケージの版とビルドの版がずれる。
#   公開リポジトリにビルド成果物は載せないため、CI 検査で守る。
#
#   注: 自己アップデート（UpdateChecker）と EXE 配布（Inno Setup installer.iss /
#   dl/desktop.json feed）は Microsoft Store 一本化に伴い撤去した（2026-12-10 公開）。
#   旧検査対象だった installer.iss の MyAppVersion はもう存在しない。
#
# 使い方:
#   bash scripts/ops/check-app-version.sh          # 検査（不一致なら exit 1）
#   bash scripts/ops/check-app-version.sh --show   # 取得されたバージョンだけ表示
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

CSPROJ="Windows/mai-push-winui/MaiPushWinUI.csproj"
MANIFEST="Windows/mai-push-winui/Package.appxmanifest"

for f in "$CSPROJ" "$MANIFEST"; do
    [ -f "$f" ] || { echo "error: $f が見つかりません" >&2; exit 2; }
done

# 1) csproj: <Version>x.y.z</Version>
V_CSPROJ=$(sed -n 's:.*<Version>\([0-9][0-9.]*\)</Version>.*:\1:p' "$CSPROJ" | head -1)
# 2) Package.appxmanifest: Identity の Version="x.y.z.0"（属性は行頭に単独で現れる）
V_MANIFEST=$(sed -n 's:^[[:space:]]*Version="\([0-9][0-9.]*\)".*:\1:p' "$MANIFEST" | head -1)

if [ "${1:-}" = "--show" ]; then
    echo "csproj=$V_CSPROJ appxmanifest=$V_MANIFEST"
    exit 0
fi

echo "=== アプリバージョン整合チェック ==="
printf '  %-46s %s\n' "$CSPROJ" "${V_CSPROJ:-（取得失敗）}"
printf '  %-46s %s\n' "$MANIFEST" "${V_MANIFEST:-（取得失敗）}"

missing=""
[ -z "$V_CSPROJ" ] && missing="$missing $CSPROJ"
[ -z "$V_MANIFEST" ] && missing="$missing $MANIFEST"
if [ -n "$missing" ]; then
    echo "✗ バージョンを取得できないファイル:$missing" >&2
    exit 1
fi

if [ "$V_MANIFEST" = "${V_CSPROJ}.0" ]; then
    echo "✓ csproj $V_CSPROJ と appxmanifest $V_MANIFEST が一致"
else
    echo "✗ バージョンが不一致です（csproj=$V_CSPROJ / appxmanifest=$V_MANIFEST）" >&2
    echo "  appxmanifest は csproj の版に 4 桁目 .0 を足した値にしてください" >&2
    exit 1
fi
