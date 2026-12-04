# MIT ライセンスをリポジトリ全体に追加

## 目的
SignPath（OSS 向け無料コード署名）の申請条件である「OSI 承認ライセンス」を満たすため、
リポジトリルートに MIT ライセンスを追加する。本人の決定：MIT をリポジトリ全体に適用。

## 作業
- リポジトリルートに `LICENSE` ファイルを新規作成し、以下の MIT ライセンス全文を
  そのまま入れる（改行・文言を変えない）：

```
MIT License

Copyright (c) 2025-2026 Honna Yuzuki

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

- README.md にライセンスへの言及が無ければ、末尾に短い節を1つ追加する：
  「## ライセンス\n\nMIT License（[LICENSE](LICENSE) を参照）」程度。既に言及があれば変更しない。

## 範囲外
- updatelogs への追加はしない（サイトのユーザー向け変更ではないため）。
- 他ファイルの変更、テスト実行は不要（ドキュメントのみの変更）。

## 完了条件
- ブランチにコミットして push し、PR を作成する（マージはしない）。
- PR 本文に「SignPath 申請条件のため」と目的を書く。
