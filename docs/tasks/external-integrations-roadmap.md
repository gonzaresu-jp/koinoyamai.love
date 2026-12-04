# koinoyamai.love 外部連携・AIプロトコル導入ロードマップ兼仕様たたき台

- **対象リポジトリ**: `koinoyamai.love`
- **作成日**: 2026-12-04
- **ステータス**: Accepted / Phase 1 進行中（`docs/tasks/` 配置版・実コード整合反映）
- **前提**: PWA ＋ Web Push 通知はサイト立ち上げ当初のコア機能として実装済み。本ドキュメントでは、既存の通知・アーカイブ検索・Wiki 資産を外部の AI エージェントや一般ツールへ開放するための 5 施策を整理する。
- **スコープ方針**: 開発負荷を現実的に保つため、**核は Phase 1 ＋ Phase 2** に絞る。**Phase 3（`.ics` / RSS）は独立性が高く軽量なためいつでも割り込み・前倒し可**とし、**Phase 4 は将来の種（バックログ）**として位置づける。

> **Phase 1 初回スコープ注記（2026-12-04）**: Wiki（`webui/pages/wiki.html`）は現在 `robotsNoindex: true` の仮公開かつ内容調整中のため、Wiki の静的 `.md` 出力および `/llms.txt` への Wiki 掲載は、Wiki 本体の整備完了後に対応（Phase 1 初回スコープから除外）。

## 1. 背景とゴール

`koinoyamai.love` には、2.56GB の字幕・コメント・チャット全文検索（`nassy`＋同時実行合流 `#182`）、ベクトル検索関連資産（`pi-vector-service/`、`services/vectordb.js`、`vector-sync.js`）、配信スケジュール・通知基盤（TwitCasting / YouTube / X / Fanbox）、および静的生成された Wiki 情報という独自の推し活データ資産が蓄積されている。

本計画では、これらを **読み取り専用の標準プロトコル・機械可読フォーマット** として段階的に公開し、以下の 3 点を実現する。

1. ファンが普段使っている AI（Claude / ChatGPT / Cursor 等）から直接アーカイブ検索・配信情報参照ができるようにする。
2. AI を使わないファンも、普段のカレンダーや RSS リーダー・自作ツールで配信予定や更新を受け取れるようにする。
3. 検索エンジンや外部開発者が、正確な情報へ低コストにアクセスできる基盤を整える。

## 2. 全体ロードマップ（推奨実装順と位置づけ）

| Phase | 施策 | 位置づけ | 主な対象ユーザー | 実装コスト | 依存・備考 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Phase 1** | `llms.txt` ＋ OpenAPI ＋ JSON-LD 拡張（Wiki 静的 `.md` は Wiki 整備後） | **核（土台）** | AI 検索・外部開発者・新規ファン | 低 | 既存 API・静的ビルド・SEO 基盤の延長で即着手可能 |
| **Phase 2** | リモート MCP サーバー公開（`POST /api/mcp`） | **核（本命）** | AI 利用ファン・開発者 | 中 | Phase 1 の API 整理が活きる。`nassy` 保護と実 API 整合が要 |
| **Phase 3** | iCalendar（`.ics` / WebCal）＆ 汎用 RSS / Webhook | **割り込み・前倒し可** | 一般ファン・Bot 開発者 | 低 | Phase 2 と独立。ゴール 2 に直結するため先行着手も可 |
| **Phase 4** | 全文 × ベクトル ハイブリッド検索（RRF）＆ MCP Apps | **将来の種（バックログ）** | 全検索ユーザー・AI 利用ファン | 中〜高 | 着手前に `pi-vector-service/` の稼働実態・用途確認が必要 |

## 3. Phase 1: AI・開発者・検索エンジン向けの機械可読基盤

> **初回スコープ**: Wiki 静的 `.md` 生成および `/llms.txt` からの Wiki 参照は、Wiki 本体の仮公開解除・整備完了後に対応するため Phase 1 初回からは除外する。

