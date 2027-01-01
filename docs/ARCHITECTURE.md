# アーキテクチャ早見表（ARCHITECTURE.md）

このファイルは「**エージェント／新規参加者が1ファイルで全体像と"どこを見るか"を掴む**」ための入口です。
運用の安全規則・禁止事項は `AGENTS.md`、個別機能の詳細は各 `docs/*.md` を参照してください。

- 対象: **サーバ(Node.js) + webui** を中心（Android/WinUI/nassy は概要のみ）
- 深さ: 概要マップ + file→役割索引（行番号は最小限。実装の真実は各ファイル）
- 更新: 手動（構成を変えたら本ファイルも更新する）

> 迷ったら: 「§4 file→役割」で目的のファイルを引き、無ければ `grep`。運用手順は `AGENTS.md`。

---

## 1. システム概要

まいちゃん（VTuber「恋乃夜まい」）関連の**配信・投稿を検知して Web Push / FCM / SSE で通知**するサービス。
加えて、Twitter 予定の自動抽出、YouTube アーカイブ（字幕・チャプター・全文検索）、RAG チャット、管理画面を提供する。

登場人物（プロセス）:

| 役割 | 実行ファイル | 説明 |
|---|---|---|
| API サーバ | `server.js` | Web UI/API。ルーター登録・認証・SSE・レート制限の本体 |
| ワーカー | `main.js` | 各プラットフォーム監視（スクレイパー）と通知発火。`/api/notify` も内包 |
| Discord Bot | `discord-bot.js` | 監視・アラート・Discord 通知 |
| フロント | `webui/` | 静的 HTML（render-pages が PHP 部品から生成。実行時ページを含む）+ 静的 JS（nginx 直配信） |
| 外部 | nassy 192.168.1.70 | 配信後の動画DL→字幕→チャプター生成（`AGENTS.md §8`） |

---

## 2. プロセス・ポート（重要）

| プロセス | PORT | bind | 実行パス | 備考 |
|---|---|---|---|---|
| `mai-push-api`（本番） | 8080 | 127.0.0.1 | `/var/www/html/koinoyamai.love/server.js` | nginx/cloudflared 経由 |
| `mai-push-api-test`（staging） | 8081 | 127.0.0.1 | `/home/yuzuki/koinoyamai.love-test/server.js` | `NODE_ENV=development`・`DISABLE_NOTIFICATIONS=1` |
| `mai-push-worker`（本番） | 3002 | 127.0.0.1 | `/var/www/html/koinoyamai.love/main.js` | スクレイパー本体 |
| `mai-push-worker-test` | 3003 | 127.0.0.1 | `/home/yuzuki/koinoyamai.love-test/main.js` | 手動起動運用 |
| YouTube Webhook | 3001 | 0.0.0.0 | `src/scrapers/youtube.js startWebhook` | PubSubHubbub。外部フックのため唯一 0.0.0.0 |
| `discord-bot` | – | – | `/var/www/html/koinoyamai.love/discord-bot.js` | |
| `php8.3-fpm` | – | unix socket | `/etc/php/8.3/fpm/php-fpm.conf` | **2026-11-29 停止・disable 済み**（脱 PHP 完了。全公開ページは静的配信で、php-fpm に届く経路は無い。`AGENTS.md §5.1`） |

- 定義は `ecosystem.config.js`。**Node は v24.22.1 に統一**し、全プロセスで `interpreter` を明示指定する
  （既定 node = nvm alias に依存すると版が混在する／cron の `PATH` は `/usr/bin/node`=v18 を掴む）。`AGENTS.md §5` 参照。
- **`curl localhost:8081` は staging**。本番検証と誤認しないこと（`AGENTS.md §1`）。検証前に `bash scripts/deploy/assert-port.sh prod|staging`。

---

## 3. 主要データフロー

### 3.1 通知（配信検知 → push）
```
スクレイパー(main.js が起動: youtube/twitter/twitcasting/fanbox/bilibili/… )
  → 変化を検知し payload 生成
  → POST {NOTIFY_API_URL}=/api/notify  （src/core/notify-sign.js で HMAC v2 署名 + token + timestamp）
  → routes/notify.js
      ├─ notifications に INSERT（履歴）
      ├─ services/notification.js: web push（VAPID）+ FCM（Android）
      ├─ services/sse.js: history-updated を SSE 配信
      └─ services/history.js: history.json を更新
```
- 認証: ヘッダ `x-notify-token` + `x-notify-hmac` + `x-notify-timestamp`。**生ボディ**に署名（`AGENTS.md §3`）。
- `DISABLE_NOTIFICATIONS=1` の環境では実 push せず履歴のみ（staging の既定）。
- ワーカー内 `main.js` の `/api/notify` は **fail-closed（トークン未設定時 503）**。

### 3.2 スクレイパー（`main.js` が起動）
- 各モジュールは `init(notifyConfig)` を受け取り、検知時に `/api/notify` へ送る。
- YouTube は Webhook(3001) + RSS ポーリング + 終了検知。Twitter/TwitCasting は `startWatcher`。Bilibili は live/dynamic。Fanbox/Twitch/ytcommunity/gipt も `main.js` から起動。
- **Webhook（PubSubHubbub）のcallback は公開 URL + トークン**（`https://koinoyamai.love/youtube-webhook?token=...`）。
  hub はインターネットから callback に到達できないと検証に失敗し、購読が 409 になる
  （tailnet 専用 URL だと 18 日間 webhook が死んでいた。`AGENTS.md §7.4`）。
- **検知経路の状態は `scraper-status` へ報告する**（2026-10-21 追加）
  - `youtube_detection` … RSS フォールバックスキャンの結果
    （RSS / Data API プレイリスト代替の両方が失敗したら `error`）
  - `youtube_webhook` … PubSubHubbub の購読状態
  - 報告は `POST /api/internal/scraper-status`（`x-notify-token`）で、管理画面と
    `GET /api/scraper-status` から確認できる
  - 検知経路が両方失敗したまま続いたら（3スキャン=15分）Discord へアラートを飛ばす
  - 判定ロジックは `src/core/youtube-feed.js` の `decideDetectionState`（純粋関数・回帰テスト済み）
  - 検知状態の `status` は `success` / `degraded`（一部チャンネルのみ両方失敗）/ `error`（全滅）
  - `fetchRssVideoIds` / `fetchPlaylistVideoIds` は **取得成功=配列 / 失敗=null** を返す
    （空フィードは成功。`null` は「両方とも取得できない」判定に使う）
