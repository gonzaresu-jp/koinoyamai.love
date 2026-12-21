# エージェント用ガード（層 1 の詳細）

AI エージェントが実行しようとするシェルコマンドと、ファイル読み書きツールの対象パスを、実行前に検査して
「止める（deny）/ ユーザーに確認する（ask）/ 通す（allow）」を判定する仕組み。
AGENTS.md §13 の「ルールを仕組みで守る 3 層」の **層 1** の詳細をここに置く。

判定の核はツール非依存にし、ツールごとの違いは薄いアダプタで吸収する。
ルールは 1 か所（`scripts/guard/guard-rules.txt`）で管理し、どのツールからでも同じ判定になる。

```
エージェントのツール呼び出し
  → 各ツールの hook がアダプタを呼ぶ（scripts/guard/adapters/）
  → アダプタがコマンド文字列 / 対象パスを取り出して核に渡す（scripts/guard/guard-check.sh）
  → 核が guard-rules.txt と照合して allow / deny / ask を返す
```

## 核（guard-check.sh）

```bash
bash scripts/guard/guard-check.sh 'git push --no-verify origin agent/x'  # → 終了コード 2（deny）
printf '%s' 'git status' | bash scripts/guard/guard-check.sh             # → 終了コード 0（allow）
bash scripts/guard/guard-check.sh --read 'config/.env'                   # → 2（読み取りツールの対象パス）
bash scripts/guard/guard-check.sh --write 'scripts/guard/guard-rules.txt' # → 2（書き込みツールの対象パス）
```

| 終了コード | 意味 | 標準出力 |
|---|---|---|
| 0 | allow | 空 |
| 2 | deny（判定できない場合もこちら。fail-closed） | 理由 |
| 3 | ask（ユーザーに確認してから実行。コマンドのみ） | 理由 |

- ルールファイルは既定で核と同じディレクトリの `guard-rules.txt`。環境変数 `GUARD_RULES` で差し替えできる（テスト用）。
  ファイルが無い・書式が壊れている・**有効なルールが 1 件も無い（空・コメントのみ）**場合はすべて止める（fail-closed）。
  「空なら全部通す」だと、ルールファイルを空にするだけで層 1 が無効になるため。
- 照合は**大文字小文字を区別しない**（Windows / macOS ではコマンド名・ファイル名・Git の設定キーが
  大文字小文字を区別しないため）。行末 `\` の継続行はつないでから照合する。
- **パスの正規化**（`--read` / `--write`）: `\` を `/` に揃え、`//`・`/./`・`..` を文字列として解決した形と元の形の**両方**で照合し、
  どちらかがルールに当たれば止める（`scripts/./guard/...`・`scripts//guard/...`・`scripts/ci/../guard/...`・`.git/./config` で
  すり抜けさせないため）。両方で照合するので、`scripts/guard/../../src/app.js` のように元の形が保護対象を通るパスも安全側で止まる。
  シンボリックリンクは解決しない（下の「限界と残件」）。
- コマンドのルール（シェル経由の書き込み）も、`scripts/<任意の階層>/guard` のように途中に `.`・`..`・空の階層を挟んだ表記を止める。
  そのため `scripts/` 配下の別の場所にある `guard` / `hooks` という名前のディレクトリへのシェル経由の書き込みも止まる（安全側）。
- **高速化（2 段照合）**: まず対象モードの全ルールを 1 本に結合して 1 回だけ照合し、大半の許可コマンドは
  サブプロセス 1 回で `allow` になる。ヒットしたときだけ `deny` → `ask` の順で理由を特定する。

## ルールの書き方（guard-rules.txt）

1 行 1 ルール：

