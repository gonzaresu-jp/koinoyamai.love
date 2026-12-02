# 開発フロー（staging / 本番）

1台のサーバー（elza）上に本番とテスト（staging）を同居させた運用フローのメモ。

## 環境の関係

| | 本番 | staging（テスト） |
|---|---|---|
| コード | `/var/www/html/koinoyamai.love`（branch: main） | `/home/yuzuki/koinoyamai.love-test`（git worktree・branch: staging） |
| API ポート | `http://localhost:8080` | `http://localhost:8081` |
| DB | `data.db` | `data-test.db`（本番のスナップショット） |
| NODE_ENV | production | development（定期タスク・ベクトル同期・マイルストーン停止） |
| 通知 | 通常動作 | `DISABLE_NOTIFICATIONS=1` で**実push完全抑止** |
| URL | https://koinoyamai.love | https://test.koinoyamai.love（ログインゲート付き） |
| pm2 | mai-push-api / mai-push-worker / discord-bot | mai-push-api-test（+ mai-push-worker-test は必要時のみ） |

- staging の `node_modules` と `.env` は**実体**（2026-09-22 に本番への symlink を廃止。AGENTS.md §6.5）。
  `.env` は本番と別値で、本番の秘密値（`TAILNET_ADMIN_SECRET` 等）は持たない。`vapid.json` は staging に無い。
- 通知の実送は pm2 の設定（`ecosystem.config.js` の `DISABLE_NOTIFICATIONS: '1'`）でも止めている（dotenv は既存の環境変数を上書きしない）。
  通知以外の外部への影響（スクレイピング等）を持つ `mai-push-worker-test` は必要時のみ起動する。
- 本番への反映は `scripts/ops/auto-deploy.sh`（main の新コミット → CI 成功を確認 → staging → smoke → 本番。AGENTS.md §7.3.6）。
- アーカイブ検索APIは別ホスト `192.168.1.70:8766`（api.py）を経由（どちらの環境からも同一）

## 基本フロー（trunk-based）

```
作業ブランチ（agent/xxx・feature/xxx。AGENTS.md §14 の worktree）で開発
   ↓
git push -u origin feature/xxx                  … pre-push の検査（AGENTS.md §13）
bash scripts/deploy/deploy-staging.sh feature/xxx      … （任意）stagingに展開 + smoke 自動実行
  （ブラウザで https://test.koinoyamai.love を目視確認）
   ↓
gh pr create → CI 通過 →（感度の高い変更は独立レビュー＋承認）→ マージ
   ↓
scripts/ops/auto-deploy.sh（cron・5 分ごと）が main の新コミットを検知
  → CI 成功を確認 → staging → smoke → 本番（ff-only）→ API・ワーカー・discord-bot を再起動 → smoke
```

> 旧 `promote.sh`（ブランチを main へ ff マージして直接 push する方式）は、§13 の「すべて PR 経由」・
> pre-push の main 直接 push 拒否と両立しないため、2026-11-27 に `scripts/archive/promote.sh` へ退役した。

> GitHub 運用（issue / PR / 別エージェント独立レビュー / main ブランチ保護）は `AGENTS.md §13` を参照。
> 感度の高い変更（DB・認証、依存、通知経路、外部API/インフラ）は PR＋レビュー必須。

### deploy-staging.sh

```
bash scripts/deploy/deploy-staging.sh <branch> [--worker] [--sync-db] [--dry-run]
```

- `<branch>`：デプロイするブランチ（main / feature/xxx。origin に存在していること）
- `--worker`：テスト用 worker（スクレイパー）も起動
- `--sync-db`：先に本番 `data.db` → `data-test.db` スナップショット
- `--dry-run`：手順だけ表示
- 実行後、API（:8081）の smoke（health / archive stats / videos / search）を自動実行。失敗時は exit 1
- ⚠️ main に新しいコミットが来ると、自動デプロイが 5 分以内に staging を main で上書きする（AGENTS.md §7.3.6）

### 本番への反映（auto-deploy.sh）

詳細は `AGENTS.md §7.3.6`（`docs/agents/07-automation.md`）。要点:

- 対象は **main にマージされたコミットだけ**。CI が成功していなければ配置しない
- 本番ツリーに未コミットの変更・未 push のコミットがあれば止めて通知する（消さない）。`--ff-only` でのみ進む
- 本番の API・ワーカー・discord-bot を再起動して smoke。失敗時は前のコミットに戻す
- 失敗したコミットは新しいコミットが来るまで再試行しない。手動で再試行する方法も §7.3.6

## 運用ルール

1. **本番の pull / 昇格は必ず `--ff-only`**（commitを落とさない）
2. **staging の DB はスナップショット運用**：`bash scripts/deploy/sync-test-db.sh`
   - staging API 起動中の同期はロック競合の恐れがあるため `pm2 stop mai-push-api-test` してから実行が安全