- **RSS ポーリング（`runRssFallbackScan`）は PubSubHubbub の冗長化**（5分間隔）。
  YouTube 側の RSS エンドポイントは**一時的に 404 を返す**ことが観測される（同一 URL が直後に 200 になる =
  YouTube 側の不安定。IP ブロックではない。2026-10-20 実測）ため、
  (1) 取得は3回リトライ、(2) 失敗時は **Data API のアップロードプレイリスト**
  （channelId の先頭 "UC" を "UU" に置換したID / 1チャンネル 1 unit）へ切替、
  (3) エラーログは同一チャンネル10分に1回へ抑制。代替ソースは RSS と同一の動画IDを返す（実測 15/15 一致）。
  同じ RSS 取得は `weekly/youtube.js`（API プロセスの週間スケジュール更新）にもあり、そちらも
  リトライと連発抑制を入れてある。共通ロジックは `src/core/youtube-feed.js`（副作用なし）。
- 検知後、`src/scrapers/youtube.js sendInternalUrl()` が **nassy(192.168.1.70:1700)** へ動画DL→字幕→チャプターを依頼（`AGENTS.md §8`）。

### 3.3 週間スケジュール / 予定抽出
- `weekly/` がプラットフォーム（youtube/twitch/twitcasting）を取得し `updateSchedule()` で `events` を upsert。
  **駆動は API プロセス（`server.js`）が5分周期**で行う（`main.js` は `weekly/` を require しない）。
- Twitter 解析（`src/scrapers/tweet-analyzer.js` → `src/scrapers/twitter.js`）が配信告知から予定を抽出し `routes/user-schedules.js` 経由で登録。詳細は `docs/SCHEDULE-FEATURES.md`。

### 3.4 アーカイブ / RAG
- アーカイブ本体は **nassy の `api.py`（8766）**。`routes/archive.js` / `routes/admin-archive.js` は上流プロキシ（サーキットブレーカー付き）。仕様は `docs/ARCHIVE-ADMIN-SPEC.md`。
- 一覧・統計・流行語は `services/archive-snapshot.js` が `webui/archive-snapshot.json` へ定期／イベント同期し、通知統計は `services/notification-stats.js` が `webui/notification-stats.json` へ事前生成する（フロント・PHP SSR・API ともスナップショット優先、全文検索や未生成時のみ DB / nassy へフォールバック）。
- RAG: `routes/rag.js` が `services/embeddings.js` + `services/vectordb.js`（`VECTOR_DB_BACKEND`）で検索し回答生成。`/api/ask`（公開）・`/api/admin/ask`（管理）。`AGENTS.md §9` 参照。

---

## 4. file → 役割索引

### 4.1 ルート（エントリポイントのみ）
| ファイル | 役割 |
|---|---|
| `server.js` | API 本体。static/CSRF/SSE/レート制限/ルーター登録/health。`127.0.0.1` bind |
| `main.js` | ワーカー。スクレイパー起動・`/api/notify`(fail-closed)・Webhook(3001)・cron・StartGuard |
| `discord-bot.js` | Discord Bot 本体（pm2 `discord-bot` のエントリ） |
| `ecosystem.config.js` | pm2 定義（prod/staging の全プロセスと env）。`script:` は上記エントリを指す |
| `build.mjs` | webui の esbuild バンドル（ルートJSとは無関係） |

> ルート直下は**エントリとビルドのみ**。スクレイパー・共有コアは `src/` 配下（2026-10-19 移動）。

### 4.1b `src/`（スクレイパー・共有コア）
**`src/scrapers/`**（`main.js` が起動する監視モジュール。**出力形状は平台ごとに異なる**:
`init(notifyConfig)` を持つのは youtube / gipt / ytcommunity の3つ、
twitter・twitcasting は `{check,startWatcher}`、twitch は `startTwitchPolling`、
fanbox は `startPolling`、bilibili-live は `startBilibiliWatcher`。
`tweet-analyzer` は main.js ではなく twitter.js / events.js / schedule-drift-monitor.js から使う）
| ファイル | 役割 |
|---|---|
| `youtube.js` | YouTube 監視。`startPolling/startWebhook/init/…`。nassy 依頼(`sendInternalUrl`) |
| `twitter.js` | Twitter 監視。`check/startWatcher`。予定解析連携 |
| `twitcasting.js` | TwitCasting 監視。`startWatcher/checkLiveStatus/sendNotify/syncEventToSchedule` |
| `fanbox.js` | Fanbox 投稿監視。`startPolling/checkFanboxPosts` |
| `twitch.js` | Twitch ポーリング。`startTwitchPolling` |
| `bilibili-live.js` / `bilibili-dynamic.js` | Bilibili 直播/动态 監視 |
| `bilibili-wbi.js` | bilibili WBI 署名（nav から img/sub_key → mixin_key・`w_rid` 付与。-352 時 1 回リトライ。dynamic 専用、live は未使用） |
| `ytcommunity.js` | YouTube コミュニティ投稿監視 |
| `gipt.js` | gipt（チケット等）監視 |
| `twitter-media-saver.js` | Twitter メディア保存（既定の保存先は専用ディスク `/mnt/hs-ssd/twitter-mai`。未マウントのまま保存するとエラーログを出す） |
| `tweet-analyzer.js` | Gemini でツイート解析（予定抽出）。`services/ai-client` 使用。AI 全体像は `docs/AI-PIPELINE.md` |

