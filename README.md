# まいちゃん通知（koinoyamai.love）

恋乃夜まいさんの配信・投稿・記念日を、できるだけ遅延なく受け取るための非公式ファンサービスです。
Web プッシュ通知のほか、過去配信のアーカイブ検索や配信スケジュールの確認もできます。

[![CI](https://github.com/gonzaresu-jp/koinoyamai.love/actions/workflows/ci.yml/badge.svg)](https://github.com/gonzaresu-jp/koinoyamai.love/actions/workflows/ci.yml)
[![サイト稼働中](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fkoinoyamai.love%2Fapi%2Fhealth&query=%24.status&label=%E3%82%B5%E3%82%A4%E3%83%88&color=green)](https://koinoyamai.love/)
[![PWA](https://img.shields.io/badge/PWA-%E5%B0%8E%E5%85%A5%E5%8F%AF-6A1FB2?logo=googlechrome&logoColor=white)](https://koinoyamai.love/)
[![Microsoft Store](https://img.shields.io/badge/Microsoft%20Store-%E3%81%BE%E3%81%84%E3%81%A1%E3%82%83%E3%82%93%E9%80%9A%E7%9F%A5-0078D6?logo=microsoftstore&logoColor=white)](https://apps.microsoft.com/detail/9NNMRJ7B5W77)

- サイト: https://koinoyamai.love/
- **Windows アプリ（おすすめ）**: [Microsoft Store「まいちゃん通知」](https://apps.microsoft.com/detail/9NNMRJ7B5W77)
- **Android アプリ（おすすめ）**: [ダウンロードページ](https://koinoyamai.love/download/#app-android)（APK 直配布。FCM プッシュ通知・配信アラーム付き）
- 稼働状況: https://status.koinoyamai.love/

Windows と Android では、ブラウザよりも専用アプリの方が通知が確実でおすすめです。

> 本サービスはファンによる非公式のもので、恋乃夜まいさん本人および所属事務所とは関係ありません。

## できること

- **通知**: ツイキャス配信 / YouTube（配信・動画）/ X（投稿）/ Pixiv FANBOX（投稿）/ 記念日
  - 配信・動画は 5〜10 秒程度、X は約 1 分、FANBOX は約 3 分の遅延で届きます
  - X はタイムラインの新規投稿のみが対象です（本人のリツイート・リプライは含まれません。他アカウントのリツイートは届きます）
- **アーカイブ検索**: 過去配信の文字起こしをキーワードや話題で検索し、該当箇所のタイムスタンプへ飛べます
- **スケジュール**: 今後の配信予定の確認（iCalendar / RSS 配信あり）
- **MCP サーバー**: AI アシスタントからアーカイブ検索やスケジュール取得ができます（詳細は[ガイド](https://koinoyamai.love/guide/)）

[![YouTube](https://img.shields.io/badge/YouTube-%E3%81%BE%E3%81%84%E3%81%A1%E3%82%83%E3%82%93-FF0000?logo=youtube&logoColor=white)](https://www.youtube.com/@koinoyamaich)
[![TwitCasting](https://img.shields.io/badge/TwitCasting-%E3%81%BE%E3%81%84%E3%81%A1%E3%82%83%E3%82%93-F5A623?logo=twitcasting&logoColor=white)](https://twitcasting.tv/c:koinoya_mai)
[![X](https://img.shields.io/badge/X-%E3%81%BE%E3%81%84%E3%81%A1%E3%82%83%E3%82%93-000000?logo=x&logoColor=white)](https://x.com/koinoya_mai)
[![Pixiv Fanbox](https://img.shields.io/badge/Pixiv%20Fanbox-%E3%81%BE%E3%81%84%E3%81%A1%E3%82%83%E3%82%93-FF69B4?logo=pixiv&logoColor=white)](https://www.fanbox.cc/@koinoya-mai)

## 通知の設定

### iPhone（iOS）

1. Safari で https://koinoyamai.love/ を開く
2. 画面下の共有ボタンから「ホーム画面に追加」する

   <img src="./img/IMG_3205.png" width="300">
   <img src="./img/IMG_3213.png" width="300">
   <img src="./img/IMG_3214.png" width="300">

3. ホーム画面のアイコンから起動し、メニューで「通知を受信する」をオンにして許可する

   <img src="./img/IMG_3215.png" width="300">
   <img src="./img/IMG_3216.png" width="300">
   <img src="./img/IMG_3217.png" width="300">

4. 「テスト通知」で受信を確認する

### Windows・Android（専用アプリがおすすめ）

- **Windows**: 専用アプリ [Microsoft Store「まいちゃん通知」](https://apps.microsoft.com/detail/9NNMRJ7B5W77) の利用がおすすめです。ブラウザを開いていなくても通知を受け取れ、自動更新にも対応しています。
- **Android**: 専用アプリ（[ダウンロードページ](https://koinoyamai.love/download/#app-android)から APK をインストール）の利用がおすすめです。FCM プッシュ通知と配信アラームで、画面を閉じていてもロック中でも配信開始を見逃しません。

### PC・Android（ブラウザで受け取る場合）

アプリを入れずにブラウザで受け取る場合は以下の手順です。

1. https://koinoyamai.love/ を開く（Chrome 推奨。Brave / Firefox でも可）

   ![ホーム](./img/image.png)

2. メニューで「通知を受信する」をオンにし、プラットフォームごとに有効化する

   <img src="./img/image 2.png" width="300">

3. 「テスト通知を送信」で受信を確認する

Android では専用アプリがおすすめですが、Chrome のメニューから「ホーム画面に追加」で Web アプリ化（PWA）もできます。アプリ化した場合は、通知の管理がブラウザではなくアプリ単位の設定になります。

> テスト通知が届かない場合は、ブラウザ側でサイトの通知が許可されているか確認してください。Edge では通知が届かないことがあります。

## トラブルシューティング

- **通知が来ない**: 購読が切れていることがあります。通知を一度オフにして、オンにし直してください
- **遅延する**: プラットフォーム側の API 制限や障害、サーバーメンテナンスで遅れる場合があります

## 不具合報告

https://koinoyamai.love/report/ から送信できます。使用端末・ブラウザ・スクリーンショットがあると助かります。

## 開発者向け

- 構成・設計: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- AI 処理（議事録生成・検索・回答生成）: [docs/AI-PIPELINE.md](docs/AI-PIPELINE.md)
- 開発フロー: [docs/DEVELOPMENT-WORKFLOW.md](docs/DEVELOPMENT-WORKFLOW.md)
- セキュリティ: [docs/SECURITY.md](docs/SECURITY.md) / [プライバシーポリシー](https://koinoyamai.love/privacy/)

## ライセンス

MIT License（[LICENSE](LICENSE) を参照）。ただし `webui/mai-room/` の3Dモデル・部屋・動き・画像・BGM のデータは対象外です（[権利について](webui/mai-room/README.md)）。本サービスの利用は自己責任で行ってください。
