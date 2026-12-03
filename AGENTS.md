# AGENTS.md — AIエージェント向け 運用安全規則（koinoyamai.love）

このリポジトリで作業する AI / エージェントは**必ず本ファイルを読むこと**。
過去に複数回の重大事故が確認されている（2026-09-21〜22。記録は `docs/agents/INCIDENTS.md`）。

> コード全体像・「どこに何があるか」は **`docs/ARCHITECTURE.md`**（アーキテクチャ早見表）に集約。
> 実装を探す前にまずこれを読む。構成を変えたら同ファイルも更新する。

## 0. このファイルの構成（索引）

本ファイルには**毎回の作業で必ず守る最小ルール**だけを置く。詳細や手順は `docs/` 配下に分割する。
**§番号は固定**し、コードやドキュメントからは「AGENTS.md §N」で参照する（分割・移動しても番号は変えない）。
**該当領域を触る前に、対応するファイルを必ず読む。**

| § | 内容 | 場所 |
|---|---|---|
| §1 | 実行環境・ターゲット（本番 8080 / staging 8081 の取り違え防止・StartGuard） | 本ファイル |
| §2 | 操作の 3 段区分（常にやる / 確認してからやる / 絶対にやらない） | 本ファイル |
| §3 | 秘密情報と認証（HMAC v2） | 本ファイル / `docs/SECURITY.md` |
| §4 | 検証の作法 | 本ファイル |
| §5, 5.1〜5.3 | 依存関係・Node.js・PHP ランタイム・security-watch・ハニーポット | [`docs/agents/05-dependencies.md`](docs/agents/05-dependencies.md) |
| §6, 6.1〜6.8 | 自動化スクリプト（verify-deploy・assert-port・pre-push・ドリフト検出・cron・バックアップ） | [`docs/agents/06-automation.md`](docs/agents/06-automation.md) |
| §7, 7.1〜7.5 | 反映記録・loopback bind・admin は Tailnet 専用・YouTube Webhook・旅先ディスプレイ | [`docs/agents/07-network-and-routes.md`](docs/agents/07-network-and-routes.md) |
| §8 | nassy 側パイプライン | [`docs/agents/08-nassy.md`](docs/agents/08-nassy.md) |
| §9 | RAG / 埋め込み / TTS メモ | [`docs/agents/09-rag-tts-notes.md`](docs/agents/09-rag-tts-notes.md) |
| §10, 10.1, 10.2 | Windows / Android アプリ（リリース手順・配信開始アラーム） | [`docs/agents/10-apps.md`](docs/agents/10-apps.md) |
| §11 | コーディング/設計規約（**コードを書く前に必読**） | [`docs/agents/11-coding-rules.md`](docs/agents/11-coding-rules.md) |
| §12 | ドキュメント更新ルール（updatelogs を含む） | 本ファイル |
| §13 | GitHub 運用（issue / PR / 独立レビュー / 3 層ガード） | 本ファイル・`docs/DEVELOPMENT-WORKFLOW.md`・`docs/REVIEW-GUIDE.md`・`docs/GUARD.md` |
| §14 | 作業ツリー分離（worktree） | 本ファイル・`docs/DEVELOPMENT-WORKFLOW.md` |
| — | 本ファイルの変更履歴 | [`docs/agents/CHANGELOG.md`](docs/agents/CHANGELOG.md) |
| — | 事故・ヒヤリハットの記録（ルールの「なぜ」の出所）。**事故が起きたらまずここに事実を書き、再発防止を該当 § に追記する** | [`docs/agents/INCIDENTS.md`](docs/agents/INCIDENTS.md) |

> **ルールの育て方**: 事故やヒヤリハットが起きたら `docs/agents/INCIDENTS.md` に事実を書き、
> 再発防止を該当 § に**理由つき**で追記する（理由が無いルールは後で誤って消される）。

## 1. 実行環境・ターゲット（ポート位相・間違えやすい）