**`src/core/`**（ルート／他層から共有されるコア）
| ファイル | 役割 |
|---|---|
| `notify-sign.js` | `/api/notify` 用 HMAC v2 署名生成（送信側は必ずこれを使う） |
| `browser.js` | Puppeteer 共有プール（userDataDir キー） |
| `milestone.js` | 記念日通知スケジューラ（`MilestoneScheduler`） |
| `discord-alert.js` | 監視/アラート共通（`attachGlobalCrashHandlers`/`startSystemMonitor`） |
| `schedule-drift-monitor.js` | スケジュール乖離の監視 |
| `user-routes.js` | ユーザー系ルーター束ね（`register(app, db, authLimiter)`） |
| `auth.js` | 認証ヘルパー（`routes/user-*.js`・`routes/android.js` が使用） |
| `youtube-feed.js` | YouTube フィードの純粋ロジック（RSS/プレイリスト解析・プレイリストID導出。ネットワーク・DB 非依存で回帰テストから require できる） |
| `notify-channel.js` | 配信開始通知のチャネル選択（**事前告知を送り済みなら通常チャネル／突然の配信だけアラーム用チャネル**。2026-10-24 追加・`AGENTS.md §10.2`） |

### 4.2 `routes/`（Express ルーター。登録形は3種: `register(app)` / `register(app, db)` / `register(app, db, authLimiter)`）
| ファイル | 主なエンドポイント |
|---|---|
| `notify.js` | `POST /api/notify`, `/api/internal/twitter/analysis`（認証中核） |
| `openapi.js` | `GET /api/openapi.json`（公開読み取り専用 API の OpenAPI 3.1.1 仕様） |
| `admin.js` | `/api/admin/login|logout|verify|notify` |
| `admin-archive.js` | `/api/admin/archive/*`（nassy 管理・編集/削除/要約/スナップショット即時再生成） |
| `admin-honeypot.js` | `GET /api/admin/honeypot`（ハニーポットの可視化。管理専用・集計は `services/honeypot-report.js`） |
| `admin-twitter-stats.js` | `/api/admin/mai-state`, `/api/admin/twitter/stats` |
| `visitor-stats.js` | `POST /api/visit`（各ページの `webui/js/visit-beacon.js` が送る・常に 204）、`GET /api/admin/visitor-stats`（管理専用）。集計は `services/visitor-stats.js`（IP・UA は保存せず、日替わり salt の HMAC でその日のユニークだけ判定。salt と既訪問ハッシュはメモリのみで DB に書かない。/api/visit は 30 回/分/IP・同一 IP の新規ユニークは 1 日 20 まで。国は CF-IPCountry。購読者数は毎時スナップショット）。`VISITOR_STATS_DISABLED=1` で停止 |
| `archive.js` | `/api/archive/*`（videos/search/transcript/chapters/minutes/buzzwords…）, `POST /api/internal/archive/refresh` |
| `ai-usage.js` | `/api/ai-usage` |
| `android.js` | `/api/android/register|send-test|settings` |
| `events.js` | `/api/events*`, `/api/admin/events*`, `/api/admin/weekly-message` |
| `feeds.js` | `GET /api/schedule.ics`（iCalendar）, `GET /api/feed.xml`（通知履歴 RSS 2.0） |
| `shortcut.js` | `GET /api/shortcut`（iOS ショートカット・Siri 向け読み上げ API。認証不要の text/plain で次の配信予定と最新配信を返す。`?q=` でアーカイブのハイブリッド検索結果を読み上げる。予定は events スナップショット→DB・最新配信はアーカイブスナップショット→nassy・検索は `services/hybrid-search.js` と、いずれも既存の取得経路を再利用） |
| `mai-room.js` | `POST /api/mai-room/enter`・`GET /api/mai-room/d/:name`（まいちゃんのお部屋の3Dデータの鍵と、入室ごとに暗号化し直したデータ。本番は公開・同一 IP 10分20回。`NODE_ENV=production` 以外は管理者認証が必要。本体は `services/mai-room-vault.js`。`koinoyamai-web` の `server/` から写す） |
| `history.js` | `/api/history`, `/api/notifications/stats*` |
| `mcp.js` | `POST /api/mcp`（リモート MCP サーバー。ステートレス Streamable HTTP・読み取り専用 5 ツール（YouTube アーカイブ/予定 + メイン X `get_tweets`）、`outputSchema`/`structuredContent`・MCP Apps リソース `ui://koinoyamai/viewer.html` 対応。任意の Bearer API キー: `MCP_API_KEY` または発行済みキー（`api_keys` テーブル・`POST /api/keys` で発行）。未設定・ヘッダーなしは公開維持、誤ったキー提示のみ 401 で拒否） |
| `keys.js` | `POST /api/keys`（MCP 接続用 API キーの発行。ログイン不要・同一 IP 5件/時で超過 429。生キーは発行時のみ応答に載り、DB には SHA-256 ハッシュのみ。実体は `services/api-keys.js`） |
| `rag.js` | `/api/ask`, `/api/search`, `/api/admin/ask`, `/api/admin/chat/*`（TTS含） |
| `scraper-status.js` | `/api/scraper-status`, `/api/internal/scraper-status` |
| `subscriptions.js` | プラットフォーム購読設定、VAPID 公開鍵、テスト送信 |
| `system.js` | `/api/system-info`（公開・リソースのみ） |
| `roadmap.js` | `GET /api/roadmap`（公開・認証不要）。GitHub issue のラベル `roadmap` を 1 時間キャッシュで返す。失敗時は直前の `data/roadmap-cache.json`（Git 管理外）。トークンは `ROADMAP_GITHUB_TOKEN` または `GITHUB_TOKEN`（ブラウザへ出さない）。本体は `services/roadmap.js` |
| `twitter-media.js` | `/api/twitter-media*`（一覧〔`type`・本文 `q`・年月 `month=YYYY-MM`（日本時間）で絞り込み〕・`/months`・`/file/:id` ともにメイン `@koinoya_mai` に厳格限定。保存先に無い画像は X の元画像（twimg.com のみ）へ 302 で転送し、一覧の `available` で表示できるかを返す） |
| `user-auth.js` | `/auth/google|discord`(OAuth), `/auth/token-exchange`, `/auth/logout` |
| `user-profile.js` | `/api/user/me|oshi|notification-settings|devices|link-subscription`。`notification-settings` は GET が `clientId` の端末（自分に紐付くもの）の送信用設定を優先して返し、PUT は送られた項目だけを自分の全 Web 端末に反映する |
| `user-schedules.js` | `/api/user/schedules*` |
| `user-internal.js` | `/api/internal/events/{create,find-duplicate,update}` |
| `user-helpers.js` | 共有ヘルパー（登録なし） |

