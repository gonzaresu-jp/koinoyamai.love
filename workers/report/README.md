# まいちゃん通知 不具合報告 Worker (`koinoyamai.love/report/`)

本体サーバー（`elza`）から切り離して Cloudflare Workers エッジ上で動作する独立の不具合報告フォームです。
本体停止時や自宅回線の障害時でも報告を受付でき、通知権限・Service Worker 登録状況などの同一オリジン診断情報を自動添付できます。

## プライバシー設計（重要）

| 項目 | 送信先 |
|---|---|
| カテゴリ・概要タイトル・詳しい内容・再現手順・環境情報 | **公開 GitHub Issues**（`gonzaresu-jp/koinoyamai.love`）＋ **非公開 Discord Webhook** |
| **返信用の連絡先・添付スクリーンショット（最大 2 枚）** | **非公開 Discord Webhook のみ**（公開 GitHub Issue には一切含めない） |

## セットアップ手順

### 1. 依存インストール
```bash
cd workers/report
npm install
```

### 2. Cloudflare Turnstile ウィジェット作成
1. Cloudflare Dashboard → **Turnstile** → **Add widget**
2. ドメインに `koinoyamai.love`・`localhost`・`127.0.0.1` を登録（モード: Managed）
3. 発行された **Site Key** を `workers/report/wrangler.jsonc` の `vars.TURNSTILE_SITE_KEY` に設定

### 3. 機密値（Secrets）登録
**ソースコードや `wrangler.jsonc` には絶対に書かず**、`wrangler secret put` で登録します。

```bash
cd workers/report
npx wrangler secret put DISCORD_WEBHOOK_URL   # 運営用非公開チャンネルの Discord Webhook URL
npx wrangler secret put GITHUB_TOKEN          # Issues: Read and write のみの Fine-grained PAT
npx wrangler secret put TURNSTILE_SECRET_KEY  # Turnstile の Secret Key
```

### 4. ローカル検証・デプロイ
```bash
# ローカル開発（.dev.vars を作成した場合は絶対にコミットしないこと）
# ローカルでは Turnstile のシークレットも必須（fail-closed）のため、
# .dev.vars にテスト用ダミーキー（1x0000000000000000000000000000000AA 等）を設定する
npm run dev

# 本番デプロイ前 dry-run
npm run deploy:dry-run

# 本番デプロイ（Route: koinoyamai.love/report*）
npm run deploy
```

### 5. 本体サイトからのリンク切替（デプロイ・疎通確認後）
`https://koinoyamai.love/report/` の表示・Turnstile・テスト送信が正常に動作することを確認したあと、
`webui/header.php`・`webui/footer.php`・`README.md` の Jotform リンクを `/report/` へ切り替えます。
