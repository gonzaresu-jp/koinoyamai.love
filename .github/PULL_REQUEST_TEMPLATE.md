<!--
PR 本文テンプレート（AGENTS.md §13）。
感度の高い変更（DB/スキーマ・認証/HMAC・依存・通知経路・外部API/インフラ・ガード/フック/CI 設定）は、
別エージェントによる独立レビュー＋ユーザー承認が必要（docs/REVIEW-GUIDE.md）。
-->

## 変更概要
<!-- 何を・なぜ変えたか（1〜3行） -->

-

## 変更の種類
- [ ] 感度の高い変更（AGENTS.md §13 の一覧に該当）→ 独立レビュー必須
- [ ] 通常の変更（機能追加・修正・リファクタ）
- [ ] ドキュメントのみ
- [ ] データ更新のみ

## この PR が含むべきファイル（AGENTS.md §14）
<!-- レビュアーは `git diff --stat` と突き合わせて、無関係な変更の混入を検出する -->

```
```

## 検証内容
<!-- 実行したコマンドと結果。staging(8081) で確認したか。実測と推測を区別し、確かめていないことは「未確認」と書く -->

- [ ] `bash scripts/ci/check.sh`（構文・秘密値・ガード・回帰テスト。pre-push でも自動実行）
- [ ] staging で動作確認（PORT 8081 / `DISABLE_NOTIFICATIONS=1`）
- [ ] 本番操作の前に `bash scripts/deploy/assert-port.sh prod|staging`

## 影響範囲
<!-- 影響するプロセス・ポート・DB・API・ユーザー。本番で必要な操作があれば手順も -->

-

## ドキュメント・updatelogs の更新（AGENTS.md §12）
- [ ] 該当する `docs/*` を更新した（該当なしなら不要）
- [ ] ユーザーに見える変更なら `webui/updatelogs.json` を更新し `npm run build` した（`lines` は `count-lines.sh` の実測値）
- [ ] AGENTS.md を変えたら `docs/agents/CHANGELOG.md` に記録した
- [ ] `AGENTS.md` / `docs/ARCHITECTURE.md` の記載と実装が一致している

## 関連 issue
Closes #

## レビューの観点（AGENTS.md §13・docs/REVIEW-GUIDE.md）
- [ ] バグ
- [ ] セキュリティ（HMAC/認証/secret 取扱い）
- [ ] `AGENTS.md §11` の規約（TZ固定 / bind 127.0.0.1 / dotenv per-dir / CSP self / fail-closed 等）
- [ ] テスト
- [ ] **レビュー結果を PR コメントに投稿した**（公開 repo なので秘密情報はマスクする）