> **ルートを持つが `routes/` に無いもの**: `lib/webauthn.js`（パスキー, `routes/admin.js` から有効化）
> `POST /api/admin/passkey/register/begin|finish` / `POST /api/admin/passkey/login/begin|finish` /
> `GET /api/admin/passkey/exists|list` / `POST /api/admin/passkey/revoke`

> OAuth は `state` 単発 + `/auth/token-exchange`（60秒単発 code→JWT）。`AGENTS.md §3`。

### 4.3 `services/`（共有ロジック）
| ファイル | 役割 |
|---|---|
| `context.js` | プロセス共有コンテキスト（`app`/`db`/`sseClients`/`fcmMessaging` 等） |
| `database.js` | `initDatabase()`（テーブル定義・マイグレーション） |
| `notification.js` | VAPID/web push/FCM/管理者通知/ハッシュ判定 |
| `sse.js` | SSE 配信（`sendSseEvent`） |
| `history.js` | `history.json` 更新（アトミック書き出し） |
| `atomic-write.js` | JSON ファイルと事前圧縮 `.json.gz` のアトミック書き出し（一時ファイル→rename）と安全な同期読み込み |
| `notification-stats.js` | 通知統計スナップショット（`webui/notification-stats.json`）生成・キャッシュ・日替わり更新 |
| `archive-client.js` | nassy 上流 API 向け共有クライアント（`kind=all` 4 種別並列取得・正規化スライスキャッシュ・ディスク永続化・スナップショット連動無効化・低負荷事前ウォーム・同時実行合流・サーキットブレーカー） |
| `hybrid-search.js` | 全文検索（nassy）× ベクトル検索（pi-vector / llama-embed）RRF 統合サービス（LRU・inflight・意味検索サーキットブレーカー・フォールバック付き） |
| `archive-snapshot.js` | アーカイブ一覧・統計・流行語・バッジ有無スナップショット（`webui/archive-snapshot.json`）同期・絞込/ソート |
| `events-snapshot.js` | 週間・月間スケジュールスナップショット（`webui/events-snapshot.json`）生成・キャッシュ・日替わり更新 |
| `roadmap.js` | 開発予定（`GET /api/roadmap`）。ラベル `roadmap` の issue と管理メンバーのコメント（サニタイズ・返信関係付き）を取得し、open / close・bug・期間・件数上限で分類する。ETag の 304 を使い、失敗時は直前キャッシュやコメント無しへフォールバック |
| `scheduler.js` | 定期タスク（`startPeriodicTasks`） |
| `milestone.js`（`src/core/`・再利用） | 記念日スケジューラ |
| `minutes-sync.js` | 要約(`video_minutes`)→ベクトルDB 同期 |
| `embeddings.js` | 埋め込み生成クライアント |
| `vectordb.js` | ベクトルDBクライアント（バックエンド切替） |
| `vector-sync.js` | SQLite→ベクトルDB 増分同期 |
| `mai-state.js` | 活動傾向の推定（管理「まいAI」タブ） |
| `twitter-stats.js` | ツイート統計 |
| `pressure.js` | 気圧予測（管理表示用） |
| `system-cpu.js` | CPU/リソース計測 |
| `ai-quota.js` | AI 呼び出しのクォータ/使用量 |
| `sqlite-compat.js` | Node v24 標準 `node:sqlite` の `node-sqlite3` 互換ラッパー（コールバック未指定エラーもログ記録で吸収） |
| `api-keys.js` | MCP 接続用 API キーの発行・検証（`api_keys` テーブル。生キーは保存せず SHA-256 ハッシュのみ・`last_used_at` は 1 時間に 1 回更新） |
| `honeypot-report.js` | ハニーポットの集計（`honey.log` → 国/パス/日別/直近イベント。HTTP 非依存＝テスト可能） |
| `geoip.js` | IP → 国/ASN/組織名（Team Cymru の DNS + JSON キャッシュ。mmdb・CLI・外部 HTTP API 不要） |

### 4.4 `lib/`・`weekly/`
| ファイル | 役割 |
|---|---|
| `lib/admin.js` | 管理者認証（`requireAuth`/`isAdminRequest`/tailnet 自動認証）。`@ts-check` 導入済み |
| `lib/validate.js` | 外部入力の境界バリデーション（依存ゼロ・fail-closed）。**認証の後に使う**（`AGENTS.md §11`） |
| `lib/push-endpoint-guard.js` | push エンドポイントの**送信前 DNS 解決検証**（DNS rebinding 対策・`AGENTS.md §11`）。解決先が内部 IP なら送信しない |
| `lib/webauthn.js` | パスキー(WebAuthn)ログイン。**`/admin` 外に配置**（ソース露出防止） |
| `weekly/index.js` | `updateSchedule`/`upsertEvent` |
| `weekly/{youtube,twitch,twitcasting}.js` | プラットフォーム別 予定取得 |

