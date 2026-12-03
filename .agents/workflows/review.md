---
description: 現在の変更を reviewer サブエージェントで独立レビューする
---

# /review — 独立レビュー

1. 現在の変更範囲と HEAD SHA を確認する（`git status`、`git rev-parse --short HEAD`、`git diff`）。
2. reviewer サブエージェント（`invoke_subagent`、TypeName は `reviewer`）を起動し、
   変更の目的・変更ファイルの一覧・実行済みの検証結果を渡す。
3. レビュアーの判定（完了可 / 修正後完了可 / 差し戻し）と指摘一覧をユーザーに報告する。
   Blocking 指摘がある場合は、その場で直すか、直さない判断なら理由を添える。
