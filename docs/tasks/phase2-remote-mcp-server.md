# Phase 2 詳細設計: リモート MCP サーバー公開（`POST /api/mcp`）

- **ステータス**: Ready for Phase 2b（前提の `services/archive-client.js` 切り出し完了後に着手）
- **対象リポジトリ**: `koinoyamai.love`
- **親ロードマップ**: [external-integrations-roadmap.md](external-integrations-roadmap.md)

## 1. スコープと前提条件

Phase 2b では、外部の AI クライアント（Claude / ChatGPT / Cursor 等）から読み取り専用でアーカイブ検索・配信予定・通知/配信情報を参照できるリモート MCP サーバー（`POST /api/mcp`）を公開する。

- **Wiki ツール（`get_wiki_info`）**: `webui/pages/wiki.html` の仮公開解除・整備完了後に第 2 弾として追加する（Phase 2b 初回には含めない）。
- **感度の高い変更（`AGENTS.md §2, §5, §13`）**:
  - 外部依存（`@modelcontextprotocol/sdk`）の追加を伴うため、**ユーザー承認**・**PR + 独立レビュー + PR コメント転記**・本番反映時の **`npm-deploy.sh --apply`** が必須。
  - `npm install` は worktree 内ではなく **canonical staging ツリー（`AGENTS.md §14`）で 1 回のみ実行**する。

## 2. 通信方式と SDK 選定

- **トランスポート**: Streamable HTTP（ステートレス構成、`POST /api/mcp`、セッション ID なし・インメモリ状態を持たない）。
- **SDK 固定方針**: `@modelcontextprotocol/sdk` の安定版（v1 系最新安定版、導入時に `npm audit --audit-level=high` 通過を確認）を `package.json` / `package-lock.json` に固定し、v2 / 2026-07-28 刷新仕様は参考情報に留める。
- **GET / DELETE `/api/mcp`**: ステートレス専用サーバーのため `405 Method Not Allowed`（JSON-RPC エラー形式）を返す。

## 3. 公開ツール定義（初回 4 ツール・読み取り専用）

| ツール名 | 入力スキーマ | 参照ソース | 出力制御・ガード |
|---|---|---|---|
| `search_archive` | `q`（string, 1..100, 任意※ `author` と排他でなく少なくとも一方必須）, `author`（string, 1..200）, `kind`（`all`/`title`/`transcript`/`comment`/`chat`）, `category`（string）, `limit`（int, 1..20, 既定 10）, `offset`（int, >=0, 既定 0） | `services/archive-client.js` → `/api/search` | 各ヒットの抜粋を最大 200 文字でカット。YouTube タイムスタンプ URL（`?t=...`）は位置情報（`start_ms` / `offset_sec` 等）を持つ `transcript` ヒット時のみ付与し、コメント・チャット等は配信 URL のみを返す。 |
| `get_schedule` | `days_ahead`（int, 1..30, 既定 7） | `services/events-snapshot.js` 優先＋`events` DB | `status != 'cancelled'` のみ。日時は `+09:00` 付き ISO 8601 に正規化。 |
| `get_recent_streams` | `limit`（int, 1..30, 既定 10）, `category`（string, 任意） | `services/archive-snapshot.js` 優先＋`services/archive-client.js` | `title`, `video_id`, `url`, `stream_at_jst` / `stream_date_jst`, `duration_sec`, `categories`, `has_transcript`, `has_chapters`, `has_minutes`。 |
| `get_stream_info` | `stream_id`（string, `^[A-Za-z0-9_-]{11}$`, 必須） | `services/archive-client.js` → `/api/video/:id` + `/api/chapters/:id` + `video_minutes` | 概要・再生数・チャプター・要約セグメント（存在時）を要約返却。 |

## 4. `nassy` 保護・レート制限・Web セキュリティ設計

1. **上流保護の共有**: `routes/mcp.js` は `services/archive-client.js` の `getArchiveClient()` を使用し、`routes/archive.js` と **同一の LRU キャッシュ・同時実行合流（`inflight` `#182`）・サーキットブレーカー** を共有する。
2. **MCP 専用レート制限**:
   - IP 単位（`ipKeyGenerator(req)`）で `/api/mcp` にレート制限を設定（目安: 30 req/min/IP、`search_archive` ツール実行はさらに 10 req/min/IP 等のスロットリング）。
   - 超過時は HTTP 429 または MCP 構造化エラーに `retryAfterSec` を含め、エージェントの無制限リトライを抑止する。
3. **`server.js` の CORS / CSRF 例外設計**:
   - 現行 `server.js` は許可オリジン外の `OPTIONS` および `POST /api/*` を 403 で拒否する。
   - `/api/mcp` に限り、`app.use((req, res, next) => ...)` および CSRF ミドルウェアより前（または `/api/mcp` 専用の条件分岐）で以下を適用する:
     - リクエストボディ上限: `express.json({ limit: "64kb" })`
     - `Host` ヘッダー検証（DNS Rebinding 対策: `koinoyamai.love`, `test.koinoyamai.love`, `localhost:*`, `127.0.0.1:*` 等許可ホストのみ受理）
     - `Origin` がある場合はブラウザ由来とみなし、許可オリジンまたは `https://claude.ai` / `https://chatgpt.com` 等明示許可またはステートレス読み取り専用 CORS ポリシーに従い厳格検証（Cookie 認証・Credentials なし）。
4. **情報非露出**: エラー応答に内部 IP・ローカルパス・スタックトレース・管理者情報を絶対に含めない。

## 5. 導線・Registry・テスト計画

- **導線ページ**: `webui/pages/mcp.html`（「AI からまいちゃんを検索する」接続ガイド。エンドポイント `https://koinoyamai.love/api/mcp` と Claude / ChatGPT / Cursor 設定例）を追加し、`webui/llms.txt` にも接続先を追記。
- **Registry 登録**: [Official MCP Registry](https://registry.modelcontextprotocol.io/) 向け `server.json` を用意し、本番リリース後に登録。
- **回帰テスト（`scripts/ops/regression/33-mcp-server.js`）**:
  - `initialize` / `tools/list` / `tools/call`（各ツール正常系・パラメータ不正 400/JSON-RPC error・`nassy` 障害時 502/503/504 ハンドリング・レート制限・DNS Rebinding `Host` 拒否・内部エラー文言非露出）。
- **ステージング検証（投入前必須）**:
  - `https://test.koinoyamai.love/api/mcp` または SSH トンネル経由で実際の Claude / Cursor クライアントから接続・ツール呼び出し互換性を検証する。