3. **テスト通知（実機への push）は禁止**。staging は DISABLE_NOTIFICATIONS=1 だが、DB に直接書いたテスト行は本番に同期しないこと
4. 環境差を `.env` に増やさない（`NODE_ENV` とプロセス引数で吸収）
5. sudo が必要な作業（nginx / cloudflared の設定反映）はエージェント不可 → 手動で行う
   - nginx（全 vhost・テンプレート管理）: 設定の正本は `scripts/nginx/templates/`。
     **自動反映（`scripts/nginx/templates/README.md`「自動反映」の手順で導入済みの場合）: テンプレートを変えた PR をマージすれば、
     本番の自動デプロイ後 1 分ほどで root の timer が反映する。手の操作は不要**
     （状態は `/var/lib/koinoyamai-nginx/status.json`。`scripts/nginx/templates/README.md`「自動反映」）。
     手で反映するときは、テンプレートを編集し、本番ツリーで
     `bash scripts/nginx/deploy.sh`（dry-run: 生成・本番との diff・`nginx -t` 検証のみ）→
     `sudo bash scripts/nginx/deploy.sh --apply`（バックアップ → 配置 → `nginx -t` → reload。失敗時は自動復旧）
     - ⚠️ **`--apply` は HEAD が origin/main と一致し作業ツリーがクリーンなときだけ実行される**
       （2026-11-29 追加。`HEAD ≠ origin/main` や dirty なら render 前に中止。マージ直後は
       **auto-deploy のログで本番ツリーが最新コミットへ到達したことを確認してから**適用する。
       実例: 適用がツリー更新より 25 秒早く走り、旧テンプレートを配置した。意図的に古いツリーから
       適用する場合のみ `--allow-stale` を付ける）
     - ⚠️ スニペット（`/etc/nginx/snippets/mai-security-headers.conf`）も生成一式に含まれるため、
       「スニペット無しで差替え → `nginx -t` 失敗」の順序事故は起きない
     - `nginx` の `add_header` は **Location 内に 1 つでもあれば server レベルを継承しない**ため、
       セキュリティヘッダの include は各 Location に入った状態がテンプレートに取り込み済み（`AGENTS.md §11`）
     - 旧 `setup-staging-nginx.sh` / `apply-security-headers.py` 等のパッチ群は
       `scripts/archive/nginx-apply/` へ退避済み
   - cloudflared: config.yml はリモート管理のためダッシュボードの Public Hostname で変更
6. **PHP コア RCE 期間の隔離・復旧も sudo 必須 → 手動で行う**（`AGENTS.md §5.1`）
   - 隔離: `sudo bash scripts/nginx/apply-maintenance.sh --on`（公開 PHP ページを 503 化。解除は `--off`）
   - 復旧: `sudo bash scripts/php/patch-and-resume.sh`（パッチ適用 → 検証 → 解除 → pm2 再開 → 最終確認）
7. **nginx への新ルート追加も sudo 必須 → 手動で行う**（`AGENTS.md §6.9`）
   - 旅先ディスプレイ: location は nginx テンプレートに取り込み済み
     （変更はテンプレート編集 → `scripts/nginx/deploy.sh`。資産の配置は
     smart-display リポジトリの `scripts/deploy-display.sh --apply` で行う）
8. **PHP ランタイムの更新も sudo 必須 → 手動で行う**（`AGENTS.md §5.1`）
   - `bash scripts/php/apply-php-security-patch.sh`（dry-run）→ `sudo bash ... --apply` → `bash scripts/php/verify-php-security-patch.sh`
   - 判定は `php -v` ではなく Debian changelog の CVE 記載で行う（Ubuntu は upstream 版番号が変わらない）
   - 緊急 RCE (CVE-2026-109618 / 109619) の詳細は `docs/SECURITY.md`
8. **PHP の実行時ハードニングも sudo 必須 → 手動で行う**（`AGENTS.md §5.1`・2026-10-21 追加）
   - `bash scripts/php/apply-php-hardening.sh`（dry-run・事前チェック付き）→
     `sudo bash scripts/php/apply-php-hardening.sh --apply` →
     `bash scripts/php/verify-php-hardening.sh`（実測検証・root 不要）
   - 設定: `disable_functions` / `open_basedir` / `ffi.enable=preload` /
     **`enable_post_data_reading=Off`（multipart パーサ無効）** / `post_max_size` 縮小
   - 前提: `webui/*.php` は POST を読まない・`mb_*` を使わない（**回帰テスト [10] が固定**）
9. **旧 PHP の nginx 実行ガードも sudo 必須 → 手動で行う**（`AGENTS.md §5.1`・2026-10-21 追加）
   - ガードは nginx テンプレート（`scripts/nginx/templates/nginx.conf.tmpl`）に取り込み済み
     （elza vhost の PHP 実行を 404 にする。**本番 :1717 / staging :80 は対象外**）
