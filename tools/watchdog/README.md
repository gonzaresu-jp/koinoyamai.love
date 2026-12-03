# mai-watchdog（外部死活監視）

koinoyamai.love を **本番サーバーとは別のマシン（Pi）から** 定期的に確かめ、異常があれば Discord に知らせる小さな Go のプログラム。

既存の監視（`scripts/ops/health-check.js`・Discord 通知）は監視される側と同じサーバー・同じ Node の上で動くため、サーバーごと止まる・ネットワークが切れる・Cloudflare 側の障害のときに誰も気づけない。その穴を埋める。

## 何を見るか（既定 60 秒ごと）

| 項目 | 内容 |
|---|---|
| 公開ページ（トップ） | `https://koinoyamai.love/` が 200 で、本文に `render-pages.mjs`（生成物の印）と `id="logs"` がある |
| 公開ページ（配信アーカイブ） | `/archive/` が 200 で、`render-pages.mjs` と `id="ar-results"` がある |
| API（/api/health） | `status: "ok"` で、実行時ページ（index / archive）の書き出しが `ok` か `pending` |
| TLS 証明書 | 残りが 14 日以上 |
| サーバー直結（任意） | `WATCHDOG_ORIGIN_URL`（Tailscale 経由で `:1717`）に Host `koinoyamai.love` でつないで 200。公開ページだけ落ちていれば Cloudflare 側、こちらも落ちていればサーバー側と切り分けられる |

- リダイレクトはたどらない（`/` が 301 になっていたら異常として気づく）。
- **3 回続けて失敗したら 1 回だけ「異常」**、正常に戻ったら **1 回だけ「復旧」** を送る（一瞬の不調では鳴らない）。
- 監視側（Pi）自身がインターネットに出られないとき（`WATCHDOG_REACH_URL` に届かない）は判定を保留する（誤報しない）。
- 通知は Pi から Discord の webhook へ直接送る（本番サーバーの Bot を経由しないので、サーバーが止まっていても届く）。
- 標準ライブラリだけで書いており、依存パッケージは無い。

## ビルド

CI（`.github/workflows/ci.yml` の watchdog ジョブ）が `go vet` / `go test` を回し、`linux/arm64`（Pi 用）と `linux/amd64` の実行ファイルを artifact として残す。手元で作るなら:

```bash
cd tools/watchdog
go test ./...
GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o mai-watchdog-linux-arm64 .
```

## Pi への設置（root で）

```bash
install -m 0755 mai-watchdog-linux-arm64 /usr/local/bin/mai-watchdog
install -m 0600 mai-watchdog.env.example /etc/mai-watchdog.env   # 値を入れる（webhook の URL は秘密値）
install -m 0644 mai-watchdog.service /etc/systemd/system/mai-watchdog.service

/usr/local/bin/mai-watchdog -once   # 試運転（1 回だけ確認。通知は送らずログに出す。失敗があれば終了コード 1）
systemctl daemon-reload
systemctl enable --now mai-watchdog
journalctl -u mai-watchdog -f       # ログ
```

- `-once` は `/etc/mai-watchdog.env` を読まないので、試運転するときは `set -a; . /etc/mai-watchdog.env; set +a` してから実行する。
- 通知が実際に届くかは、`WATCHDOG_SITE` を存在しないホストにした一時的な設定で `WATCHDOG_FAIL_THRESHOLD=1` にして確かめる（確かめたら戻す）。

## 更新

新しい実行ファイルを `/usr/local/bin/mai-watchdog` に置き直して `systemctl restart mai-watchdog`。
