# nginx テンプレート

本番 nginx 設定の正本。パッチ当て方式（`apply-*`）から
「テンプレートから一式を生成する」宣言的運用へ移行した（フェーズ1: 取り込み、フェーズ2: 配置）。
旧 `apply-*` は `scripts/archive/nginx-apply/` へ退避済み。

## 生成

```bash
# .env はリポジトリ直下が既定。場所が違う場合は ENV_FILE で指定する
ENV_FILE=/path/to/.env bash scripts/nginx/render.sh /tmp/nginx-render-out
```

- 出力先は一時ディレクトリ等の任意の場所。`/etc/nginx` へは書かない。
- `TAILNET_ADMIN_SECRET` が `.env` に未設定・空なら失敗して止まる（fail-closed）。

## テンプレートと生成先（＝本番パス）の対応

| テンプレート | 生成先（本番） | 備考 |
|---|---|---|
| `templates/nginx.conf.tmpl` | `/etc/nginx/nginx.conf` | プレースホルダを含むのはこのファイルだけ |
| `templates/mai-test.conf.tmpl` | `/etc/nginx/mai-test.conf` | 本番とリポジトリ既存ファイルが同一だったもの |
| `templates/media.conf.tmpl` | `/etc/nginx/media.conf` | 従来リポジトリに正本が無く本番から新規取り込み |
| `templates/discord.conf.tmpl` | `/etc/nginx/discord.conf` | 同上（旧 `default.conf` は退避済み） |
| `templates/snippets/mai-security-headers.conf.tmpl` | `/etc/nginx/snippets/mai-security-headers.conf` | koinoyamai.love（webui / admin）用。CSP で `<style>` 要素を禁止 |
| `templates/snippets/ext-security-headers.conf.tmpl` | `/etc/nginx/snippets/ext-security-headers.conf` | koinoyamai.love 以外（app / plik / media / `/upload/`）用。従来の CSP（PR #144 で分離） |
| `templates/snippets/maintenance.conf.tmpl` | `/etc/nginx/snippets/maintenance.conf` | 現在はメンテナンス OFF のため本番に未配置。`deploy.sh` は配置しない（配置は `apply-maintenance.sh --on` の役割） |

## プレースホルダ

| 名前 | 出現数 | 差し込み元 |
|---|---|---|
| `${TAILNET_ADMIN_SECRET}` | nginx.conf 内 4 か所（`geo $tailnet_admin` の各エントリ） | `.env` の同名キー（必須・fail-closed）。**値はコミットしない** |
| `${TAILNET_HOSTNAME}` | nginx.conf 内 7 か所（server_name / Certbot 証明書パス / admin 302 の転送先） | 環境変数（既定 `elza.poitou-mora.ts.net`） |

対象をこの2つに絞った理由:

- 公開ドメインやポートはこのサービスの同一性そのもので、環境ごとに変わる値ではない。
  nginx は本番/staging で同一インスタンス（`mai-test.conf` が staging 用 vhost）ため、
  「環境差分」として実在するのは tailnet ホスト名と秘密値だけだった。
- `envsubst` の置換対象を2変数に限定することで、nginx 自身の変数
  （`$host`、`$request_uri` 等）を誤って置換する事故を防ぐ。

## 対象外（テンプレートに含めないもの）

- OS 既定ファイル: `mime.types`、`fastcgi_params`、`proxy_params`、`snippets/fastcgi-php.conf`、
  `snippets/snakeoil.conf`、`sites-available/default` の原型など
- Certbot 管理ファイル: `/etc/letsencrypt/options-ssl-nginx.conf`、証明書・鍵、dhparam
- 認証情報ファイル: `/etc/nginx/.htpasswd`（クレデンシャルそのもの）
- `*.bak-*` 等のバックアップファイル群
- `sites-enabled/default`: 本番 `nginx.conf` は `sites-enabled` を include していない
  （`grep sites-enabled /etc/nginx/nginx.conf` で確認済み）ため、実効設定ではない。
  旧 `scripts/nginx/default.conf` は `scripts/archive/nginx-apply/` へ退避した。

## 配置（フェーズ2）

```bash
bash scripts/nginx/deploy.sh             # dry-run: render + 本番との diff + サンドボックス nginx -t。本番は無変更
sudo bash scripts/nginx/deploy.sh --apply  # 配置（本番ツリーで実行する想定）
```

- `--apply` の流れ: render → メンテナンス ON 検出（ON なら中止）→ サンドボックスで
  `nginx -t` → 現行ファイルを `*.bak-template-<日時>` へバックアップ → 配置 →
  本番 `nginx -t` → `systemctl reload nginx`。失敗したらバックアップへ自動で戻す。
- 配置対象は生成物のうち本番で有効な6ファイル（`nginx.conf` / `mai-test.conf` /
  `media.conf` / `discord.conf` / `snippets/mai-security-headers.conf` /
  `snippets/ext-security-headers.conf`）。
  `snippets/maintenance.conf` は配置しない（OFF 状態では本番に無いのが正で、
  配置は `apply-maintenance.sh --on` の役割）。
- メンテナンス ON の間は配置できない: 生成結果は OFF 状態なので、ON のまま配置すると
  メンテナンスが無言で解除されてしまう。先に `apply-maintenance.sh --off` で解除する。