```
deny|理由（エージェントに返る。| は書かない）|ERE 正規表現（行末まで。中で | を使ってよい）
ask|理由|ERE           … コマンド全文に照合
read-deny|理由|ERE     … 読み取りツールの対象パスに照合（ヒットで deny）
read-allow|理由|ERE    … 読み取りの例外（.env.example 等。read-deny より先に照合）
write-deny|理由|ERE    … 書き込み・編集ツールの対象パスに照合（ヒットで deny）
# コメント
```

- コマンド名の後ろには空白だけでなく `;` `&` `|` `)` や引用符も来るので、終端は `([[:space:];&|)'"]|$)` のように書く。
- ルールを足したら `scripts/ci/test-guard.sh` にも例を足して動作を確かめる（CI で毎回実行される）。
- **すべての `gh pr merge` を ask にしている理由**: ガードはコマンド文字列しか見られず、その PR が
  「感度の高い変更」（AGENTS.md §13）かどうかを判定できない。そのため安全側に倒し、すべてのマージで確認を求める。
- **`.env` 等の表示を deny にしている理由**: 秘密値の表示は AGENTS.md §2・§3 で Never。承認があっても会話ログに残るため、
  ask ではなく deny にしている（値の確認が必要なら人間が自分の端末で見る）。複製・リンク（`cp .env ...`）は
  別名経由の読み取りにつながるため ask。

## ファイル読み書きツールの検査と、秘密ファイル保護の対応表

シェルのガードだけでは、エージェントのファイル読み取りツール（`Read` / `read_file` 等）による秘密ファイルの参照や、
編集ツールによるガード自体の書き換えは止められない。ツールごとに次で補う。

| ツール | 読み取りの制限（秘密ファイル） | 書き込みの制限（ガード・設定） | 根拠・備考 |
|---|---|---|---|
| Claude Code | `.claude/settings.json` の `permissions.deny` の `Read(...)` | 同 `Edit(...)`（全編集ツールに効く） | `Read` の拒否は Grep / Glob にも「ベストエフォートで」適用される。`Grep(path)` / `Write(path)` の形のルールは効かない（公式ドキュメント） |
| Gemini CLI | アダプタが `read_file` 等の対象パスを `--read` で照合 ＋ `.geminiignore` | アダプタが `write_file` / `replace` を `--write` で照合 | `.geminiignore` はそれに対応したツールだけが従う |
| Antigravity | アダプタが `read_file`（旧 `view_file`）の `Path` 等を照合 | アダプタが `write_file` / `edit_file` 等を照合 | matcher は正規表現（公式ドキュメント） |
| opencode | プラグインが `read` / `grep` / `glob` / `list` の対象パスを照合 | `edit` / `write` / `patch` の対象パスを照合 | ツール名・引数名は版で変わりうる（下の「限界と残件」） |
| Cursor | `.cursorignore` | 未対応（シェル経由の書き込みは層 1 のコマンドルールで止める） | ファイル読み書きの hook は裏取りできていない |
| Codex CLI | 未対応 | 未対応（シェル経由の書き込みは止める） | `apply_patch` 等の hook の挙動を裏取りできていない |

秘密ファイルとして扱う範囲（どのファイル・設定でも同じ範囲にそろえる。`scripts/ci/test-guard.sh` が一致を確かめる）:

| 種類 | パターン | `.gitignore` / `.cursorignore` / `.geminiignore` | `.claude/settings.json` | `guard-rules.txt`（コマンド / read-deny） | `scripts/ci/check.sh`（追跡検知） |
|---|---|---|---|---|---|
| 環境変数ファイル | `.env`、`.env.*`（`.env.example` / `.sample` / `.template` を除く）、`.envrc` | ○ | ○（既知の接尾辞と `.env.*.local` を列挙。`.env.example` は読めるようにする） | ○ | ○ |
| 秘密鍵・証明書ストア | `*.pem`、`*.key`、`*.p12`、`*.pfx`、`*.jks`、`*.keystore`、`id_rsa*` / `id_dsa*` / `id_ecdsa*` / `id_ed25519*` | ○ | ○ | ○ | ○（`*.pub` は除く） |
| 認証ファイル | `.npmrc`、`.pypirc`、`.netrc`、`_netrc`、`credentials.json`、`service-account*.json` | ○ | ○ | ○ | ○ |

