# コード署名ポリシーページを koinoyamai.love に追加

## 背景
SignPath Foundation（OSS 向け無償コード署名）の申請条件として、プロジェクトの
ホームページにコード署名ポリシーを公開する必要がある。以下の文面で静的ページを
1つ追加し、ガイドページからリンクする。

## 追加するページ
- パス：`/code-signing-policy/`（既存の静的ページ生成の仕組み
  `scripts/build/render-pages.mjs` の流儀に合わせて追加すること。
  /guide/ 等の既存ページの追加方法を参照）
- 内容：以下の文面をそのまま使う（見出し構造は既存ページの体裁に合わせる）

---

# Code Signing Policy

Project: **まいちゃん通知 (Mai-chan Notification / koinoyamai.love)**
Repository: https://github.com/gonzaresu-jp/koinoyamai.love
License: MIT License

## What is signed

The Windows desktop application of this project (WinUI 3, `Windows/mai-push-winui`)
and its installer (`MaiPush-<version>-Setup.exe`) are code-signed.

All signed binaries are built by GitHub Actions (`.github/workflows/build-windows.yml`)
on GitHub-hosted runners, directly from the public source code in this repository.
No locally built binaries are signed or distributed as releases.

Releases are published on the GitHub Releases page:
https://github.com/gonzaresu-jp/koinoyamai.love/releases

## Roles

- **Project owner / release approver:** Honna Yuzuki (GitHub: `gonzaresu-jp`).
  The owner is the only person who approves a release and its signing request.
- **Development support account:** `yuzuki17-muse`, a machine account used by the
  owner's AI assistant for development work. It cannot approve releases or
  signing requests.

Two-factor authentication is required for all GitHub accounts with write access
to this repository.

## Certificate

Free code signing provided by [SignPath.io](https://signpath.io),
certificate by [SignPath Foundation](https://signpath.org).

The publisher name shown by Windows for signed files is **SignPath Foundation**.
If a downloaded installer shows a different publisher, it is not an official
release of this project.

## Privacy

The Windows application connects to `koinoyamai.love` to receive notifications
and display the service's content. It does not collect or transmit personal
data to any other third party.

---

（日本語要約）このプロジェクトの Windows アプリとインストーラーは、公開リポジトリから
GitHub Actions でビルドされたものだけが署名されます。署名は SignPath Foundation の
無償コード署名によるもので、発行元表示は「SignPath Foundation」になります。
リリースの承認はプロジェクトオーナー（gonzaresu-jp）のみが行います。

---

## リンク
- /guide/ ページの適切な場所（Windows アプリに触れている箇所）から
  「コード署名ポリシー」へのリンクを1つ追加する。
- 既存の共通フッター等にポリシー系リンクの並びがあれば、そこにも追加してよい。

## テスト・記録
- 静的生成の整合性チェック（render --check 等、既存の仕組み）を通す。
- `npm test` 全パス。
- webui/updatelogs.json の最新エントリに add を1行追加し、
  scripts/ops/count-lines.sh で lines を再測定して更新：
  「コード署名ポリシーのページを公開しました。Windows アプリの署名について説明しています。」

## 禁止事項
- 既存ページの内容変更（リンク追加を除く）。
- 本番 .env の変更、pm2 操作。
- マージはしない。PR 作成まで。