| 環境 | プロセス（pm2 名） | PORT | パス |
|---|---|---|---|
| 本番 API | `mai-push-api` | **8080** | `/var/www/html/koinoyamai.love/server.js` |
| staging API | `mai-push-api-test`（`NODE_ENV=development`） | **8081** | `/home/yuzuki/koinoyamai.love-test/server.js` |
| 本番ワーカー | `mai-push-worker`（スクレイパー本体） | 3002 | `/var/www/html/koinoyamai.love/main.js` |
| staging ワーカー | `mai-push-worker-test`（手動起動運用） | 3003 | `/home/yuzuki/koinoyamai.love-test/main.js` |
| YouTube Webhook | ワーカー内（外部フックのため唯一 `0.0.0.0`） | 3001 | `src/scrapers/youtube.js startWebhook` |
| Discord Bot | `discord-bot` | – | `/var/www/html/koinoyamai.love/discord-bot.js` |

- **`curl localhost:8081` は staging**。本番検証を 8081 で行うと**staging の旧コードを本番と誤認する**（実際に起きた）。
- 検証前に必ず `bash scripts/deploy/assert-port.sh prod|staging`（§6.2）で**ポートの実所有者 PID→パス**を確認してから叩く。
- 本番プロセスの再起動・反映は人間の明示承認後のみ（§2）。例外: 自動デプロイ（§6.3.6）は main のマージ（＝承認）・CI 成功・staging smoke 通過を条件に自動で再起動する。
- **StartGuard（ワーカー二重起動防止）**: `main.js` は `[StartGuard]` プロセスロック（`NODE_ENV` で test/prod 分離）を持つ。
  **pm2 稼働中に手で `node main.js` を起動するとロックで拒否される**（仕様）。検証で二重起動させるな。

## 2. 操作の 3 段区分（常にやる / 確認してからやる / 絶対にやらない）

**常にやる（Always）**
- 本番を触る前に、ポートの持ち主を確かめる（`bash scripts/deploy/assert-port.sh prod|staging`。§1・§6.2）。
- 作業は per-session worktree とブランチで行い、PR で入れる（§13・§14）。
- 変更したら対応するドキュメントと、ユーザーに見える変更なら `webui/updatelogs.json` を同じ PR で更新する（§12）。
- 推測と実測を分けて報告し、確かめていないことは「未確認」と書く（§4）。
- ガードに止められたら回避せず、理由を添えてユーザーに判断を仰ぐ（§13）。

**確認してからやる（Ask first）** — 作業者の明示承認が要る
- 本番 pm2（`mai-push-api` / `mai-push-worker` / `discord-bot`）の再起動・停止（§4。自動デプロイによる再起動は例外）。
- 本番への反映: `scripts/nginx/deploy.sh --apply`・`npm-deploy.sh --apply`・メンテナンスの ON/OFF（§5・§7.3）。
- systemd サービスの再起動・停止（llama-embed / pi-vector / nginx など）。
- 感度の高い変更の PR のマージ（§13）。
- 強制 push、`git reset --hard` / `git clean -f` など未コミットの作業を消す操作。

**絶対にやらない（Never）**
- **本番（8080）・公開ドメインの `/api/notify` への送信**（web push + FCM で実ユーザーに届く。取り消し不能。テスト誤爆が実際に発生）。
  通知の動作確認は**必ず staging（8081）**で行う。staging `.env` は `DISABLE_NOTIFICATIONS=1` 固定（実送抑止・履歴のみ）。
  **この設定を外すな**。`{"success":true,"suppressed":true,...}` が返れば auth 経路は正常。
- 本番 DB・`history.json` を触るテスト（§4。staging でやれ）。
- `main` / `staging` への直接 push、`--no-verify`、`core.hooksPath` の上書き、手作業の `SKIP_PREPUSH=1`（§13）。
- 秘密値をコミット・ログ・コマンド引数・PR コメントに出す（§3）。
- 手動の `python download.py` での起動（§8）、ネットワークドライブからの WinUI アプリの起動（§10）。

## 3. 秘密情報と認証（2026-09 codex セキュリティ改修＋09-24 HMAC v2後）

- 秘密値は `.env`（コミット対象外・gitignore）にのみ置く。**環境ごとに別々のランダム値**を設定し、
  重複キーを書かない（先頭勝ちで片方が無効になる罠）。