### 4.5 `webui/`（フロント）
- `mcp-app/`: MCP Apps リッチ UI ソース（`viewer.html`/`viewer.css`/`viewer.mjs`、`build.mjs` で `webui/dist/mcp-app-viewer.html` へ単一バンドル）
| 対象 | 役割 |
|---|---|
| `head.php` / `header.php` / `footer.php` | 共通テンプレート（`header.php` に JST 表示・認証 JS） |
| `updatelogs.json` | 更新履歴のデータ（新しい順）。`pages/logs.html` → `logs.html`（コード成長グラフ付き）とフッターの「Last updated」の元。形式は `AGENTS.md §12` |
| `pages/wiki-data.json` | 非公式 Wiki（`pages/wiki.html` → `wiki.html`）の構造化データ（最終更新日・登録者数・アーカイブ統計・配信タグ・経歴・出典）。`scripts/ops/wiki-update.js` が決定論的データ＋検証済み AI 抽出で追記提案し、`scripts/ops/wiki-update-pr.sh` が Draft PR で留める（自動マージなし） |
| `pages/*.html` → `*.html` | **静的ページの元ファイルと生成物（脱 PHP 移行中）**。下の「静的ページ生成」を参照。**静的化済み（.php は削除済み）**: info（案内）/ future（将来。本文は `GET /api/roadmap`。GitHub の `roadmap` ラベル）/ status（稼働状況。`/api/system-info` 利用）/ test（通知テスト）/ twitter-media（Twitter メディア）/ wave（「揺れるまいちゃん」PixiJS）/ guide（使い方・FAQ）/ wiki / logs（更新履歴。データは `updatelogs.json`）/ download（アプリ配布。Android の版・更新内容・サイズは `dl/android.json`、Windows は Microsoft Store 配布で版表示のみ csproj 由来。リリース時に `sizeBytes` も更新して `npm run build`。`docs/agents/10-apps.md`）/ privacy（プライバシーポリシー。取得情報・利用目的・外部送信先・Cookie・削除方法）。**実行時ページ**（下記）: index（トップ）/ archive（配信アーカイブ）。**PHP のまま残っているもの**: 共通部品（`header.php` / `footer.php` は render-pages が部品として読む）。**編集は `pages/` 側**（生成物は直接編集しない） |
| `pages/recap.html` → `recap.html` | **1 年のまとめ**（`/recap/` と `/recap/<年>/`。nginx は同じ `recap.html` を返し、年は `js/recap.js` が URL から読む）。データは `GET /api/recap/<年>`（`services/year-recap.js`。アーカイブのスナップショット＋通知の記録＋流行語＋通知を受け取っている端末数）。その年の間は 10 分キャッシュで毎回最新、年が明けたら `final: true` で確定。年ごとの作業は不要。「画像で保存」は Canvas で 1080×1350 の PNG を描く（外部ライブラリなし） |
| `_domain.php` | ドメインの単一ソース（`Host` / `X-Forwarded-Proto` から導出する `$domain`） |
| `js/auth-settings-bridge.js` | ログイン中の通知設定をアカウントと同期（`js/main.js` から import し全ページで動く）。変えた項目だけを送り、届かなかった分は localStorage `accountSettingsPending` に最長 1 日残して送り直す（アカウントごと。ログアウト・切り替えで捨てる）。設定の読み書きは `settingsService.js` の `withSettingsLock`（Web Locks でタブ間も排他）の中で行う |
| `ios-helper.js` | iOS の PWA 判定と「ホーム画面に追加」案内。**`window.iosHelper` として公開**し、`js/main.js` が通知トグル時に参照（未参照だと iPhone で登録が無言失敗する） |
| `admin.html` / `chat.html` / `compare.html` | 管理/チャット/比較の各画面 |
| `js/` | 画面別 JS。`index-*`, `admin-*`, `wave-*`, `header-auth.js`, `header-jst.js`, `header-app-info.js`, `pushService.js`, `palette.js` 等 |
| `css/`, `style.css`, `sp.css` | スタイル。`css/header.css` は非 minify で `?v=filemtime` 読込 |
| `data/` / `dl/` / `dist/` / `fontawesome-free-*` | データ・配布物・生成物 |
| `service-worker.js` | 実SW（PWA・push 受信。v3.76）。通知タップでは、`NAVIGATE_PING` に応えたタブ（`main.js` が動いているページ）だけを遷移させ、無ければ新しいタブで開く |
| `firebase-messaging-sw.js` | FCM バックグラウンド通知用SW（サイトルート `/firebase-messaging-sw.js` に置く）。**現在 apps 側は `/service-worker.js` を登録しており、この SW は未登録・未使用**（2026-10-20 追跡漏れの発見時に git 追跡対象へ） |
| `manifest.json` | PWA manifest |
| `mai-room/` | **まいちゃんのお部屋**（`/mai-room/`。ブラウザで歩ける 3D の部屋。three.js）。別リポジトリ `koinoyamai-web`（非公開）で組み立てた**生成物**なので直接編集しない（写し方と権利は `webui/mai-room/README.md`）。3Dデータの鍵だけ `/api/mai-room/*` から受け取る（まいちゃんのデータは `private/mai-room/`、Git 管理外）。nginx の専用 location も無い（`location` 共通の `index index.html` で配信）。本番 CSP のまま動く。3Dデータ（`models/`）は Git に入れず（`.gitignore`）、サーバーへ直接置く。無いとお部屋は開けない。モデル等のデータは MIT License の対象外。専用の `app.webmanifest`（scope は `/mai-room/`）を持つ |
| `llms.txt` | AI エージェント向け案内板（公開 API・主要ページ一覧。Wiki は仮公開のため除外） |

