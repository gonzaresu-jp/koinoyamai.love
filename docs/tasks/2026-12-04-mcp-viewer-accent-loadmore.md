# タスク: MCP ビューアのテーマカラー変更と「もっと見る」対応

対象: このワークツリー（koinoyamai.love、ブランチ agent/mcp-ui-accent-loadmore）
前提: 本番・staging ツリーには触れない。マージはしない（PR 作成まで）。

## 背景
- MCP Apps ビューア（`mcp-app/`）のアクセントカラー #e0538c を、まいちゃんのテーマカラー **#b11e7c** に変えたい（オーナー指定）。
- ビューアにはページネーションが無く、検索結果・最近の配信は最初の1ページしか見られない。全件見たい利用者のために「もっと見る」ボタンが要る。

## 変更1: テーマカラー（mcp-app/viewer.css）
- `--mv-accent: #e0538c;` → `--mv-accent: #b11e7c;`
- `--mv-accent-soft: rgba(224, 83, 140, 0.14);` → `--mv-accent-soft: rgba(177, 30, 124, 0.14);`
- 他の色は触らない。

## 変更2: サーバー側 — get_recent_streams に offset を追加（routes/mcp.js）
- inputSchema に `offset: z.number().int().min(0).optional().describe("取得開始位置（既定 0）")` を追加。
- ハンドラで `const offset = args.offset ?? 0;` とし、スナップショット経路は `querySnapshotVideos(snap, { category, sort: "stream_at_desc", limit, offset })`、上流経路は `/api/videos` の offset パラメータに渡す（現在は両方とも 0 固定）。
- search_archive には既に offset があるので変更しない。

## 変更3: ビューア側 — 「もっと見る」ボタン（mcp-app/viewer.mjs、必要なら viewer.css）
現状の構造: `renderSearchView` / `renderRecentStreamsView` がグリッドを描画し、`app.callServerTool` 経由の再検索（`runTool`）が既にある。これを土台にページングを追加する。

要件:
- 検索ビューと最近の配信ビューの両方に、グリッドの下へ「もっと見る」ボタンを出す。出す条件: ホストが serverTools に対応している（`canCallServerTools()` が true）かつ、まだ続きがある（`shown < total`。total が不明な場合は「直前のページが limit 件返ってきた」ことを続きありの目安にする）。
- クリック時の動作:
  - ボタンを無効化し「読み込み中…」表示にする（二重クリック防止）。
  - 検索: 現在の検索条件（`lastInputArgs` 相当）＋ `limit` は現在のページサイズ、`offset` は次ページ位置で `search_archive` を呼ぶ。offset は limit 単位で進める（結果が配信単位にグルーピングされるため、表示側で video_id の重複は除く）。
  - 最近の配信: `{ category, limit, offset }` で `get_recent_streams` を呼ぶ。offset は表示済み件数ぶん進める。
  - 返ってきたカードを既存グリッドへ**追加描画**する（全体を再描画しない）。カード生成は既存の描画コードを関数に切り出して再利用すること。
  - メタバーの「全 X 件中 Y 件表示」の Y を累計に更新する。
  - 続きが無くなったらボタンを消す。
  - エラー時はリストを壊さず、ボタンを再有効化してボタン付近に小さくエラーを出す。
- 戻る履歴（viewHistory）との整合: 追加読み込みした結果は currentState のデータにも反映し、詳細から戻ったときに読み込み済みの件数が保たれるようにする。
- CSS: `.mv-loadmore`（中央寄せのバ
...[truncated 943 chars]