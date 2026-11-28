// Antigravity 用アダプタ（PreToolUse / run_command）: 入力 JSON の toolCall.args.CommandLine を
// 取り出し、核（scripts/guard/guard-check.sh）の判定を Antigravity の形式で返す（docs/GUARD.md）。
//   出力は {"decision": "allow|deny|force_ask", "reason": ...} の JSON。
//   Antigravity は標準出力を JSON として読むため、標準出力には JSON 以外を出さない。
//   核の ask は force_ask に変換する。素の ask は「Always Allow」の設定で素通りしうるが、
//   force_ask は保存済みの許可を無視して毎回確認する（公式ドキュメントの定義）。
//   ガードの ask は「毎回ユーザーが判断する」操作のためのもの（AGENTS.md §13）なので、
//   キャッシュされた許可で素通りさせない force_ask が意味に合う。
//   判定できない場合は deny を返す（fail-closed）。
//
// なぜ bash アダプタ（旧 antigravity.sh）ではなく Node なのか（2026-11-29 の事故の教訓）:
//   Antigravity App（Windows）は hook の command を PowerShell で実行するため、
//   "./scripts/.../antigravity.sh" は .sh を実行できずに落ちた。その際 PowerShell が
//   CP932（Shift_JIS）の日本語エラーを stderr に出し、language_server がそれを
//   protobuf の文字列フィールドへ入れようとして invalid UTF-8 で marshal に失敗し、
//   エラー状態が UI に届かず画面が Working のまま固まった。
//   "node <file>.js" は PowerShell でも POSIX シェルでも同じ形で実行でき、
//   このアダプタ自身の出力は常に UTF-8 の JSON だけなので、同じ詰まり方が起きない。
//   核の実行に使う bash は、Windows では Git Bash を明示的に探す
//   （PATH の bash は WSL で、起動警告が stderr に出るうえネットワークドライブを
//    見られないことがあるため使わない）。Git Bash が無ければ fail-closed で止める。
"use strict";

const { spawnSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const { join, dirname } = require("node:path");

const ADAPTER = "scripts/guard/adapters/antigravity.js";

function emit(decision, reason) {
  if (decision === "allow") {
    process.stdout.write('{"decision":"allow"}\n');
  } else {
    process.stdout.write(JSON.stringify({ decision, reason }) + "\n");
  }
}

function failClosed(detail) {
  emit("deny", `[guard] ${detail}のため、安全側に倒してこのコマンドを止めました（${ADAPTER}）`);
  process.exit(0);
}

function findBash() {
  if (process.platform !== "win32") return "bash";
  const candidates = [
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function main() {
  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => { raw += d; });
  process.stdin.on("end", () => {
    let input;
    try {
      // PowerShell 5.1 のパイプライン等が UTF-8 BOM を付ける環境でも読めるように落とす。
      input = JSON.parse(raw.replace(/^\uFEFF/, ""));
    } catch {
      failClosed("フックの入力（JSON）を解析できない");
      return;
    }
    // matcher は hooks.json 側（run_command）で絞るが、二重に確かめる。
    // コマンド実行以外のツールはこのガードの対象外なので素通しする。
    const toolName = input && input.toolCall ? input.toolCall.name : undefined;
    if (typeof toolName === "string" && toolName !== "" && toolName !== "run_command") {
      emit("allow");
      return;
    }
    const cmd = input && input.toolCall && input.toolCall.args
      ? input.toolCall.args.CommandLine
      : undefined;
    if (cmd === undefined || cmd === null || cmd === "") {
      emit("allow");
      return;
    }
    if (typeof cmd !== "string") {
      failClosed("フックの入力（JSON）を解析できない");
      return;
    }

    const core = join(dirname(__filename), "..", "guard-check.sh");
    if (!existsSync(core)) {
      failClosed("ガードの核（guard-check.sh）が無い");
      return;
    }
    const bash = findBash();
    if (!bash) {
      failClosed("Git Bash が見つからない");
      return;
    }
    // Git Bash（MSYS）はドライブレター形式（Q:/...）のパスを変換できる。
    // POSIX 側ではそのままの絶対パスでよい。
    const coreArg = process.platform === "win32" ? core.replace(/\\/g, "/") : core;
    let result;
    try {
      result = spawnSync(bash, [coreArg], { input: cmd, encoding: "utf8", timeout: 25000 });
    } catch (e) {
      failClosed(`ガードの核を呼べない（${e.message}）`);
      return;
    }
    if (result.error) {
      failClosed(`ガードの核を呼べない（${result.error.message}）`);
      return;
    }
    let reason = (result.stdout ?? "").trim();
    if (!reason && result.stderr) reason = result.stderr.trim().split("\n")[0];
    if (result.status === 0) {
      emit("allow");
    } else if (result.status === 3) {
      emit("force_ask", `[guard] ${reason}`);
    } else {
      emit("deny", `[guard] このコマンドは実行できません: ${reason}`);
    }
  });
}

main();