- **静的ページ生成（脱 PHP、2026-11-29 完了）**: php-fpm を止めるため、PHP ページをビルド時の静的 HTML へ移した。
  全公開ページが静的配信になり、php-fpm は停止・disable 済み（`AGENTS.md §5.1`）。
  - 元ファイルは `webui/pages/<name>.html`（先頭の `<!--page {JSON} -->` に title / description / canonicalPath / extraHead、
    本文、`<!--scripts-->` 以降に </body> 直前のスクリプト）。`scripts/build/render-pages.mjs` が `webui/<name>.html` を生成する
    （`npm run build` に含まれる）。**生成物は直接編集しない**。
  - `<head>` は head.php を JS に移植したもの。ヘッダー / フッターは移行期間中 `header.php` / `footer.php` を読んで
    限られた PHP 構文だけ置換する（PHP ページと共有。想定外の PHP 構文があればビルドが失敗する）。
  - `?v=` は内容ハッシュ。**`header.php` / `footer.php` / `updatelogs.json`/ `style.min.css` / `css/header.css` /
    `dist/main.bundle.min.js` 等を変えたら `npm run build` で生成物も更新してコミットする**。CI の
    `render-pages.mjs --check` が古い生成物を検出する。
  - canonical / OGP のドメインは本番固定（staging でも本番を指す。staging は noindex）。
  - 移行の手順: (1) `pages/` に移して `<name>.php` を生成物を `readfile` する stub にする（nginx 変更なしで切替）→
    (2) nginx の向き先を `.html` にし、`.php` 直リンクを 301 → (3) nginx 反映後に stub を削除。info（2026-12-08 に `/guide/` へ統合）/ future / status /
    test / twitter-media / wave / guide / wiki は (3) まで完了（2026-11-29）。
  - **nginx は静的化済みページを `.html` へ向ける**（`/guide/` 等は `try_files … /<name>.html`、URL が `.php` の
    `/wave.php` `/wiki.php` は完全一致 location で `.html` へ rewrite、`/wiki` `/wiki/` は完全一致で `/wiki.php` へ 301 し配下 `/wiki/*` 静的資産はそのまま配信。本番 1717 と staging）。回帰テスト [21] が
    「静的化済みページを `.php` へ流していない」ことを検査する。**ページを静的化したら nginx の向き先も変える**。
  - 静的化済みページの `.php` 直リンク（`/guide.php` 等。URL 自体が `.php` の wave / wiki は除く）は、完全一致
    location で正規 URL へ **301**（`return 301 /<name>/$is_args$args;`）。これも [21] が検査するので、
    **ページを静的化したら 301 も足す**。
  - `.php` の stub は、nginx の反映（`scripts/nginx/deploy.sh`）を確認してから削除する
    （コードは自動デプロイで先に入り、nginx は手動反映のため。先に消すと `/guide/` が 404 になる）。
  - **実行時ページ（index / archive。2026-11-29〜）**: 初期表示に最新データ（`history.json` の通知 6 件 /
    `archive-snapshot.json` の直近 12 件と JSON-LD）を埋め込むページ。元ファイルの meta に `"runtime": "history" | "archive"`。
    - **Node（`services/runtime-pages.js`）が JSON を書いた直後に `webui/index.html` / `webui/archive.html` を書き出す**
      （`services/history.js` / `services/archive-snapshot.js` から呼ぶ。`server.js` が `start()` を呼び、起動時にも 1 回。
      一時ファイル → rename）。**`start()` を呼んだプロセスだけが書く**（require しただけのプロセス — 回帰テストの基盤など — は
      書かない）。組み立てに失敗したら古い `*.html` を消して控え（fallback）に落ちる。
      これらは **git 管理外**（`.gitignore`）。回帰テストは `RUNTIME_PAGES_DIR` で一時ディレクトリに書く（[22]）。
    - ページごとの最後の書き出し結果は **`/api/health` の `runtimePages`** に出る（`"ok"` / `"error: …"` / `"pending"`）。
      失敗時は console.error にも残る。
    - **コードをこの仕組みより前に戻すときは nginx の向き先も一緒に戻す**（auto-deploy の rollback でも同じ）。
      git 管理外の `webui/index.html`・`archive.html` はコードを戻しても残るため、nginx を戻さないと古いページを出し続ける。
      再起動を伴わない手動反映では `webui/pages/` 側の変更は次のデータ更新まで反映されない
      （auto-deploy は毎回 API を再起動するので問題ない）。
    - ビルド（`npm run build`）は**データ無しの控え** `webui/index.fallback.html` / `webui/archive.fallback.html` を作り、追跡する。
    - nginx は `try_files /<name>.html /<name>.fallback.html =404`（Node がまだ書いていなくても控えで表示できる）。
      `/index.php` / `/archive.php` は 301。それ以外の `.php$`（部品への直接アクセス）は **404**。
      テンプレートに fastcgi 参照はもう無い（php-fpm 停止・`AGENTS.md §5.1`）。
    - archive のカテゴリ・検索語での絞り込みは JS（`archive.js`）が行う。検索語付き URL の `noindex` は
      JS に加えて **nginx も `?q=` 付きに X-Robots-Tag を出す**（canonical は常に `/archive/`）。
- 管理画面の「ハニーポット」タブは `webui/js/admin-honeypot.js`（`GET /api/admin/honeypot` を描画）。
- 管理画面の「訪問者統計」タブは `webui/js/admin-visitors.js`（`GET /api/admin/visitor-stats` を SVG の推移グラフと内訳で描画）。
  攻撃元の IP・UA・国を扱うため**管理画面専用**（`AGENTS.md §5.3`）。
- **CSP は `script-src 'self'`**（nginx `scripts/nginx/templates/mai-test.conf.tmpl` 等）。インライン JS 不可 → 新規 JS は `/js/*.js` に置く。
- 公開 HTML の反映は `bash scripts/deploy/verify-deploy.sh webui/<file>` でバイト比較（`open_file_cache` 切詰め検出、`AGENTS.md §6.1`）。同スクリプトは配信ファイルが other 読み取り可か（php-fpm から読めるか）も検査する。
- **PHP 実行時ハードニング（`AGENTS.md §5.1`）**: `disable_functions` / `open_basedir` / `ffi.enable=preload` /
  `enable_post_data_reading=Off`（multipart パーサ無効）が php-fpm に設定されている。
  そのため **`webui/*.php` は POST を読まない**（`$_POST`/`$_FILES` 0 件）ので、
  POST を受けたい処理は Node API 側（`:8080`）に置く。**mbstring は未導入**のため `mb_*` は使わず
  代替関数を自前で書く（唯一の利用者だった subtitle-compare と `_mb.php` は 2026-11-29 に退役）。前提条件は回帰テスト [10] が固定する。

### 4.5b 旅先ディスプレイ（`/display/`）

- **https://koinoyamai.love/display/** = サンフランシスコ旅行中にまいちゃんの予定・通知と
  **現地/日本の時刻**を確認するための静的ページ（Vue ビルド成果物）。
- 実体とビルド元は**別リポジトリ**（private `gonzaresu-jp/smart-display`）。
  成果物は `/var/www/html/smart-display/`（`display.html` + `assets/`）に置き、
  nginx の `location ^~ /display/ { alias ...; index display.html; expires -1; }` で配信する
  （`scripts/nginx/templates/nginx.conf.tmpl` の `/display/` location。旧 `apply-display-location.sh` は退避済み）。
- **同一オリジンで配信する**のが要点: 画面は `/api/...` を絶対パスで叩くため、
  API の CORS 許可オリジン（`server.js` の `allowedCorsOrigins`）を変更する必要がない
  （許可オリジンが限定されているため、別オリジン配信だとブラウザがブロックする）。
- `add_header` を Location に書かず server レベルの CSP 等を継承させている（`AGENTS.md §11`）。
  キャッシュ無効化は `expires -1`（`add_header` を足すと継承が壊れるため）。