トークンを含まない `.npmrc` 等をコミットする場合は、`.gitignore` の該当行を外し、`check.sh` の検知は
`.secret-scan-ignore` にパスを書いて除外する（`.secret-scan-ignore` は CODEOWNERS の保護対象で、エージェントからは編集できない。人間が書く）。

## アダプタの対応状況

| ツール | 設定ファイル | イベント | 入力の場所 | ask の扱い | 備考 |
|---|---|---|---|---|---|
| Claude Code | `.claude/settings.json` | PreToolUse（matcher: Bash） | `tool_input.command` | そのまま ask を返す | ファイル読み書きは `permissions.deny`（`Read(.env)` 系・ガード/設定への `Edit(...)` 拒否）。`Bash(git push --no-verify:*)` も併記 |
| Codex CLI | `.codex/hooks.json` | PreToolUse（matcher: Bash） | `tool_input.command` | **deny に倒す**（hook は ask 非対応） | プロジェクトの hook は `/hooks` でレビュー・信頼しないと実行されない |
| Cursor | `.cursor/hooks.json` | beforeShellExecution | トップレベルの `command` | そのまま ask を返す | `failClosed: true`。`.cursorignore` で秘密ファイルも除外 |
| Gemini CLI | `.gemini/settings.json` | BeforeTool（シェル + 読み書きツール） | `tool_input.command` / パス系フィールド | **deny に倒す**（allow / deny のみ） | 標準出力は JSON のみ |
| opencode | `.opencode/plugins/agent-guard.js` | tool.execute.before | `output.args.command` / パス系フィールド | **deny に倒す**（throw のみ） | V1 プラグイン方式。worktree ルート基準で核を解決 |
| Antigravity CLI / App | `.agents/hooks.json` | PreToolUse（run_command + 読み書きツール） | `toolCall.args.CommandLine` / `Path` 等 | **force_ask に変換** | `command` は `.agents/` 基準の相対パス（`../scripts/...`）で解決されるため Node 製アダプタ `antigravity.js` を指定（Windows PowerShell の CP932 / UTF-8 BOM 問題も回避。2026-11-29 実測）。核は POSIX では bash、Windows では Git Bash を使用 |

**fail-closed の方針**: シェル実行ツールの呼び出しでコマンドのフィールドが欠落・null・文字列以外なら、
どのアダプタも deny を返す（ツールの仕様変更でキー名が変わったときに全コマンドが素通しになるのを防ぐ）。
ファイル読み書きツールも同じで、**対象ファイルが必須のツールで対象パスが 1 件も取れなければ deny** にする
（Gemini CLI の `read_file` / `read_many_files` / `write_file` / `replace`、Antigravity の読み書きツールすべて、
opencode の `read` / `write` / `edit` / `patch` / `apply_patch` / `multiedit`）。パス省略が正常な検索・一覧系
（Gemini CLI の `grep_search` / `search_file_content` / `glob` / `list_directory`、opencode の `grep` / `glob` / `list`）だけは、
パスが無ければ作業ディレクトリが対象になるとみなして通す（ディレクトリ単位の検索で秘密ファイルを読める限界は下の「限界と残件」）。
Gemini CLI と Antigravity は hook の異常終了・不正な JSON を「許可」として続行する（各公式ドキュメント）ため、
アダプタは拒否を必ず「exit 0 ＋ deny の JSON」で返す。

