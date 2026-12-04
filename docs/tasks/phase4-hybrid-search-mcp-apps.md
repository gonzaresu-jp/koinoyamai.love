# Phase 4 詳細設計: 全文 × ベクトル ハイブリッド検索（RRF）＆ MCP 構造化出力 / MCP Apps 方針

- **親計画**: [`docs/tasks/external-integrations-roadmap.md`](./external-integrations-roadmap.md)（§6 Phase 4）
- **対象リポジトリ**: `koinoyamai.love`
- **作成日**: 2026-12-04
- **ステータス**: 設計・実装中（本ドキュメント＋Phase 4a＋Phase 4b-1 を先行実装、Phase 4b-2 MCP Apps UI は別 PR）

---

## 1. 実機事前調査の確定結果（Phase 4 着手条件の解消）

親計画 §6.1 で「着手前の必須確認事項」としていたベクトル検索基盤について、`elza` 実機で稼働実態と格納データを確認した。

- **プロセス稼働状況（`systemd --user`）**:
  - `llama-embed.service`（`:8082`・OpenAI 互換 `/v1/embeddings`）: `active`
  - `pi-vector.service`（`:6333`・`pi-vector-service/server.js`・コサイン総当たり）: `active`
  - クライアント接続: [`services/embeddings.js`](../../services/embeddings.js)・[`services/vectordb.js`](../../services/vectordb.js) が `.env` 経由で利用可能。未設定環境（CI 等）では `isEnabled() === false` となる。
- **格納データ（`/var/lib/mai-push/pi-vector/vectors.jsonl`、全 37,666 件）**:
  - `minutes`: **36,302 件**（配信議事録・要約セグメント）
  - `notifications`: 1,234 件
  - `events`: 127 件
  - `knowledge`: 3 件
- **`minutes` ペイロード構造**:
  - `source: "minutes"`, `ref_id`, `video_id`, `start_ms`, `end_ms`, `topic`, `summary`, `facts`, `title`, `stream_date_jst`, `url`, `section` を保持。
  - `video_id` と `start_ms` を持つため、`nassy` の全文検索結果（`video_id` キー）との統合および YouTube タイムスタンプ URL（`?t=<sec>s`）の直接生成が可能。

---

## 2. Phase 4a: 全文検索 × ベクトル検索ハイブリッド化（RRF）

### 2.1 共通サービス（`services/hybrid-search.js`）
Web UI（`GET /api/archive/search`）および MCP（`POST /api/mcp` の `search_archive`）の双方から同じ統合・保護ロジックを利用するため、Express `res` に依存しない共通サービス層 `services/hybrid-search.js` を新設する。

- **検索モード（`mode`）**:
  - `hybrid`: `nassy`（キーワード全文検索）と `pi-vector`（`source: "minutes"` 意味検索）を並列問い合わせし、RRF で統合。
  - `keyword`: `nassy` のみ（`GET /api/archive/search` は `mode` 省略時 `keyword` とし、既存 API 利用者との 100% 後方互換を維持。MCP `search_archive` および Web UI は `hybrid` 既定）。
  - `semantic`: `pi-vector` のみ（ベクトル検索が無効・停止時は `503 semantic_unavailable`）。
- **自動バイパス（`keyword` へ自動切替、`fallback: false`, `semantic_status: "skipped"`）**:
  - `author` 指定時（チャット投稿者名の完全一致検索）
  - `q` 空時
  - `kind` が `comment` または `chat` のとき（字幕・要約ではなくコメント/発言本文のキーワード検索意図が明確なため）
- **RRF（Reciprocal Rank Fusion）統合仕様**:
  - 定数 $k = 60$ を採用し、各ソース $s \in \{\text{keyword}, \text{semantic}\}$ における `video_id` ごとの最良順位（1-based）からスコアを算出・合算する。
    $$\text{score}(v) = \sum_{s} \frac{1}{60 + \text{rank}_s(v)}$$
  - 両方のソースに出現した配信が上位に浮上し、片方のみのヒットも順位を保って統合される。
  - 統合ヒットには `sources`（例: `["keyword", "semantic"]`）・`rrf_score`・`thumbnail_url`・該当時の `timestamp_sec` / `topic` を付与し、抜粋は最大 200 文字・`<mark>` 除去済みで返す。
- **高負荷保護・フォールバック**:
  - `llama-embed` / `pi-vector` 保護のため、正規化クエリ単位の **LRU キャッシュ**（既定 TTL 3 分 / 上限 200 件）と **inflight 合流**（同時重複リクエストを 1 回に統合）を実施する。
  - ベクトル検索には **タイムアウト上限**（`HYBRID_VECTOR_TIMEOUT_MS`、既定 2500ms）を設け、無効・タイムアウト・通信失敗時は全文検索のみで無停止フォールバックする（`effective_mode: "keyword"`, `fallback: true`）。
  - 逆に `nassy` 側がタイムアウト/停止しベクトル検索のみ成功した場合は `effective_mode: "semantic"`, `fallback: true` で要約ヒットを返す。

### 2.2 API / Web UI 拡張
- `GET /api/archive/search`: クエリ `mode`（`keyword | semantic | hybrid`、既定 `keyword`）を追加。不正値は `400`。`hybrid` / `semantic` 応答には既存の `videos` / `title` / `transcript` / `comment` / `chat` に加え `semantic`（AI 要約ヒット配列）・`hits`（RRF 統合配列）・`effective_mode`・`fallback`・`semantic_status` を含める。
- `webui/pages/archive.html` / `webui/js/archive.js`: 検索方式セレクタ `#ar-mode`（`hybrid` 既定）を追加し、AI 要約ヒットを動画カード内の該当箇所に「AI要約」バッジ＋タイムスタンプ付きリンクとして表示する。

---

## 3. Phase 4b-1: MCP 構造化出力（`outputSchema` + `structuredContent`）

導入済みの `@modelcontextprotocol/sdk`（`^1.32.2`）および `zod`（`4.6.7`）を用い、全 4 ツール（`search_archive`, `get_schedule`, `get_recent_streams`, `get_stream_info`）に `outputSchema` を定義する。

- **後方互換の二重返却**: 正常応答時は従来どおり `content`（テキスト JSON）を返しつつ、同じ構造化データを `structuredContent` として併載する。
- **リッチフィールド補完**: `search_archive`・`get_recent_streams`・`get_stream_info` の各項目に `thumbnail_url` を付与し、`search_archive` には `mode` / `effective_mode` / `fallback` / `semantic_status` / `sources` / `rrf_score` / `topic` / `timestamp_sec` を含める。
- **エラー応答の安全性**: `isError: true` のエラー応答時は `structuredContent` を付与せず `content` のみを返し、SDK 側の `outputSchema` 検証エラーを回避する。

---

## 4. Phase 4b-2: MCP Apps UI（別 PR・将来課題）

- 配信カードやタイムスタンプジャンプボタンをクライアント内 iframe で描画する MCP Apps 拡張（`ui://...` リソース）は、対応クライアントの普及と CSP・実クライアント検証の工数が大きいため本設計書ではスコープを分離し、別 PR として扱う。
- 先行する Phase 4b-1 の `structuredContent` と `thumbnail_url` / `timestamp_sec` 定義が、そのまま MCP Apps 導入時のデータ契約として再利用できる。