- 配置手順は smart-display リポジトリの `scripts/deploy-display.sh`（`--apply` で rsync）。

### 4.6 `scripts/`（運用）
- **`deploy/`**: `deploy-staging.sh`（本番反映は `ops/auto-deploy.sh`。旧 `promote.sh` は 2026-11-27 に退役）/ `verify-deploy.sh`（バイト比較＋権限検査）/ `assert-port.sh` / `check-drift.sh` / `sync-test-db.sh` / `restart.sh` / `migrate-domain-final.sh`（ドメイン最終移行の適用スクリプト・1回限り）/ `npm-deploy.sh`（node_modules 乖離の検出・修正）/ `migrate-node-patch.sh`（Node パッチ版の移行。`--from`/`--to` 指定可。1本ずつ移行し exe とポートを検証・失敗は旧版へ戻す・最後に `pm2 save`）
- **`ops/`**: `regression-test.js`（`npm test`・ランナー）＋ `regression/NN-*.js`（回帰テスト [N] ごとの検査本体。`--only N` で部分実行）/ `health-check.js`（`npm run health`）/ `backup.sh` / `backup-offsite.sh`（nassy の別ディスクへ複製＋sha256 検証。`AGENTS.md §6.8`）/ `healthcheck.sh` / `count-lines.sh` / `check-native.{sh,js}` / `minutes-gen*` / `update-subscribers*` / `security-watch-cron.sh`（脆弱性監視の cron ラッパ・flock・ログは `logs/security-watch-YYYYMMDD.log`）
- **`security/`**: 脆弱性・更新の自動監視（`security-watch.js` = 本体 / `checks.js` = 判定ロジック / `notify.js` = 状態管理・通知）。Node.js / PHP 8.3 / npm 依存 / OS パッケージの 4 系統を日次判定し、新規検出分のみ通知する。`AGENTS.md §5.2` / `docs/SECURITY.md` 参照
- **`security/discord-chunk.js`**: Discord embed の 4,096 文字上限に収める分割（`chunkLines`）と切り詰め（`truncate`）。1 通に詰めて 400 になり通知が丸ごと落ちる事故の防止（2026-10-23）。
- **`security/honeypot-*.{sh,js}`**: ハニーポット（偽物の秘密ファイル）。`honeypot-setup.sh` = 偽物と canary token の生成（`/var/lib/mai-push/honeypot`）/ `honeypot-watch.js` = honey.log 監視と Discord 通知（5 分 cron）。`AGENTS.md §5.3` / `docs/SECURITY.md` 参照
- **`tools/`**: `build-android-apk.sh` / 単発メンテ（`dedupe-media`・`mine-personality`・`twitter-stats`・`whisper-subs`・`render-compare-html`・`fix-notification-platform`）
- **`hooks/`**（pre-push）
- **`nginx/`**: テンプレート生成方式の nginx 設定管理（`templates/` = 本番設定の正本（`.tmpl`）/ `render.sh` = テンプレートから設定一式を生成 / `deploy.sh` = dry-run・配置（バックアップ → 配置 → `nginx -t` → reload、失敗時は自動復旧） / `apply-maintenance.sh` = メンテナンス ON/OFF の状態切替（現役。テンプレートでは代替できない） / `honey-path-pattern.txt` = ハニーポット監視と共有するパターン）。旧 `apply-*` パッチ群は `scripts/archive/nginx-apply/` へ退避済み
- **`php/`**: PHP ランタイムの緊急パッチ適用（`apply-php-security-patch.sh` = dry-run/`--apply`/`--ppa` / `verify-php-security-patch.sh` = 適用結果の検証）と実行時ハードニング（`apply-php-hardening.sh` = `disable_functions`/`open_basedir`/`ffi.enable=preload`/`enable_post_data_reading=Off` を適用・事前チェック付き / `verify-php-hardening.sh` = 実測検証・root 不要）と PPA 依存の解除（`rollback-to-ubuntu-php.sh` = upstream 版 → Ubuntu 公式版へ戻す。changelog で CVE 記載を確認してから降格）。`sudo` 必要・`AGENTS.md §5.1` / `docs/SECURITY.md` 参照
- **`archive/`**（旧スクリプト・参照用。`anomaly-check{,2,3}.js` = 字幕検査の版違い、`minutes-test.js` = 要約生成の単体試験、`nginx-apply/` = 退避した nginx パッチ当てスクリプト群）
> すべて**リポジトリ直下から実行**する前提（root は `dirname/../..` で解決）。cron はフルパスで `scripts/{deploy,ops}/...` を指す。

---

## 5. DB（SQLite）主要テーブル

定義: `services/database.js`（`initDatabase()` がテーブル定義・索引・カラム追加まで行う）。
本番/ staging は別 DB（`DB_FILE_NAME`）。
> 旧 `src/core/migrate.js`（CLI・サンプルデータ投入付き）は 2026-10-20 に削除。
> 主要テーブルは `initDatabase()` が作成する（管理系の `admin_passkeys` / `admin_sessions` だけは
> `lib/webauthn.js` / `lib/admin.js` が作成）。本番 DB にサンプルデータが入る危険も解消。
`notifications` / `subscriptions` / `android_devices` / `scraper_status` / `scheduled_notifications` / `events` / `weekly_messages` / `video_transcripts` / `yearly_buzzwords` / `vector_sync_state` / `video_minutes` / `chat_sessions` / `chat_prefs` / `chat_messages` / `api_keys`（MCP 接続用 API キー。SHA-256 ハッシュのみ・生キー非保存）
管理系: `admin_passkeys` / `admin_sessions` / `twitter_media`
> アーカイブ（動画/字幕/チャプター）の本体 DB は nassy 側（`AGENTS.md §8`, `docs/ARCHIVE-ADMIN-SPEC.md`）。

---

## 6. 設定・認証

