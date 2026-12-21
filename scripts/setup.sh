#!/usr/bin/env bash
# 初回セットアップ（クローンごとに 1 回）: pre-push フックを有効化する
set -euo pipefail
cd "$(dirname "$0")/.."

git config core.hooksPath scripts/hooks
chmod +x scripts/hooks/* scripts/*.sh scripts/*/*.sh scripts/*/*/*.sh 2>/dev/null || true
echo "[setup] core.hooksPath = scripts/hooks を設定しました"

if [ ! -f .env ] && [ -f .env.example ]; then
  echo "[setup] .env がありません。秘密情報を使うプロジェクトなら、人間が cp .env.example .env で作って値を埋める（.env はコミットしない。AGENTS.md §3）"
fi

# 未記入プレースホルダ検査はテンプレート専用スクリプト（scripts/check-placeholders.sh）の機能。
# 本リポジトリには同スクリプトが無いため、存在するときだけ実行する
# （独立レビュー #1 の指摘。無条件に呼ぶと毎回偽の警告が出る）
if [ -f scripts/check-placeholders.sh ]; then
  if bash scripts/check-placeholders.sh --quiet; then
    echo "[setup] 初期化は完了しています（未記入のプレースホルダ・初期化の残りはありません）"
  else
    echo "[setup] 未記入のプレースホルダ・初期化の残りがあります: bash scripts/check-placeholders.sh で一覧を確認"
  fi
fi