- 権限: 秘密値（`TAILNET_ADMIN_SECRET`）を含む `nginx.conf` は **0600（root のみ）**、
  他の4ファイルは 0644 で配置する。`*.bak-template-*` も 0600 で作り、自動復旧時は
  配置前の権限に戻す。このため一般ユーザーでの dry-run では `nginx.conf` の比較が
  「比較不可」と表示され、まとめも「比較できたファイルは一致。未比較: nginx.conf」になる
  （全件の一致確認は `sudo bash scripts/nginx/deploy.sh` で行う）。
- 本修正より前の `deploy.sh --apply` が作った `nginx.conf.bak-template-*` は 0644 のまま
  秘密値を含む。ほかの `nginx.conf.bak-*` も、tailnet 自動認証の導入（2026-10-10）以降に
  取られたものは同様に含み得る。`sudo chmod 600 /etc/nginx/nginx.conf.bak-*` で絞る。

## 自動反映（auto-apply）

テンプレートを変えた PR をマージすると、本番の自動デプロイ（`scripts/ops/auto-deploy.sh`）が済んだあと、
root の systemd timer（1 分ごと）が `deploy.sh --apply` を実行して `/etc/nginx` に反映する。手で打つ必要はない。

導入（1 回だけ）。**本番ツリーのスクリプトを root で実行しないよう、root 専用クローンの中のものを実行する**:

```bash
sudo git clone --quiet https://github.com/gonzaresu-jp/koinoyamai.love.git /var/lib/koinoyamai-nginx/repo
sudo bash /var/lib/koinoyamai-nginx/repo/scripts/nginx/install-auto-apply.sh
```

- 状態: `cat /var/lib/koinoyamai-nginx/status.json`
  （`applied` / `unchanged` / `waiting-deploy` / `waiting-maintenance` / `retrying` / `failed`）
- ログ: `journalctl -u koinoyamai-nginx-auto-apply -n 50`
- 再導入（秘密値を変えた・ログに「要再インストール」と出た）: 上の 2 行目だけをもう一度
- 外す: `sudo bash /var/lib/koinoyamai-nginx/repo/scripts/nginx/install-auto-apply.sh --uninstall`

仕組みと安全のための決めごと:

- テンプレートは **root 専用のクローン**（`/var/lib/koinoyamai-nginx/repo`、GitHub の main を root が fetch）から作る。
  取得元 URL は install に固定（本番ツリーの origin は使わない。一般ユーザーが差し替えられるため）。
  本番ツリー（一般ユーザーが書ける）のスクリプトを root で実行しない（install も root クローン以外からは動かない）。
- 本番側から root が読むのは自動デプロイの状態ファイルの「コミット ID」だけ（通常ファイル・先頭 4KB のみ。FIFO 等で止められない）。
- 対象は「自動デプロイが済んだコミット」＝ CI・staging・本番 smoke を通ったもの。それが root の取った
  `origin/main` と一致するときだけ配置する（アプリより先に nginx を変えない）。
- 差分が無ければ何もしない。差分があれば `deploy.sh --apply`（バックアップ → 配置 → `nginx -t` → reload、失敗時は自動で戻す）。
- 失敗は同じコミットで 6 回まで（間隔を 5・10・15…分と空けて、合計およそ 75 分）再試行し、その後は新しいコミットが来るまで止める（`status.json` が `failed`）。
  メンテナンス ON の間は失敗に数えず保留し、解除後に反映する。ログの秘密値は伏せ字にする。
- 失敗の Discord 通知はまだ無い（root に Bot トークンを渡さないため）。`status.json` を見る。
- `TAILNET_ADMIN_SECRET` は導入時に `/etc/koinoyamai-nginx/auto-apply.env`（root・0600）へ写す。
  **値を変えたら install をもう一度実行する。**
- `auto-apply.sh` 自体を変えたときも install を再実行する（ログに「要再インストール」と出る）。
- 信頼の範囲: main にマージされた nginx 設定は root の nginx が読む。つまり **main へのマージ権限は本番 nginx の設定権限と同じ**
  （従来の手動 `sudo deploy.sh --apply` と同じ範囲。違いは人が打つかどうかだけ）。

## 手で反映するとき（`sudo deploy.sh --apply`）

`deploy.sh` は root で実行しても **git は本番ツリーの持ち主として実行する**。
以前は root のまま `git fetch` / `git status` を実行していたため `.git/index` が root の持ち物になり、
自動デプロイが止まった（2026-12-02。`docs/agents/INCIDENTS.md`）。
`.git` に持ち主以外のファイルが混ざっていると `deploy.sh` が警告と直し方（`sudo chown -R <持ち主>: .git`）を出す。

## 現役で残る旧来スクリプト（例外）

- `scripts/nginx/apply-maintenance.js/.sh` — メンテナンス ON/OFF は実行時の状態切替であり
  テンプレートでは代替できない（`scripts/php/patch-and-resume.sh` からも呼ばれる）。
  参照するスニペット類はテンプレートを正本として付け替え済み。
- `scripts/nginx/honey-path-pattern.txt` — `honeypot-watch.js` が実行時に読む共有パターン。
  パターンを変えるときは `templates/nginx.conf.tmpl` のハニー location も合わせて変える
  （回帰テスト [11] が一致を検査する）。