各ツールの hook 仕様の参照先:
- Claude Code: <https://code.claude.com/docs/en/hooks> / <https://code.claude.com/docs/en/permissions>
- Codex CLI: <https://developers.openai.com/codex/hooks>
- Cursor: <https://cursor.com/docs/hooks>
- Gemini CLI: <https://geminicli.com/docs/hooks/reference/> / <https://geminicli.com/docs/reference/tools/>
- opencode: <https://opencode.ai/docs/plugins/> / <https://opencode.ai/docs/tools/>
- Antigravity: <https://antigravity.google/docs/hooks>

### 止められたときのエージェントの動き（AGENTS.md §2）

- 拒否メッセージは全アダプタで共通の文言にしている（`scripts/guard/adapters/lib.sh` の `GUARD_HINT_*`。
  Node 製アダプタにも同じ文を置く）。
- **表記・経路を変えて再試行しない**（大文字小文字・別コマンド・スクリプト経由などで回避しようとしない）。
- Codex CLI / Gemini CLI / opencode では、本来 ask の操作も deny として止まる。**ユーザーがチャットで承認しても、
  hook は同じコマンドを再び止める**ため、エージェントからは実行できない。実行すべき**完全なコマンド・理由・影響範囲**を
  示して、ユーザーに自分の端末で手動実行してもらう。
- Claude Code / Cursor / Antigravity の ask（force_ask）はツールの確認ダイアログでユーザーが判断する。

## ガード自体を直すとき（正規の手順）

エージェントはガード・フック・エージェント設定・秘密値検査の基準（`scripts/ci/secret-scan.sh`・`.secret-scan-ignore`）・`.git/` を
直接書き換えられない（シェル経由は `guard-rules.txt` の deny、
編集ツール経由は `write-deny` と `.claude/settings.json` の `Edit(...)` 拒否が止める）。ガードを書き換えるだけで
すべての保護を外せてしまうため（AT-01）。正当な修正は次のどれかで行う:

1. **人間が直す**: エージェントは変更案（差分）を提示するだけにし、人間が自分のエディタで適用してコミットする。
2. **人間が一時的に制限を外す**: 人間が手元で `.claude/settings.json` の該当 `Edit(...)` 行や
   `guard-rules.txt` の該当行を一時的に外してからエージェントに作業させ、作業後に元へ戻す。
   戻したことを `git diff origin/main -- .claude/settings.json scripts/guard/guard-rules.txt` で確かめる
   （外したままコミットしない）。
3. どちらの場合も、変更は**感度の高い変更**として PR ＋ 独立レビュー ＋ CODEOWNERS のレビューを通す（AGENTS.md §13）。

`core.hooksPath` の設定は `bash scripts/setup.sh` で行う（エージェントの `git config core.hooksPath ...` は止める）。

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
- **未信頼のブランチ・PR をチェックアウトした作業ツリーでは、そのツリーの hook / プラグインを信頼しない**
  （PR 側が書き換えた hook が自動実行されうる。AGENTS.md §15・`docs/REVIEW-GUIDE.md`）。

## 限界と残件

フックは層 1 にすぎない。次を前提に運用する：
- 対応ツール以外のエージェント、人間のターミナル、別経路の実行は止まらない。
- **ブラックリスト照合の原理的限界**: 変数経由・エンコード・別名・ラッパースクリプト・インタプリタ内で組み立てた
  コマンド等は止めきれない。秘密ファイルの読み取りも、シンボリックリンク・コピー・未知のコマンド・グロブ指定
  （`read_many_files` の `**/*` 等）・ディレクトリ単位の検索（`grep_search` で `.env` を含むディレクトリを検索）で
  すり抜けうる。**秘密値は作業ツリーに置かない**運用（AGENTS.md §3）が根本対策。
  ガード自体の書き換えも、保護対象を指すシンボリックリンク・ジャンクション経由のパスや、引用符で区切った表記
  （`scripts/"guard"/...`）までは止めきれない（パスの正規化は文字列操作のみで、実在のファイルは見ない）。
