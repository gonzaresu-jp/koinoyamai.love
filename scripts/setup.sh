#!/usr/bin/env bash
# 初回セットアップ（クローンごとに 1 回）: pre-push フックを有効化する
set -euo pipefail
cd "$(dirname "$0")/.."

git config core.hooksPath scripts/hooks
chmod +x scripts/hooks/* scripts/*.sh scripts/*/*.sh scripts/*/*/*.sh 2>/dev/null || true
echo "[setup] core.hooksPath = scripts/hooks を設定しました"

if [ ! -f .env ] && [ -f .env.example ]; then
  echo "[setup] .env がありません。秘密情報を使うプロジェクトなら: cp .env.example .env（.env はコミットしない）"
fi

if bash scripts/check-placeholders.sh --quiet; then
  echo "[setup] 未記入のプレースホルダはありません"
else
  echo "[setup] 未記入のプレースホルダがあります: bash scripts/check-placeholders.sh で一覧を確認"
fi
