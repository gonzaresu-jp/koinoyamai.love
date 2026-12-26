# AI 処理パイプライン（棚卸しと整理計画）

koinoyamai.love のアーカイブ AI 処理の全体像。2026-12-12 棚卸し、共通クライアント化は同日完了。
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
| 回答生成（まいAI） | `routes/rag.js` | `/api/ask` 等 | Gemini `gemini-3.5-flash-lite` | R18 モードは `RAG_R18_*`（未設定時 `MINUTES_*` 流用） |
| ツイート解析 | `src/scrapers/tweet-analyzer.js` | twitter.js 等 | Gemini `gemini-3.5-flash-lite` | Groq `qwen/qwen3.8-27b` |
| Wiki 更新提案（Draft PR） | `scripts/ops/wiki-update.js` / `wiki-update-pr.sh` | cron 週次（任意）・手動 | Gemini `gemini-3.5-flash-lite`（`WIKI_AI_*` 上書き可） | Cloudflare / Groq |
| 使用量記録 | `services/ai-quota.js` | 全呼び出し | `tmp/ai_quota_state.json` | – |
| 字幕・全文検索 | nassy `archive.db` + api.py | nassy 側 | FTS5 trigram | – |

## 設定の所在

| 設定 | 所在 | 備考 |
|---|---|---|
| `MINUTES_API_URL` / `MINUTES_API_KEY` / `MINUTES_MODEL` | 本番 `.env` | 要約生成の主経路（Cloudflare）。コード既定値は Gemini フォールバック |
| `RAG_CHAT_PROVIDER` / `RAG_CHAT_MODEL` / `RAG_CHAT_ENDPOINT` | 本番 `.env` | 回答生成。コード既定値は ollama / ローカル Gemma フォールバック |
| `RAG_R18_ENDPOINT` / `RAG_R18_API_KEY` / `RAG_R18_MODEL` | 未設定（`MINUTES_*` 流用中） | R18 専用に分離したい場合はここへ設定する |
| `EMBEDDING_ENDPOINT` / `EMBEDDING_MODEL` / `EMBEDDING_DIM` / 接頭辞 | 本番 `.env` | コード既定値も本番構成（embeddinggemma-2 / 768）に一致 |
| `TWITTER_AI_MODEL` 等 | コード既定値（`.env` 未設定） | `gemini-3.5-flash-lite` |
| `VECTOR_DB_*` | 本番 `.env` | – |
| `GEMINI_API_KEY` / `GROQ_API_KEY` | 本番 `.env` | 複数処理で共用 |

## 既知の残件

- R18 回答生成はまだ `MINUTES_*` 流用（専用設定 `RAG_R18_*` は用意済み・未設定）。
  要約モデルを変更すると R18 モデルも追随する点は残っている。
- ツイート解析のログは旧名の `logs/gemma.log` のまま（過去ログ解析との連続性のため）。

## 共通クライアント（services/ai-client.js）

OpenAI 互換 chat completions の呼び出しを一元化する。担うのは:

- エラー分類: `fatalConfig`（401/403/404/410）/ `dailyExhausted`（日次枠枯渇）/
  `rateLimit`（429）/ `transient`（408/5xx/ネットワーク）/ `clientError`（その他 4xx）
- 経路（主／予備）の切替と、同一経路内のリトライ（retry-after 尊重）
- ai-quota 記録
- 経路固有パラメータ（例: gemma-4 の思考オフ `chat_template_kwargs`）

予算管理（neurons 残量・ペース制御・経路固定）と出力後処理
（`<think>` 除去・JSON パース）は呼び出し側の責務として残す。

## 移行計画（2026-12-12 完了）

1. 本書＋ ai-client.js 新設＋回帰テスト [42]（PR #262）
2. tweet-analyzer（旧 gemma-analyzer）を移行（PR #263）
3. rag.js を移行（R18 設定分離・二重化解消）（PR #264）
4. minutes-gen を移行（neurons 管理・ペース・経路固定は呼び出し側に維持）（PR #265）
5. 設定・命名・古いコメントの整理（本 PR）