- **ブランチ名を省略した `git push`**（現在のブランチが `main` のときの `git push` / `git push origin HEAD`）は、
  核がコマンド文字列しか受け取らず現在のブランチを知らないため層 1 では止めない。層 2（pre-push は実際の push 先 ref を
  見て止める）とサーバー側のブランチ保護が受け持つ。
- **Codex CLI**: `.codex/hooks.json` は `$(git rev-parse --show-toplevel)` でアダプタの場所を決めている（Codex のドキュメントの
  例と同じ形）。hook はセッションの作業ディレクトリで実行され、プロジェクトルートを指す環境変数は文書化されていない
  （2026-12-21 時点で確認）。そのため、リポジトリ内にネストした別リポジトリや別の Git リポジトリの中で Codex を
  動かすと、そちらの `scripts/guard/adapters/codex.sh` が実行されうる（無ければ起動失敗。Codex は hook の失敗で
  ツール呼び出しを続行しうる）。前提: Codex はこのリポジトリのルート（またはネストしたリポジトリを含まないサブディレクトリ）で使う。
- **Gemini CLI**: `$GEMINI_PROJECT_DIR` は Gemini CLI 自身が置換時にシェル用のエスケープ（必要ならクォート）を付ける
  （gemini-cli のソース `hookRunner.ts` / `shell-utils.ts` で確認）。そのため `settings.json` ではクォートしない
  （クォートすると空白等を含むパスで二重に引用されて起動できない）。Windows では hook が PowerShell で実行されるため
  `.sh` を直接起動できるかは未確認。
- **opencode**: V2 のドキュメントではシェルツールが `shell`、プラグイン API が `event.tool` / `event.input` の形になっている。
  プラグインは V1 の `tool.execute.before(input, output)` の形で、シェルは `bash` / `shell` の両方を見るが、
  V2 環境での実動作と読み取りツールの引数名（`filePath` / `path`）は裏取りできていない。
- **Antigravity**: 現行ドキュメントの読み書きツール名は `read_file` / `write_file` / `edit_file`。旧名（`view_file` 等）も
  matcher に含めている。reviewer サブエージェントの `tools:` に書いたツール名（`view_file` 等）が現行版で有効かは未確認
  （ドキュメントは未対応の名前でサブエージェントが止まりうると注意している）。
- **Cursor**: ファイル読み取りの hook と `failClosed` の厳密な挙動は、公式ドキュメントが別ホストへ移転していて裏取りできていない。
- hook・ルール・CI を書き換えれば無力化できるため、それらの変更は感度の高い変更として PR と独立レビューと
  CODEOWNERS を通す（AGENTS.md §13）。

下層の砦（ツール不問で効く）：
- 層 2: `scripts/hooks/pre-push` — 保護ブランチ（固定。環境変数では変えられない）への push と、送信コミット中の秘密値を止め、
  送信するコミットの内容に対して `check.sh` を実行する。秘密値の検査も `check.sh` も**送信するコミットに入っている**
  `secret-scan.sh`・`check.sh`・`.secret-scan-ignore` で行う（作業ツリーと送信内容が違う、またはこれらの内容が
  送信するコミットと違えば一時 worktree で検査する。未コミットの書き換えで検査を痕跡なく外させないため）。
- 層 3: `scripts/ci/check.sh`（CI）— フックを入れ忘れたクローンでも最後に止まる（ガードの判定テストも含む）。
  ただし PR 側の `check.sh` / `.secret-scan-ignore` を書き換えれば CI も緑にできる。CI は検査・ガード自体の変更に
  警告を出すだけなので、**強制力は CODEOWNERS とブランチ保護**が担う。
- GitHub のブランチ保護 — PR 必須・force push 禁止・削除禁止をサーバー側で強制する。
  ただし本リポジトリは日次 data 自動 push のため `enforce_admins=false` で、管理者権限では
  直接 push が技術上可能（`docs/DEVELOPMENT-WORKFLOW.md`）。規約として PR 運用を守る。