10. **Discord 専用メディアの tunnel 限定も sudo 必須 → 手動で行う**（2026-10-22 追加）
    - allow/deny は nginx テンプレート（`scripts/nginx/templates/discord.conf.tmpl`）に取り込み済み。
      変更はテンプレート編集 → `bash scripts/nginx/deploy.sh`（dry-run）→ `sudo bash scripts/nginx/deploy.sh --apply`
    - `discord.honna-yuzuki.com/dmedia/` に `allow 127.0.0.1; allow ::1; deny all;` を追加し、
      **cloudflared 経由（127.0.0.1）のみ**許可する（UA 判定は UA を偽装できるため防御にならない）
    - 反映確認が期待値と違えば非 0 終了する（自動ロールバック手順を案内）

## セキュリティ履歴（2026-09-20 実施）

- GitHub公開リポジトリの履歴に Twitch Client Secret / App Access Token / Discord Webhook URL が混入していたため：
  1. 認証情報を `.env` へ移動（community化対応：ecosystem.config.js / healthcheck.sh 直書きを排除）
  2. Twitch Client Secret・App Access Token・Discord Bot Token を再発行（旧値は無効化済み）
  3. `git-filter-repo` で全履歴から旧値を除去し force push（SHA変更済み）
- 作業フォルダ／本番／staging とも `git reset --hard origin/main` 済み
- 履歴の空き blobs はローカル `git gc --prune=now` で消去済み

## ロールバック

main は強制 push 禁止（ブランチ保護・AGENTS.md §13）なので、履歴を巻き戻さず **`git revert` の PR** で戻す:

```bash
git switch -c fix/revert-xxx origin/main
git revert <戻したい commit>          # マージコミットなら -m 1
git push -u origin fix/revert-xxx      # → PR → CI → マージで auto-deploy が配置する
```

急ぎで本番だけ戻す必要がある場合は、自動デプロイのロールバック（smoke 失敗時に自動）か、
作業者の承認のうえで本番ツリーを手動で戻す（`AGENTS.md §2.1` の「確認してからやる」）。

## コード行数集計方法（updateLogs の "lines"）

- 公式コマンド: `bash scripts/ops/count-lines.sh [<git-rev>]`
  - 引数なし = 現在の作業ツリー、引数あり = **そのコミット時点の中身**を集計
  - 過去時点は `git archive` で当時のファイルを一時展開してから cloc を回す
    （ファイル名だけ過去・中身は作業ツリーから読む方式だと、後から増えた行が
    過去値に混ざって 09-19 と 09-10 が同値になる等の誤りが出るため）
- 集計対象: **git 追跡ファイルのみ**（`git ls-files` / `git archive`）
- 除外（生成物・素材・アプリ本体は行数に含めない）:
  - `webui/dist/` 全体（esbuild の minify 済み出力）
  - `*.min.js` / `*.min.css`（minify 済みファイル）
  - `package-lock.json`（npm が自動生成するロックファイル）
  - `*.svg`（アイコン素材）
  - `webui/compare.html`（比較レポート用の自動生成HTML）
  - 静的ページの生成物 `webui/<name>.html`（`webui/pages/<name>.html` があるもの。元ファイルの `pages/` は数える。
    2026-11-29 追加。生成物を数えると元ファイルと二重計上になり、ページ追加のたびに段差が出る）
  - `webui/updatelogs.json`（更新履歴の本文。コードではない。旧 `updatelogs.php` は cloc が全行コメント扱いで 0 行
    だったため、除外して連続性を保つ。2026-11-29 追加）
  - `mai_notification/`（Android アプリ）
  - `Windows/`（デスクトップアプリ）
  - ※ アプリ2種は git 追跡の開始時期が違う（Windows 2026-06-14 /
    Android 2026-09-27）ため、除外しないとグラフに段差が出る
- 表示形式: cloc の `SUM` 行 `code` 列（例: `33,924` → "33,924"）
- updateLogs には**その日の値を絶対値として記録**する（前日値に増分を足す等の累積計算はしない）

### 背景（2026-09-21 修正）

- 09-19 までは手書きソースのみの値（29,663 等）だったが、09-20 の集計で集計対象が「作業ツリー全体」にすり替わり 73,600 まで水増しされていた
- 09-21 にそれを起点として 80,633 と連鎖誤記したため、コミット対象の cloc 実測（47,299）に一旦修正
- さらに生成物（dist/min/lock/svg/compare.html）も除外すべきと判明し、上記の `count-lines.sh` 方式に統一

### 背景（2026-09-28 修正・アプリ除外）

- Android アプリが 09-27 に git 追跡開始されたことで 38,996 → 43,445 と
  約4,400行ぶん跳ね上がり、実態とは無関係な段差がグラフに出た
- 原因は `count-lines.sh` がアプリを除外していなかったこと（`git ls-files`
  ベースなので追跡された瞬間に自動的に計測対象になっていた）
- 対応: 除外に `mai_notification/` と `Windows/` を追加し、**過去エントリも
  同じ基準に揃えた**（過去ツリー全体を再計算すると古いツリーのノイズを拾って
  458,785 のような誤値になるため、記録値から「その日のアプリ行数」を引く方式）
- 適用後は 2026-09-05 = 24,825 → 2026-09-28 = 37,761 と単調増加