- env 3値: `NOTIFY_API_TOKEN` / `NOTIFY_HMAC_SECRET` / `INTERNAL_API_TOKEN`。未設定時 `/api/notify` は **503**（fail-closed）。
- 秘密値をコマンド引数・ログ・標準出力・URL・PR コメントに出さない。
- **`/api/notify` ヘッダ**: `x-notify-token` + `x-notify-hmac` + **`x-notify-timestamp`（UNIX秒・必須・±300秒。超過・欠落は401）**。
  HMAC v2 署名対象: `"{timestamp}.{rawBody}"` の SHA256 hex（**受信した生ボディで検証。JSON を作り直すな**）。
  送信側は必ず `src/core/notify-sign.js` の `signNotifyPayload(secret, bodyString)`（`{hmac, timestamp}` を返す）を使い、
  **送信する JSON 文字列そのもの**に署名すること。`X-Signature` は API 側で読まれない。
- HMAC・トークンの比較は `crypto.timingSafeEqual` 使用。自前で `===` 比較に戻すな。
- `ADMIN_NOTIFY_TOKEN` は通知/内部APIでは**もう使われない**（管理者専用）。
- OAuth: `state` はランダム単発5分失効（`/auth/token-exchange` で60秒単発code→JWT交換）。**stateやJWTがURLに平文で残らない**。
- トークン・鍵らしき文字列は `scripts/ci/secret-scan.sh` が検出する（CI と pre-push。pre-push は**送信するコミットごと**に見るので、
  途中で入れて後で消したものも止まる）。ダミー値の行には `secret-scan: allow`、公開前提の値（Firebase の Web 用 API キー等）の
  ファイルは `.secret-scan-ignore` に理由つきで書く。
- 詳細（nginx での保護・OAuth callback・SSE・SQLite 等）は `docs/SECURITY.md`。

## 4. 検証の作法

- 変更後は「**構文チェック → 反映・プロセス再起動 → 正しい環境での動作確認**」の順で確かめる:
  `bash scripts/ci/check.sh`（構文・秘密値・ガード・回帰テスト）→ pm2 再起動（`--update-env`・要承認 §2）→
  **正しいポート**で `/api/health`。
- 型チェックや自動テストの合格は「コードが正しい」確認であり、「機能が動く」確認ではない。
  UI・API に関わる変更は実際に動かして確かめ、確かめられなかったら「未確認」と明記する。
- 推測と実測を区別して報告する。
- **非同期の副作用を待つ検査は、初回の変化で打ち切らず、目的の状態・内容が揃うまで待つ**
  （起動時の初期化イベント等によるタイミング依存の偽陽性を防ぐため）。
- DB・history.json を触るテストは本番でやるな。staging でやれ。

## 12. ドキュメント更新ルール（ARCHITECTURE.md を腐らせない）

全体像は `docs/ARCHITECTURE.md`。**変更したら対応するドキュメントも同じ PR で更新する**。
下表の「AGENTS.md §N」のうち §5〜§11 は、§0 の索引にある `docs/agents/` の該当ファイルを更新する。

| 変更内容 | 更新するドキュメント |
|---|---|
| プロセス/ポート/起動方法 | `AGENTS.md §1` / `docs/ARCHITECTURE.md §2` |
| `routes/`・`services/`・`lib/`・スクレイパーの追加/改名/削除 | `docs/ARCHITECTURE.md §4`（§3 のフローも該当時） |
| DB スキーマ（`services/database.js` の `initDatabase()`） | `docs/ARCHITECTURE.md §5` |
| env キー追加/変更 | `AGENTS.md §3` / `docs/ARCHITECTURE.md §6` |
| **PHP ランタイムの実行時設定（enable_post_data_reading / disable_functions / open_basedir / ffi.enable）** | `AGENTS.md §5.1` / `docs/SECURITY.md` |
| 通知・認証・HMAC | `AGENTS.md §2,§3` / `docs/SECURITY.md` |
| デプロイ/検証の作法 | `AGENTS.md §4` / `docs/agents/06-automation.md` / `docs/DEVELOPMENT-WORKFLOW.md` |
| webui 構成/CSP/静的配信 | `docs/ARCHITECTURE.md §4.5` / `AGENTS.md §7.2` |
| 作業ツリー分離（worktree） | `AGENTS.md §14` / `docs/DEVELOPMENT-WORKFLOW.md` |
| エージェント用ガード（禁止・要確認コマンド） | `scripts/guard/guard-rules.txt` / `scripts/ci/test-guard.sh`（例を足す）/ `docs/GUARD.md` / `AGENTS.md §13` |
| nginx への新ルート追加（例: `/display/`） | `AGENTS.md §7.3`（elza vhost）/ `§7.5` / `docs/ARCHITECTURE.md §4.5b` / `docs/SECURITY.md` |
| 外部入力の検証 / SSRF / 型の部分導入（`@ts-check`） | `AGENTS.md §11` / `docs/ARCHITECTURE.md §4.4` |
| アーカイブ API | `docs/ARCHIVE-ADMIN-SPEC.md` |
| ハニーポットの可視化（管理画面タブ・集計 API・GeoIP） | `AGENTS.md §5.3` / `docs/ARCHITECTURE.md §4.2, §4.3` |
| 予定抽出/スケジュール | `docs/SCHEDULE-FEATURES.md` |
| 依存パッケージ更新 | `AGENTS.md §5` |
| Android/WinUI アプリ | `AGENTS.md §10` / `webui/dl/*.json` |
| nassy 連携 | `AGENTS.md §8` |
| バックアップ（日次・別ホスト複製・復元検証） | `AGENTS.md §6.8` / `docs/ARCHITECTURE.md §4.6` |
| ユーザーに見える変更（機能追加/修正/挙動変更） | `webui/updatelogs.json`（**指示がなくても必ず更新**。作法は `docs/DEVELOPMENT-WORKFLOW.md`） |
| 本ファイル（AGENTS.md / docs/agents/）の変更 | `docs/agents/CHANGELOG.md` |