- env は環境ごとに別（`AGENTS.md §2,§3`）。テンプレは `.env.example`（公開設定・通知API・OAuth・管理者・DB/実行モード・YouTube・Push・RAG/ベクトルDB・TTS・要約・解析AI・Discord を用途別に列挙）。
  主なキー: `NOTIFY_API_TOKEN` / `NOTIFY_HMAC_SECRET` / `INTERNAL_API_TOKEN` / `ADMIN_USERNAME` / `ADMIN_PASSWORD_HASH` / `JWT_SECRET` / `SESSION_SECRET` / `PUBLIC_URL` / `COOKIE_SECURE` / `TRUST_PROXY`（他に FCM・`DB_FILE_NAME`・`DISABLE_NOTIFICATIONS`・`VECTOR_DB_*`・`TAILNET_ADMIN_SECRET`・`WEBAUTHN_*`・`YOUTUBE_WEBHOOK_TOKEN`・`MCP_API_KEY`（任意・`/api/mcp` 専用 Bearer 認証） 等）。
  実装が実際に読むキーは約140個あるため、任意設定は上記コマンドで全キーを確認すること。
- 通知 API 認証: **token + HMAC v2 + timestamp（±300秒）**。比較は `timingSafeEqual`。
- **FCM（Android push）のサービスアカウント鍵は webroot 外**:
  `FCM_SERVICE_ACCOUNT_PATH=/var/lib/mai-push/secrets/fcm-service-account.json`（mode 600・dir 700）。
  パスが無いと `initFcm()` は **`null` を返して静かにスキップ**し、通知履歴が `android=0` になる
  （2026-10-20〜23 に実際に 3 日間停止した。`docs/SECURITY.md` の「秘密鍵の置き場所」）。
  firebase-admin v14 はモジュラー API のみ（`AGENTS.md §5`）。
- 管理画面: 正規は **Tailnet（`elza.poitou-mora.ts.net`）で自動認証**。公開ドメインの `/admin*` は ts.net へ 302、`/api/admin` は 403（`AGENTS.md §7.3`）。
- TZ は `Asia/Tokyo` 固定（`server.js`/`main.js` 冒頭）。
- ハニーポット可視化の任意 env（未設定で既定値）: `HONEY_LOG_PATH` / `HONEY_CANARY_STATE` /
  `GEOIP_CACHE_FILE` / `GEOIP_TIMEOUT_MS` / `GEOIP_BUDGET_MS`（`AGENTS.md §5.3`）。

---

## 7. 「やりたいこと → 読むファイル」索引

| やりたいこと | 最初に見る場所 |
|---|---|
| 通知の発火/抑制を変える | `routes/notify.js`, `services/notification.js`, `main.js`(notifyConfig) |
| 通知の署名/認証 | `src/core/notify-sign.js`, `routes/notify.js`, `AGENTS.md §3` |
| 新プラットフォーム監視を足す | `main.js`（起動部）+ 新規 `src/scrapers/<platform>.js`（`init(notifyConfig)` 実装） |
| YouTube 監視/Webhook | `src/scrapers/youtube.js`（`startPolling`/`startWebhook`/`init`） |
| 予定抽出（Twitter解析） | `src/scrapers/tweet-analyzer.js`, `src/scrapers/twitter.js`, `routes/user-schedules.js`, `docs/SCHEDULE-FEATURES.md` |
| 週間スケジュール | `weekly/`, `events` テーブル, `routes/events.js` |
| アーカイブ API | `routes/archive.js`, `routes/admin-archive.js`, `docs/ARCHIVE-ADMIN-SPEC.md` |
| RAG/チャット/TTS | `routes/rag.js`, `services/embeddings.js`, `services/vectordb.js`, `AGENTS.md §9` |
| 管理画面/認証 | `routes/admin.js`, `lib/admin.js`, `lib/webauthn.js`, `webui/admin.html` |
| ユーザー/購読/デバイス | `src/core/user-routes.js`, `routes/user-*.js`, `routes/subscriptions.js`, `routes/android.js` |
| フロント UI | `webui/*.php`, `webui/js/`, `webui/css/` |
| 不具合報告 Worker | `workers/report/`（Cloudflare Workers・`koinoyamai.love/report*` で Turnstile＋Discord/GitHub Issues 送信） |
| DB スキーマ | `services/database.js`（`initDatabase()` がテーブル・索引・カラム追加まで担う） |
| デプロイ/検証/回帰 | `scripts/*`, `AGENTS.md §4・§6・§7`, `docs/DEVELOPMENT-WORKFLOW.md` |
| ハニーポット（偽物ファイル・可視化） | `scripts/security/honeypot-*.js`, `scripts/nginx/templates/nginx.conf.tmpl`（ハニー location）, `services/honeypot-report.js`, `services/geoip.js`, `routes/admin-honeypot.js`, `AGENTS.md §5.3` |
| セキュリティ | `docs/SECURITY.md`, `AGENTS.md §2-3,§7.2-7.3` |

---

## 8. 落とし穴（必読・抜粋）

- ポート位相: **8080=本番 / 8081=staging**。取り違え事故あり（`AGENTS.md §1`）。
- **本番(8080)への `POST /api/notify` は実ユーザーに届く**。動作確認は staging(8081) のみ（`§2`）。
- `.env` 重複キーは先頭勝ちで無効化される。環境ごとに別値（`§3`）。
- nassy の DL 後処理は **systemd 管理**。手動 `python download.py` 禁止（`§8`）。
- webui は **CSP `script-src 'self'`**（インライン JS 不可）＋ `open_file_cache` 切詰め注意（`§6.1`）。
- アプリ（Android/WinUI）は別ツリー。WinUI は**ネットワークドライブから起動しない**（`§10`）。

---

## 9. 関連ドキュメント

- `AGENTS.md` … 運用手順・安全規則（最初に読む）
- `docs/SECURITY.md` … セキュリティ現状・ハードニング履歴
- `docs/DEVELOPMENT-WORKFLOW.md` … staging/prod デプロイフロー
- `docs/SCHEDULE-FEATURES.md` … 予定抽出・スケジュール機能の詳細
- `docs/ARCHIVE-ADMIN-SPEC.md` … アーカイブ API 仕様
- `docs/MIGRATION-PLAN.md` … `/srv/mai-push` 移設計画（未実施）
- `README.md` … エンドユーザー向け（通知受け取り設定）
- アプリ: `mai_notification/`（Android）, `Windows/`（WinUI）

---

最終更新: 2026-10-19（初版・サーバ+webui中心）
