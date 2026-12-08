#!/usr/bin/env bash
# check-app-version.sh - Windows アプリのバージョン2箇所の整合を検査する
#
# なぜ必要か（AGENTS.md §10.1）:
#   バージョンは2箇所に分散している。
#     1) Windows/mai-push-winui/MaiPushWinUI.csproj  <Version>
#     2) Windows/mai-push-winui/installer.iss       #define MyAppVersion
#   1箇所だけ更新すると、配布物（Inno Setup EXE）の版とビルドの版がずれる。
#   公開リポジトリにビルド成果物は載せないため、CI 検査で守る。
#
#   注: 自己アップデート（UpdateChecker）は Store 一本化に伴い撤去した（2026-12）ため、
#   旧 3 箇所目（UpdateChecker.cs の CurrentVersion）はもう存在しない。
#   MSIX の Package.appxmanifest の Version（x.y.z.0）は本検査の対象外。
#
# 使い方:
#   bash scripts/ops/check-app-version.sh          # 検査（不一致なら exit 1）
#   bash scripts/ops/check-app-version.sh --show   # 取得されたバージョンだけ表示
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

CSPROJ="Windows/mai-push-winui/MaiPushWinUI.csproj"
ISS="Windows/mai-push-winui/installer.iss"

for f in "$CSPROJ" "$ISS"; do
    [ -f "$f" ] || { echo "error: $f が見つかりません" >&2; exit 2; }
done

# 1) csproj: <Version>x.y.z</Version>
V_CSPROJ=$(sed -n 's:.*<Version>\([0-9][0-9.]*\)</Version>.*:\1:p' "$CSPROJ" | head -1)
# 2) installer.iss: #define MyAppVersion "x.y.z"
V_ISS=$(sed -n 's:^#define MyAppVersion "\([0-9][0-9.]*\)".*:\1:p' "$ISS" | head -1)

if [ "${1:-}" = "--show" ]; then
    echo "csproj=$V_CSPROJ installer.iss=$V_ISS"
    exit 0
fi

echo "=== アプリバージョン整合チェック ==="
printf '  %-46s %s\n' "$CSPROJ" "${V_CSPROJ:-（取得失敗）}"
printf '  %-46s %s\n' "$ISS" "${V_ISS:-（取得失敗）}"

missing=""
[ -z "$V_CSPROJ" ] && missing="$missing $CSPROJ"
[ -z "$V_ISS" ] && missing="$missing $ISS"
if [ -n "$missing" ]; then
    echo "✗ バージョンを取得できないファイル:$missing" >&2
    exit 1
fi

if [ "$V_CSPROJ" = "$V_ISS" ]; then
    echo "✓ 2箇所すべて $V_CSPROJ で一致"
else
    echo "✗ バージョンが不一致です（csproj=$V_CSPROJ / installer.iss=$V_ISS）" >&2
    echo "  2箇所を同じバージョンにしてください（AGENTS.md §10.1）" >&2
    exit 1
fi

# 参考: 配布済み feed（desktop.json）のバージョン。release 時に更新される想定なので
# 不一致でも失敗にはしない（表示のみ）。
FEED="webui/dl/desktop.json"
if [ -f "$FEED" ]; then
    V_FEED=$(sed -n 's/.*"version" *: *"\([^"]*\)".*/\1/p' "$FEED" | head -1)
    echo "  参考: $FEED = ${V_FEED:-（取得失敗）}"
    if [ -n "$V_FEED" ] && [ "$V_FEED" != "$V_CSPROJ" ]; then
        echo "  参考: アプリ版と配布 feed のバージョンが異なります（release 時は揃えること）"
    fi
fi
