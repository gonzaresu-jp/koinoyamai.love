# エージェント用ガード（層 1 の詳細）

AI エージェントが実行しようとするシェルコマンドを、実行前に検査して
「止める（deny）/ ユーザーに確認する（ask）/ 通す（allow）」を判定する仕組み。
AGENTS.md §13 の「ルールを仕組みで守る 3 層」の **層 1** の詳細をここに置く。

判定の核はツール非依存にし、ツールごとの違いは薄いアダプタで吸収する。
ルールは 1 か所（`scripts/guard/guard-rules.txt`）で管理し、どのツールからでも同じ判定になる。

```
エージェントのコマンド
  → 各ツールの hook がアダプタを呼ぶ（scripts/guard/adapters/）
  → アダプタがコマンド文字列を取り出して核に渡す（scripts/guard/guard-check.sh）
  → 核が guard-rules.txt と照合して allow / deny / ask を返す
```

## 核（guard-check.sh）

```bash
bash scripts/guard/guard-check.sh 'git push --no-verify origin agent/x'  # → 終了コード 2（deny）
printf '%s' 'git status' | bash scripts/guard/guard-check.sh             # → 終了コード 0（allow）
```

| 終了コード | 意味 | 標準出力 |
|---|---|---|
| 0 | allow | 空 |
| 2 | deny（判定できない場合もこちら。fail-closed） | 理由 |
| 3 | ask（ユーザーに確認してから実行） | 理由 |

- ルールファイルは既定で核と同じディレクトリの `guard-rules.txt`。環境変数 `GUARD_RULES` で差し替えできる。
  ファイル自体が無い場合は止める（fail-closed）が、ファイルがあって空（コメントのみ）の場合は
  「ルール無し」として通す。
