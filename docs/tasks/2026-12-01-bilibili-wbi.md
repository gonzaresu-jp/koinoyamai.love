# bilibili 動的スクレイパーの WBI 署名対応（-352 対策）

## 背景

- mai-push-worker のログに `[dynamic error] status=undefined api rejected code=-352` が繰り返し出ている。-352 は bilibili の風控（リスク管理）による拒否。
- 現行の `src/scrapers/bilibili-dynamic.js` は `GET https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space` に `host_mid` のみを送り、WBI 署名が無い。User-Agent / Referer / Cookie は送っている。ポーリングは 30 分間隔（`BILI_DYNAMIC_INTERVAL_MS`）で指数バックオフも既にあるため、頻度ではなく署名欠落が主因と判断する。

## 実装すること

1. **WBI 署名**（新規ファイル `src/scrapers/bilibili-wbi.js` に切り出すか、dynamic 内の関数群として実装）
   - `GET https://api.bilibili.com/x/web-interface/nav`（現在の UA / Referer / Cookie で）→ `data.wbi_img.img_url` と `sub_url` のファイル名（拡張子なし）から `img_key` / `sub_key` を抽出する。
   - `mixin_key` = `img_key + sub_key` の各文字を下の対応表で並べ替え、先頭 32 文字。
     対応表: `[46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52]`
   - 署名手順: リクエスト params に `wts`（現在時刻・秒）を追加 → キー順にソート → 各値から `!'()*` の文字を除去 → `encodeURIComponent` で `k=v&...` に連結 → `w_rid = md5(連結文字列 + mixin_key)`。
   - 署名キー（img_key / sub_key / mixin_key）はメモリにキャッシュする。レスポンスが -352 のときはキーを再取得して **1 回だけ** リトライする。
2. **`fetchDynamicList` で署名済み params を使う**（対象エンドポイントは feed/space のみ。`bilibili-live.js` は現行で動いているため触らない。ただし live 側にも -352 が出ている証拠があれば報告だけする）。
3. **buvid3 の補完**: 設定 Cookie に `buvid3` が含まれていない場合、`GET https://api.bilibili.com/x/frontend/finger/spi` の `data.b_3` を取得し、以後その値を Cookie に足して送る（初回のみ取得しメモリ保持でよい）。
4. **エラー時の扱い**: -352 がリトライ後も続く場合は、既存の指数バックオフに乗せる。回復時の `onRecovery` 呼び出しなど、既存の通知・回復の経路はそのまま使う。

## 変えないこと

- 通知ロジック、`lastId` の状態ファイル形式、ポーリング間隔（30 分）とジッタ、エラー通知の経路。
- uid / cookie の取得元（config / 環境変数 `BILI_UID` / `BILI_COOKIE`）。
- Cookie の値をログに出さないこと（既存コードの流儀に合わせる）。

## 受け入れ確認

- 実 API・実 uid で、署名付きリクエストが `code=0` を返し items が取得できること（1 回の手動実行で確認する）。
- 可能なら署名なしリクエストが -352 になることと対比する。
- `node --check` を変更ファイルに通し、リポジトリの既存テストがあればそれも通す。
- 作業はブランチ `fix/bilibili-wbi-signing` で行い、この仕様書も含めて commit し、push して PR を作成する。**マージはしない**（マージは人の判断）。
- PR 本文に、変更点と受け入れ確認の結果（code=0 が返ったか）を書く。
