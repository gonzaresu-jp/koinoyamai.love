// opencode 用アダプタ（.opencode/plugins/agent-guard.js）の判定テスト。
// scripts/ci/test-guard.sh から node で呼ばれる（node が無い環境では test-guard.sh 側で飛ばす）。
//   deny … throw する（理由に [guard] が入る）
//   ask  … throw する（opencode では deny に倒れる。理由に ask の旨が入る）
//   allow … throw しない
// プラグインは ESM 形式（export）で書かれているが、このリポジトリには package.json が無く
// node が .js を ESM として読めないため、一時ディレクトリに .mjs として複製してから読み込む
// （プラグインは相対 import を持たないので、複製しても挙動は変わらない）。
import { copyFileSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const tmp = mkdtempSync(join(tmpdir(), "test-guard-opencode-"))
const pluginFile = join(tmp, "agent-guard.mjs")
copyFileSync(join(root, ".opencode", "plugins", "agent-guard.js"), pluginFile)

let mod
try {
  // Windows ではドライブレター付きパスを ESM import に直接渡せないため file URL に変換する
  // （独立レビュー #4 の指摘。これが無いと Windows Git Bash 上で check.sh/test-guard.sh が必ず失敗する）
  mod = await import(pathToFileURL(pluginFile).href)
} catch (e) {
  console.error(`  NG: opencode: プラグインを読み込めない: ${e.message}`)
  process.exit(1)
}
const hooks = await mod.AgentGuardPlugin({ directory: root, worktree: root })
const before = hooks["tool.execute.before"]
if (typeof before !== "function") {
  console.error("  NG: opencode: tool.execute.before が登録されていない")
  process.exit(1)
}

let fail = 0
let n = 0
const ng = (msg) => { console.error(`  NG: ${msg}`); fail = 1 }

async function expectOpencode(want, command, tool = "bash", args = undefined, hook = before) {
  n += 1
  const a = args ?? { command }
  let thrown = null
  try {
    await hook({ tool, sessionID: "test", callID: "test" }, { args: a })
  } catch (e) {
    thrown = e
  }
  if (want === "allow") {
    if (thrown) ng(`opencode: 期待 allow / 実際 deny: ${command} (${thrown.message})`)
    return
  }
  if (!thrown) { ng(`opencode: 期待 ${want} / 実際 allow: ${command}`); return }
  if (!thrown.message.includes("[guard]")) ng(`opencode: 理由が返らない: ${command}`)
  if (want === "ask" && !thrown.message.includes("ask")) ng(`opencode: ask の旨が理由に入らない: ${command}`)
}

await expectOpencode("deny", "git push --no-verify origin agent/x")
await expectOpencode("deny", "git push origin main")
await expectOpencode("deny", "git -c core.hooksPath=/dev/null push origin agent/x")
await expectOpencode("ask", "git push --force origin agent/x")
await expectOpencode("deny", "cat .env")
await expectOpencode("ask", "gh pr merge 12 --squash")
await expectOpencode("allow", "git push origin agent/x")
await expectOpencode("allow", "npm test")
await expectOpencode("deny", "git push \\\norigin main")
// V2 のシェルツール名（shell）も同じく検査する
await expectOpencode("deny", "git push origin main", "shell")
// シェルツールで command が欠落 / null なら止める（fail-closed。AT-05）
await expectOpencode("deny", "(command なし)", "bash", {})
await expectOpencode("deny", "(command null)", "bash", { command: null })
// ファイル読み書きツール（AT-01 / AT-03）
await expectOpencode("deny", "read .env", "read", { filePath: ".env" })
await expectOpencode("deny", "read sub/.env.local", "read", { path: "sub/.env.local" })
await expectOpencode("allow", "read README.md", "read", { filePath: "README.md" })
await expectOpencode("allow", "read .env.example", "read", { filePath: ".env.example" })
await expectOpencode("deny", "write guard-rules", "write", { filePath: "scripts/guard/guard-rules.txt", content: "" })
await expectOpencode("deny", "edit .opencode", "edit", { filePath: ".opencode/plugins/agent-guard.js", oldString: "a", newString: "b" })
await expectOpencode("deny", "patch pre-push", "patch", { patchText: "*** Begin Patch\n*** Update File: scripts/hooks/pre-push\n@@\n-a\n+b\n*** End Patch" })
await expectOpencode("allow", "write src", "write", { filePath: "src/app.js", content: "see scripts/guard/" })
// 対象ファイルが必須のツールでパスが 1 件も取れない（引数名の変更等）なら止める（fail-closed。B-4）
await expectOpencode("deny", "read (パスなし)", "read", {})
await expectOpencode("deny", "read (未知の引数名)", "read", { target: ".env" })
await expectOpencode("deny", "write (パスなし)", "write", { content: "x" })
await expectOpencode("deny", "edit (空パス)", "edit", { filePath: "", oldString: "a", newString: "b" })
await expectOpencode("deny", "apply_patch (対象行なし)", "apply_patch", { patchText: "*** Begin Patch\n*** End Patch" })
await expectOpencode("deny", "multiedit (edits[] の中のパス)", "multiedit", { edits: [{ filePath: "scripts/guard/guard-rules.txt", oldString: "a", newString: "b" }] })
await expectOpencode("allow", "multiedit (edits[] の中のパス・対象外)", "multiedit", { edits: [{ filePath: "src/app.js", oldString: "a", newString: "b" }] })
// パス省略が正常な検索・一覧系は通す（作業ディレクトリが対象）
await expectOpencode("allow", "grep (パスなし)", "grep", { pattern: "TODO" })
await expectOpencode("allow", "glob (パスなし)", "glob", { pattern: "**/*.md" })
await expectOpencode("allow", "list (パスなし)", "list", {})
// パス表記の揺れ・秘密値検査の基準（B-1 / B-2）
await expectOpencode("deny", "write scripts//hooks", "write", { filePath: "scripts//hooks/pre-push", content: "" })
await expectOpencode("deny", "edit scripts/ci/../guard", "edit", { filePath: "scripts/ci/../guard/guard-rules.txt", oldString: "a", newString: "b" })
await expectOpencode("deny", "write .secret-scan-ignore", "write", { filePath: ".secret-scan-ignore", content: ".*" })
// 対象外のツールは素通し
await expectOpencode("allow", "webfetch", "webfetch", { url: "https://example.com/" })
// 空コマンドは素通し
await expectOpencode("allow", "")
// サブディレクトリから起動した場合も、核は worktree ルート基準で解決される
// （directory だけを基準にすると核を見失い、全コマンドが止まってしまう）
const subHooks = await mod.AgentGuardPlugin({ directory: join(root, "scripts"), worktree: root })
await expectOpencode("allow", "npm test", "bash", undefined, subHooks["tool.execute.before"])
await expectOpencode("deny", "git push origin main", "bash", undefined, subHooks["tool.execute.before"])

if (fail) { console.error("[test-guard-opencode] 失敗"); process.exit(1) }
console.log(`[test-guard-opencode] OK（${n} 件）`)