### updatelogs（更新履歴）は毎回更新する — 指示されなくても行うこと

`webui/updatelogs.json` は**ユーザー向けの更新履歴**。ユーザーに見える変更をしたら必ず更新する（対象外:
内部リファクタのみ・ドキュメントのみ・テストのみ・データ更新のみ）。作法の詳細（`lines` の集計方法・同日複数 PR の
マージ方法など）は `docs/DEVELOPMENT-WORKFLOW.md` の「updatelogs.json の更新ルール」:

- 配列の**先頭（新しい順）**に当日分のエントリを追加。形式は
  `{ "date": "YYYY-MM-DD", "lines": "<count-lines.sh の実測>", "details": { "fix": ["…"], "add": ["…"], "change": ["…"] } }`。
- `lines` は `bash scripts/ops/count-lines.sh` の `SUM code` を**その日の絶対値**として記録する
  （**集計対象は git 追跡ファイルのみ**。新規ファイルは `git add` 後＝HEAD の状態で測る。累積計算は禁止）。
- 分類キー `fix` / `add` / `change` に、利用者目線の日本語で1行ずつ書く（内部実装の話は書かない）。
- **更新したら `npm run build` を実行し、生成物（`webui/logs.html` とフッターの「Last updated」を含む静的ページ）も一緒に
  コミットする**。忘れると CI の `render-pages.mjs --check` が落ち、**main に入ると直すまで自動デプロイが全て止まる**。

**変更時のセルフチェック（commit/push 前）**:
- [ ] 上の表に該当するドキュメントを更新した（該当なしなら不要）
- [ ] ユーザーに見える変更なら `webui/updatelogs.json` を更新し `npm run build` した（`lines` は実測値）
- [ ] `bash scripts/ci/check.sh`（pre-push でも自動実行 §6.3）
- [ ] 本番操作の前に `bash scripts/deploy/assert-port.sh prod|staging`（§6.2）
- [ ] 感度の高い変更なら PR＋別エージェントの独立レビューを通した（§13）
- [ ] 秘密情報・DB・`webui/data` を不用意にコミットしていない
- [ ] AGENTS.md / ARCHITECTURE.md の記載と実装が一致している

## 13. GitHub 運用（issue / PR / 独立レビュー / 3 層ガード）

- リポジトリ: `gonzaresu-jp/koinoyamai.love`（public・`gh` 認証済み）。
- **すべての変更はブランチ → PR → CI 通過 → マージ**で入れる。**main / staging への直接 push は禁止**
  （pre-push フック＝層 2 が拒否。§14）。例外は日次 cron の `webui/data` 自動 push のみ（`SKIP_PREPUSH=1` は cron 専用）。
- **感度が高い変更**（PR ＋ **別エージェントによる独立レビュー** ＋ ユーザー承認が必須）:
  DB/スキーマ・認証/HMAC・外部依存の更新・通知経路・外部API/インフラ（nginx / tailscale / systemd）・**ガード/フック/CI 設定**。