### 3.1 `/llms.txt` と Wiki の静的 Markdown 出力
- **概要**: [llms.txt 仕様（v2）](https://llmstxt.org/)に従い、サイトルートに `/llms.txt` を配置する。アクセス制御（`robots.txt` の役割）ではなく、AI エージェントが最初に読む「案内板」として機能させる（[llms.txt v2 の要点](https://www.issoh.co.jp/column/details/6984/)）。
- **構成**:
  - H1 にサイト名、直下に引用ブロックで 2〜3 行の概要。
  - H2 セクションで「OpenAPI 仕様」「配信アーカイブ検索」「配信予定」「主要ページ」へのリンクと簡潔な説明を列挙（MCP 接続先・Wiki は各施策の完了時に追記）。
  - HTML `<head>` に `<link rel="alternate" type="text/plain" href="/llms.txt" title="llms.txt" />` を出力する（HTTP `Link` ヘッダー対応は nginx 変更時に検討）。
- **Wiki の静的 `.md` 生成（Wiki 整備後に後続対応）**:
  - Wiki はすでに静的ページ化されているため、`/api/` 経由で動的生成するのではなく、**ビルド時にプレーン Markdown（例: `/wiki.md` や各ページ対応の `.md`）を併せて生成し、そのまま静的配信する**。既存の静的配信アーキテクチャに沿いつつサーバー負荷をゼロに保てる。

### 3.2 既存読み取り専用 API の OpenAPI 仕様公開
- **概要**: [OpenAPI Specification v3.1.1](https://spec.openapis.org/oas/v3.1.1.html) に準拠した仕様ファイル（`/api/openapi.json`）を公開する。
- **対象範囲**: 認証不要で公開可能な読み取り専用エンドポイント（アーカイブ検索、配信予定、最近の配信、配信詳細、通知履歴・統計、年別まとめ、ヘルスチェック）に限定し、管理系・認証系 API は含めない。
- **活用**: 外部開発者向けドキュメントとしてだけでなく、Phase 2 の MCP ツール入出力スキーマの基準としても再利用する。

### 3.3 Schema.org（JSON-LD）の構造化データ拡張
- **概要**: 実装済みの `BreadcrumbList` に加え、[Google 検索セントラルの動画構造化データガイド](https://developers.google.com/search/docs/appearance/structured-data/video?hl=ja)に沿って配信ページへ `VideoObject` および `BroadcastEvent`（ライブ配信時）を追加する。
- **必須・推奨プロパティ**:
  - `VideoObject`: `name`, `thumbnailUrl`, `uploadDate`（必須）、`description`, `duration`, `embedUrl`, `interactionStatistic`（推奨）。
  - タイムスタンプ付き見どころがある場合は `Clip` または `SeekToAction` を併用。
  - ライブ配信アーカイブ・予定枠には `BroadcastEvent`（`isLiveBroadcast`, `startDate`, `endDate`）を付与。

## 4. Phase 2: リモート MCP サーバー公開（`POST /api/mcp`）

### 4.1 通信方式とアーキテクチャ
- **プロトコルと SDK 選定**: リモート接続は Streamable HTTP をステートレス構成で実装し、既存の Node.js / Express（`routes/` 配下）と nginx の `/api/` ルーティングに乗せる。
  - **実装方針**: **使用する公式 MCP SDK は安定版に固定**し、[MCP 仕様 2026-07-28](https://gihyo.jp/article/2026/07/mcp-spec-2026-07-28)（ステートレス刷新）や [TypeScript SDK v2](https://zenn.dev/komlock_lab/articles/mcp-stateless-spec-2026) の動向は参考情報として扱う。
  - **互換性検証**: 主要クライアントが 2025-11-25 世代を広く使っている現状を踏まえ、Claude / ChatGPT / Cursor の実クライアントとの接続互換性をステージング環境で事前検証する。
- **公開ポリシー**: 読み取り専用・公開データのみに限定することで認証なし公開を実現する。

### 4.2 初期公開ツール定義（実 API 準拠案）

| ツール名 | 役割 | 主な入力パラメータ | 出力制御・ガード |
| :--- | :--- | :--- | :--- |
| `search_archive` | 2.56GB の字幕・コメント・チャット全文検索 | **`q`（必須）, `author`, `kind`, `category`, `limit`（既定 10 / 上限 20）, `offset`（既定 0）** ※`nassy` 実 API 準拠 | 1件あたり抜粋文字数を上限カット（例: 200文字）。**YouTube タイムスタンプ URL（`?t=...`）は位置情報を持つ `transcript`（字幕）のときのみ自動生成**し、チャット・コメント等は通常配信 URL を付与 |
| `get_schedule` | 今後の配信予定・直近の予定取得 | `days_ahead`（既定 7 / 上限 30） | タイムゾーン明示（ISO 8601 +09:00）。プラットフォーム種別・配信URLを含む |
| `get_recent_streams` | 最近の配信アーカイブ一覧 | `limit`（既定 10 / 上限 30）, `platform` | タイトル・配信日時・長さ・プラットフォーム・URL・配信ID |
| `get_stream_info` | 特定配信の詳細情報取得 | `stream_id`（必須） | 概要・日時・関連リンク・利用可能な字幕/チャット件数など |
| `get_wiki_info`（第2弾） | プロフィール・楽曲・用語の参照 | `topic` または `section` | 静的生成済み Wiki Markdown から該当セクションのみ返却 |

> **設計メモ（`search_archive` のページネーション・フィルタ）**: Phase 2 時点では `nassy` 側に新規パラメータを追加せず、現行の `q` / `author` / `kind` / `category` / `limit` / `offset` をそのままラップする。日付範囲フィルタ（`date_from` / `date_to`）等が必要になった場合は、`nassy` 側の API 拡張タスクとして別途切り出す。

### 4.3 `nassy` 保護・レート制限・セキュリティ設計
- **負荷保護（最優先）**:
  - 既存の同時実行合流（`#182`）を MCP 経由の `search_archive` にもそのまま適用する。
  - 同一クエリの短期キャッシュ（例: 60〜300 秒のインメモリ / LRU キャッシュ）を Express 側に挟む。
  - IP 単位および全体のスループット制限（例: `search_archive` は 10 req/min/IP、全体バースト制限あり）を設け、超過時はリトライ待機秒数を明示した構造化エラーを返す（エージェントの無制限リトライループを防ぐ）。
- **Web セキュリティ**:
  - [リモート MCP 開発ガイド](https://qiita.com/yun_bow/items/6f5d7adc6fcc9441d73d) で指摘される脅威に備え、CORS 設定、`Origin` / `Host` ヘッダー検証（DNS Rebinding 対策）、リクエストボディサイズ上限を明示する。
  - レスポンスに内部パス・スタックトレース・管理者向け情報を一切含めない。

### 4.4 導線設計と Official MCP Registry 登録
- **ユーザー向け接続ガイドページ**: `webui/` に「AI からまいちゃんを検索する」専用ページを作成し、エンドポイント URL（`https://koinoyamai.love/api/mcp`）と Claude / ChatGPT / Cursor での設定手順をコピペ可能な形で掲載する。
- **Registry 登録**: [Official MCP Registry](https://registry.modelcontextprotocol.io/) にメタデータ（`server.json`）を登録する。Registry はマーケットプレイス向けの上流台帳という位置づけのため（[MCP Registry 解説](https://claude-media.com/articles/mcp-registry-about)）、サイト上の導線ページと両輪で運用する。

## 5. Phase 3: 汎用プロトコルによる推し活データ購読（前倒し・割り込み可）

AI を使わないファンや、外部ツール・自作 Bot を動かす層向けに枯れた標準フォーマットを提供する。Phase 2 と依存関係がないため、Phase 1 の直後や並行での先行実装も可能。

### 5.1 配信スケジュール iCalendar フィード（`.ics` / WebCal）
- **エンドポイント**: `GET /api/schedule.ics`（`Content-Type: text/calendar; charset=utf-8`）。
- **仕様準拠**: [RFC 5545（iCalendar）](https://datatracker.ietf.org/doc/html/rfc5545) に従い、`VEVENT` に一意かつ安定した `UID`、`DTSTART` / `DTEND`、`SUMMARY`、`DESCRIPTION`、`URL` を出力する。
- **運用ポイント**:
  - Google カレンダーや Apple カレンダーがポーリングするため、`ETag` / `Cache-Control`（例: 5〜15 分）を適切に付与する。
  - サイト上に `webcal://koinoyamai.love/api/schedule.ics` のワンクリック購読リンクを配置する。

### 5.2 汎用 RSS / Atom フィード ＆ オプションの Webhook
- **RSS / Atom**: `GET /api/feed.xml`（全プラットフォーム統合）およびプラットフォーム別フィルタ（`?platform=youtube,twitcasting` 等）。既存の通知イベント（TwitCasting / YouTube / X / Fanbox）をそのまま配信する。
- **Webhook（拡張候補）**: Discord 以外の自作連携向けに、将来的に署名付き Webhook 配信や IFTTT / Zapier 向け JSON フィード（JSON Feed）も検討対象とする。

## 6. Phase 4: ハイブリッド検索（RRF）＆ MCP Apps 拡張（将来の種・バックログ）

Phase 1〜3 が安定した後の発展テーマとして位置づける。

### 6.1 全文検索 × ベクトル検索のハイブリッド化（RRF）
- **仕様化前の必須確認事項**:
  - `pi-vector-service/`・`services/vectordb.js`・`vector-sync.js` が現在どこで稼働しているか、Mai AI の RAG 専用構成なのか、汎用アーカイブ検索にもそのままクエリ可能な状態なのかを事前に確認する。
- **想定設計（確認通過後）**:
  - 全文検索（`nassy`）とベクトル検索を並列問い合わせし、Reciprocal Rank Fusion（`score = Σ 1 / (k + rank)`、標準 `k = 60`）で統合する共通サービス層を新設する。
  - `mode=keyword | semantic | hybrid`（既定 `hybrid`）で切り替え可能にし、Web UI と MCP の `search_archive` の双方から利用する。
  - ベクトル検索側がタイムアウト・停止した場合は自動で全文検索のみへフォールバックする。

### 6.2 MCP 構造化出力 ＆ MCP Apps 対応
- **構造化出力**: `search_archive` や `get_schedule` の返却に、テキスト要約だけでなく構造化フィールド（タイトル、配信日時、サムネイル URL、`transcript` のタイムスタンプ付き視聴 URL）を含める。
- **MCP Apps**: [MCP 2026-07-28 仕様で導入された MCP Apps 拡張](https://www.duesk.co.jp/blog/mcp-stateless-spec-2026-07)のクライアント普及状況を見ながら、配信カードやタイムスタンプジャンプボタンのリッチ表示を段階導入する（非対応クライアントには通常テキスト／Markdown へフォールバック）。

## 7. 共通の品質・運用・リリース基準

既存のサイト評価基準（関連 Issue `#176` / `#178` / `#185` のうち最新の基準番号を確認して紐づけ）および CI 体制と整合させるため、各 Phase の完了条件に以下を含める。

- **回帰テスト追加**: 既存の回帰テスト群に、各エンドポイントの正常系・境界値・レート制限超過・エラー形式・`nassy` 障害時フォールバックの自動テストを追加する。
- **監視・メトリクス**: 管理画面の既存の p95 レイテンシ・失敗率トラッキングに `/api/mcp`・`/api/schedule.ics` の計測枠を追加する。
- **セキュリティ確認**: `npm audit`、CSP / HSTS 維持、個人データ・管理者データの非露出チェックを PR マージ前ゲートとする。
- **ステージング検証**: 本番投入前にステージング環境で実際の MCP クライアント（Claude / Cursor 等）、Google カレンダー（`.ics`）、Google リッチリザルトテスト（JSON-LD）を通す。

## 8. 次のアクション（タスク分割案）

本ドキュメントをベースに、`docs/tasks/` 配下へ必要なフェーズから個別タスク仕様書を切り出す。

1. `docs/tasks/phase1-machine-readable-web.md`: `/llms.txt`・OpenAPI v3.1・Wiki 静的 `.md` 生成・`VideoObject` / `BroadcastEvent` の詳細設計
2. `docs/tasks/phase2-remote-mcp-server.md`: `POST /api/mcp` のツール JSON Schema（`nassy` 実 API 準拠）・レート制限値・キャッシュ設計・Registry 登録手順
3. `docs/tasks/phase3-ical-rss-feeds.md`: `.ics`（RFC 5545）および RSS/Atom フィードの仕様とキャッシュ戦略（Phase 1〜2 と独立・前倒し可）
4. `docs/tasks/phase4-hybrid-search-mcp-apps.md`: `pi-vector-service/` 稼働確認結果の反映、RRF スコアリング設計・MCP Apps UI 定義（バックログ）
