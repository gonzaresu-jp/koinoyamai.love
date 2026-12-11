# AI 処理パイプライン（棚卸しと整理計画）

koinoyamai.love のアーカイブ AI 処理の全体像。2026-12-12 時点の棚卸し。
モデル廃止（410）を検知できず minutes-gen が数日回り続けた事故
（2026-12-05〜11、11,689 チャンク処理して items=0、embed で elza 全コア占有）を
受けて、共通クライアント化と設定一元化を段階的に進める。

## 構成要素

| 処理 | 実装 | 駆動 | 主経路 | 予備経路 |
|---|---|---|---|---|
| 配信要約生成 | `scripts/ops/minutes-gen.js` | cron 毎日 09:30 | Cloudflare Workers AI `@cf/google/gemma-4-26b-a4b-it` | Groq `qwen/qwen3.8-27b` |
| 要約の埋め込み同期 | `services/minutes-sync.js` | minutes-gen 後段＋定期同期 | elza llama-server :8082（embeddinggemma-2）→ Pi ベクトルDB | – |
| 通知・イベント埋め込み同期 | `services/vector-sync.js` | 定期 | 同上 | – |
| 埋め込み生成 | `services/embeddings.js` | 呼び出し側 | `EMBEDDING_ENDPOINT`（:8082） | – |
| ベクトルDB | `services/vectordb.js` | – | Pi simple バックエンド（`VECTOR_DB_BACKEND=simple`） | qdrant 切替可 |
| ハイブリッド検索 | `services/hybrid-search.js` | API/MCP | nassy 全文検索 × ベクトル検索（RRF） | – |
| 回答生成（まいAI） | `routes/rag.js` | `/api/ask` 等 | Gemini `gemini-3.5-flash-lite` | R18 モードは `MINUTES_*` 流用（後述） |
| ツイート解析 | `src/scrapers/gemma-analyzer.js` | twitter.js 等 | Gemini `gemini-3.5-flash-lite` | Groq `qwen/qwen3.8-27b`（429 時のみ） |
| 使用量記録 | `services/ai-quota.js` | 全呼び出し | `tmp/ai_quota_state.json` | – |
| 字幕・全文検索 | nassy `archive.db` + api.py | nassy 側 | FTS5 trigram | – |

## 設定の所在（現状）

モデル名・接続先の「正」が混在しているのが現状の散らかり。

| 設定 | 所在 | 備考 |
|---|---|---|
| `MINUTES_API_URL` / `MINUTES_API_KEY` / `MINUTES_MODEL` | 本番 `.env` | コード既定値は Gemini 向けで実態と不一致 |
| `RAG_CHAT_PROVIDER` / `RAG_CHAT_MODEL` / `RAG_CHAT_ENDPOINT` | 本番 `.env` | コード既定値は ollama / ローカル Gemma |
| `EMBEDDING_ENDPOINT` / `EMBEDDING_MODEL` / `EMBEDDING_DIM` | 本番 `.env` | コード既定値は multilingual-e5-small / 384 次元（実態は embeddinggemma-2 / 768） |
| `TWITTER_AI_MODEL` 等 | コード既定値（`.env` 未設定） | `gemini-3.5-flash-lite` の既定値が3箇所に重複 |
| `VECTOR_DB_*` | 本番 `.env` | – |
| `GEMINI_API_KEY` / `GROQ_API_KEY` | 本番 `.env` | 複数処理で共用 |

## 既知の結合・不整合

- **rag.js R18 モードが `MINUTES_*` を流用**している（変数名は `GROQ_CHAT_*` だが
  実体は Cloudflare）。要約モデルの変更が R18 チャットのモデルも黙って変える。
  2026-12-11 のモデル差し替えで実際に発生した。
- rag.js はストリーム／非ストリームでプロバイダ分岐コードが二重化している。
- gemma-analyzer は名前と実態がずれている（中身は Gemini API）。
  予備切替は 429 のみで、モデル廃止（410）はリトライ後に失敗する。
- embeddings.js のコメントと既定値が旧構成（e5 系・:8081 回答用サーバ）前提。
  接頭辞（`query: ` / `passage: `）が embeddinggemma に対して適切か未検証。
- 障害時の振る舞いが処理ごとに違う。設定エラー判定と経路固定があるのは
  minutes-gen のみ（PR #260）。

## 共通クライアント（services/ai-client.js）

OpenAI 互換 chat completions の呼び出しを一元化する。担うのは:

- エラー分類: `fatalConfig`（401/403/404/410）/ `dailyExhausted`（日次枠枯渇）/
  `rateLimit`（429）/ `transient`（408/5xx/ネットワーク）/ `clientError`（その他 4xx）
- 経路（主／予備）の切替と、同一経路内のリトライ（retry-after 尊重）
- ai-quota 記録
- 経路固有パラメータ（例: gemma-4 の思考オフ `chat_template_kwargs`）

予算管理（neurons 残量・ペース制御・経路固定）と出力後処理
（`<think>` 除去・JSON パース）は呼び出し側の責務として残す。

## 移行計画

1. 本書＋ ai-client.js 新設＋回帰テスト [42]（呼び出し側は未変更）
2. gemma-analyzer を移行（予備切替条件が 429 のみ → 設定エラーでも切替に広がる）
3. rag.js を移行（R18 用設定を `MINUTES_*` から分離、二重化解消）
4. minutes-gen を移行（neurons 管理・ペース・経路固定は呼び出し側に維持）
5. 設定・命名・古いコメントの整理（既定値を実態に合わせる）

各段は独立 PR とし、マージと本番デプロイを確認してから次へ進む。
