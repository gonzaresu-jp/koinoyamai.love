# 仕様：GitHub コミュニティファイルの不足分追加

背景：リポジトリの Community profile が 71%。不足は Code of conduct / Contributing / Issue templates の3点。追加のみで 100% にするのが目的。既存ファイルは変更しない。

## 追加するファイル

### 1. `CODE_OF_CONDUCT.md`（リポジトリ ルート）
- Contributor Covenant v2.1 の標準文をそのまま使う（英語原文。GitHub が認識する標準形にする）
- Enforcement の連絡先は `yuzuki.create.jp@gmail.com`（プライバシーポリシーで公開済みの連絡先）

### 2. `CONTRIBUTING.md`（リポジトリ ルート）
日本語で簡潔に。内容を複製せず、既存ドキュメントへの案内を中心にする：
- バグ報告・機能要望は Issue テンプレートから
- 開発の進め方の正本は `docs/DEVELOPMENT-WORKFLOW.md`（リンクする）
- セキュリティ上の問題は公開 Issue にせず、`docs/SECURITY.md` の手順で非公開に連絡する
- PR の作法：main への直接 push はしない、ブランチを切って PR を作る、PR テンプレートに従う

### 3. `.github/ISSUE_TEMPLATE/bug_report.yml`
GitHub Issue Forms 形式、日本語。項目：
- 概要（必須、textarea）
- 再現手順（textarea）
- 期待する動作（textarea）
- 実際の動作（textarea）
- 環境：利用したページ／ブラウザ・端末（input または textarea）
- 補足（任意、textarea）
labels は `bug`

### 4. `.github/ISSUE_TEMPLATE/feature_request.yml`
GitHub Issue Forms 形式、日本語。項目：
- 概要（必須、textarea）
- 背景・困りごと（textarea）
- 提案内容（textarea）
- 補足（任意、textarea）
labels は `enhancement`

### 5. `.github/ISSUE_TEMPLATE/config.yml`
- `blank_issues_enabled: true`（自由記述の Issue も許可）
- contact_links：
  - 使い方の質問 → https://koinoyamai.love/guide/
  - セキュリティの問題 → リポジトリの Security policy（docs/SECURITY.md）へのリンク

## 制約
- 追加のみ。既存ファイル（README、.github/PULL_REQUEST_TEMPLATE.md、docs/ 以下など）は変更しない
- updatelogs には入れない（リポジトリ内部の整備のため対象外）
- Issue Forms の YAML が GitHub のスキーマとして正しいこと（name / description / title / labels / body の必須フィールド、type は input / textarea / markdown のみ使用）

## PR
- 本文に次を記載：Community profile 71% → 100% 見込み、追加ファイルの一覧
- マージはオーナーが行う（自分でマージしない）