- **独立レビューの結果は必ず PR コメントに投稿する**。依頼文の雛形・必須書式・レビュー前後の `git fetch` / head SHA 照合・
  転記ルールは **`docs/REVIEW-GUIDE.md`** に従う。チャット内だけで完結させない（PR のタイムラインが唯一の監査証跡になる）。
  ⚠️ 本リポジトリは **public**。PR コメントは gitignore の外＝公開・永久・検索可能。投稿前に秘密情報をマスクする
  （トークン値・`.env` の内容・`/home/...` の絶対パス・内部 IP 等）。
- 積み上げ PR（別 PR の base になっているブランチ）は、下段をマージする前に上段の base を
  `gh pr edit <上段PR> --base main` で付け替える（base 削除による自動クローズを防ぐ。実例: #159）。
- **main ブランチ保護（設定済み）**: PR 必須（承認数0）・**force push 禁止**・削除禁止・`enforce_admins=false`
  （日次 data 自動 push を許すため。技術上は直接 push 可能だが、規約として PR 運用を守る）。
- **ルールを仕組みで守る 3 層**（詳細と限界は `docs/GUARD.md`）:
  1. エージェントガード: `scripts/guard/guard-check.sh` ＋ `guard-rules.txt` ＋ 各ツール用アダプタ・ファイル読み取り制限
  2. Git フック: `scripts/hooks/pre-push` — 保護ブランチ push・送信コミットの秘密値を阻止し、`scripts/ci/check.sh` を実行
  3. CI: `scripts/ci/check.sh`（`.github/workflows/ci.yml` で main / staging 向けに実行）
- ガードに止められたら回避せず、理由を添えてユーザーに判断を仰ぐ。ルールを変えたら `scripts/ci/test-guard.sh` に例を足す。

## 14. 作業ツリー分離（worktree）

複数セッション（エージェント含む）が同じ作業ツリーを共有すると、branch switch が他セッションのファイルまで書き換える
（2026-10-24 に 2 回発生）。物理的に分離する。手順詳細は `docs/DEVELOPMENT-WORKFLOW.md`。

- **すべての作業は per-session worktree で行う**: `bash scripts/ops/new-worktree.sh <slug>` →
  `/tmp/opencode/<slug>/worktree`（`agent/<slug>` ブランチ）。`source /tmp/opencode/<slug>/env.sh` してから作業する。
- **canonical staging tree（`/home/yuzuki/koinoyamai.love-test`）は `staging` ブランチ固定**。`git checkout` で切り替えるな
  （`scripts/ops/ensure-staging-tree.sh` で検査）。
- **本番ツリー（`/var/www/html/koinoyamai.love` ＝ SMB 共有の `Q:`／UNC パス）では git コマンドを実行しない
  （`git status` すら含む）**。index の書き込みが SSH 側の自動マージと競合すると index が古い状態へ巻き戻り、
  **自動デプロイが止まる**（実例: `INCIDENTS.md` 2026-11-29）。サーバーのリポジトリ操作は SSH から、
  ローカルで確認したいときは clone を使う。
- ブランチ命名: `agent/<slug>`（new-worktree.sh が作成）/ `feature/<slug>` / `fix/<slug>`。
- **node_modules は canonical staging ツリーから symlink（読み取り専用）**。`npm install` は canonical ツリーで 1 回だけ実行する
  （worktree で実行すると canonical を汚す）。依存を変える作業は PR で行い、本番反映は `npm-deploy.sh` 経由。
- **PR 本文に「この PR が含むべきファイル一覧」を書く**。レビュアーは `git diff --stat` で混入を検出する（PR #83 で実際に機能した）。
- 後始末は**マージを確認した側**が行う: `git worktree remove` ＋ `git branch -D`（スカッシュマージ後は `-d` が
  「未マージ」と拒否するため、中身が main に取り込まれたことを確認してから `-D` で消す）。
- staging アプリ（`mai-push-api-test`）の再起動は auto-deploy が行う（§6.3.6）。`mai-push-worker-test` は手動起動運用
  （起動時の本番誤送信防止は `INCIDENTS.md` の「Fanbox 誤送信」を参照）。作業中は canonical ツリーを動かさない。