- 照合はコマンド全文に対して行う。行末 `\` の継続行はつないでから照合する。
- **高速化（2 段照合）**: まず全ルールの正規表現を 1 本に結合して `grep -Eq` を 1 回だけ走らせる。
  通常の許可コマンド（大半のコマンド）はサブプロセス 1 回で即座に `allow` で終了し、
  壊れた正規表現も初回で必ず検出して fail-closed に倒れる。ヒットしたときだけ `deny` → `ask` の順で理由を特定する。

## ルールの書き方（guard-rules.txt）

1 行 1 ルール：

```
deny|理由（エージェントに返る。| は書かない）|ERE 正規表現（行末まで。中で | を使ってよい）
ask|理由|ERE 正規表現
# コメント
```

- 照合対象は「エージェントが書いたコマンド全文」。コマンド名の後ろには空白だけでなく
  `;` `&` `|` `)` や引用符も来るので、終端は `([[:space:];&|)'"]|$)` のように書く。
- ルールを足したら `scripts/ci/test-guard.sh` にも例を足して動作を確かめる。
- 限界：正規表現による照合なので、変数経由・URL エンコード・別名コマンド等は止めきれない。
  止めきれない前提で、層 2（pre-push）・層 3（CI）・ブランチ保護と組み合わせる。

## ファイル読み取りツール側の防御（`.env` 保護）

シェルコマンドのガードだけでは、エージェントのファイル読み取りツール（`Read` / `view_file` 等）による
`.env` の直接参照は止められない。対応ツールではファイルアクセス制限を併用する:

- **Claude Code**: `.claude/settings.json` の `permissions.deny` に `Read(.env)`・`Read(.env.local)`・`Read(.env.production)` 等および `Read(**/*.pem)`・`Read(**/*.key)` を設定（`.env.example` は読める）。
- **Cursor**: ルート直下の `.cursorignore` で `.env`・`.env.*`（`!.env.example`）・`*.pem`・`*.key`・`id_rsa*` を除外。
- その他のツールでは、秘密値をリポジトリ内に置かない運用と `secret-scan.sh`（層 2・3）で補う。

## アダプタの対応状況

| ツール | 設定ファイル | イベント | 入力のコマンドの場所 | ask の扱い | 備考 |
|---|---|---|---|---|---|
| Claude Code | `.claude/settings.json` | PreToolUse（matcher: Bash） | `tool_input.command` | そのまま ask を返す | `permissions.deny` に `Bash(git push --no-verify:*)` と `Read(.env)` 系を併記 |
| Codex CLI | `.codex/hooks.json` | PreToolUse（matcher: Bash） | `tool_input.command` | **deny に倒す**（allow / deny のみ） | プロジェクトの hook は `/hooks` でレビュー・信頼しないと実行されない |
| Cursor | `.cursor/hooks.json` | beforeShellExecution | トップレベルの `command` | そのまま ask を返す | `failClosed: true` を設定。`.cursorignore` で秘密ファイルも除外 |
| Gemini CLI | `.gemini/settings.json` | BeforeTool（matcher: run_shell_command） | `tool_input.command` | **deny に倒す**（allow / deny のみ） | 標準出力は JSON のみ |
| opencode | `.opencode/plugins/agent-guard.js` | tool.execute.before（bash ツール） | `output.args.command` | **deny に倒す**（throw のみ） | V1 プラグイン方式。worktree ルート基準で核を解決 |
| Antigravity CLI / App | `.agents/hooks.json` | PreToolUse（matcher: run_command） | `toolCall.args.CommandLine` | **force_ask に変換** | `.agents/hooks.json` の `command` は `.agents/` を基準に相対パス（`../scripts/...`）で解決されるため、Node 製アダプタ `antigravity.js` を指定（Windows PowerShell の CP932 / UTF-8 BOM 問題も回避。2026-11-29 実測）。核は POSIX では bash、Windows では Git Bash を使用 |

各ツールの hook 仕様の参照先:
- Claude Code: <https://code.claude.com/docs/en/hooks>
- Codex CLI: <https://developers.openai.com/codex/hooks>
- Cursor: <https://cursor.com/docs/hooks>
- Gemini CLI: <https://geminicli.com/docs/hooks/reference/>
- opencode: <https://opencode.ai/docs/plugins/> / <https://opencode.ai/docs/build/plugins/migrate-v1>
- Antigravity: <https://antigravity.google/docs/hooks>

ask を deny に倒すツールでは、deny の理由に「本来は ask だが、このツールは hook からの確認に対応していないため止めた」と書く。
エージェントは回避せず、理由を添えてユーザーに判断を仰ぐ（AGENTS.md §13）。人間がターミナルで直接実行すれば済む操作がほとんどである。

Antigravity CLI は decision に ask と force_ask の両方を持つ。素の ask は「Always Allow」の
保存済み許可を尊重するため、一度許可すると次回から素通りしうる。force_ask は保存済みの許可を
無視して毎回確認する。ガードの ask は「毎回ユーザーが判断する」操作（PR のマージ、強制 push 等）の
ためのものなので、アダプタは ask を force_ask に変換する。

## 有効化

- Claude Code / Cursor / Gemini CLI: 設定ファイルがリポジトリに入っていれば読み込み時に認識される（プロジェクト信頼を求められたら内容を確認して許可）。
- Codex CLI: プロジェクトの `.codex` レイヤーを信頼し、`/hooks` で hook をレビュー・信頼する。
- opencode: `.opencode/plugins/agent-guard.js` が入っていれば起動時に自動読み込みされる。プラグインは
  worktree のルートを基準に核のパスを解決する（サブディレクトリから起動してもプラグインは読み込まれるため、
  作業ディレクトリ基準では核を見失う）。
- Antigravity CLI / App: `.agents/hooks.json` が読み込まれる（`/hooks` で確認可）。実行には `node`（Windows では加えて Git Bash）が必要。
- bash 製アダプタと核には実行権限が必要。**本リポジトリでは git に実行ビット付き（100755）で記録している**
  （新しく足すときは `git update-index --chmod=+x`。テンプレートの 644＋`scripts/setup.sh` による chmod 方式は、
  マージ時にサーバー作業ツリーの実行ビットが外れて Cursor / Gemini CLI のアダプタが壊れるため採らない）。
  特に Cursor / Gemini CLI はアダプタのパスを直接実行するので、実行ビットが無いと動かない。
  Antigravity のアダプタは Node 製のため実行ビットは不要（Windows でも同じ command で動く）。

## 限界と下層の砦

フックは層 1 にすぎない。次を前提に運用する：
- 対応ツール以外のエージェント、人間のターミナル、別経路の実行は止まらない。
- 正規表現の照合は迂回されうる（変数経由、エンコード、ラッパースクリプト等）。
- hook 自体を書き換えれば無力化できる。だから hook とルールの変更は感度の高い変更として
  PR と独立レビューを通す（AGENTS.md §13）。

下層の砦（ツール不問で効く）：
- 層 2: `scripts/hooks/pre-push` — 保護ブランチへの push と、送信コミット中の秘密値を止める。
- 層 3: `scripts/ci/check.sh`（CI）— フックを入れ忘れたクローンでも最後に止まる
  （秘密値の検出・ガードの判定テスト・pre-push の判定テスト・プロジェクトの検査・回帰テストを含む）。
- GitHub のブランチ保護 / ruleset — PR 必須・force push 禁止をサーバー側で強制する
  （`docs/DEVELOPMENT-WORKFLOW.md` 参照）。
