"use strict";

/**
 * 回帰テスト用の bash 実行環境ヘルパ（win32 決定論化。2026-11-29）
 *
 * 何が起きていたか:
 *   win32 で spawnSync("bash", ...) すると PATH の解決次第で
 *   C:\Windows\System32\bash.exe（WSL）が掴まることがある。WSL bash は
 *   C:/… 形式の引数を読めず「No such file or directory」で 127 を返すため、
 *   [11] render.sh 冪等検査・[16] lockfile 検査が環境差で FAIL していた
 *   （pre-push の git フック経由では git-bash が選ばれて通る＝「時々通る」
 *   状態で、原因の特定が難しくなっていた）。
 *
 * 方針:
 *   - win32 では git 付属の bash.exe を既定位置から明示的に解決して使う
 *     （見つからなければ素の "bash" へフォールバック。CI は Linux なので影響なし）。
 *   - win32 のパス引数はスラッシュ区切り（C:/…）へ正規化する。git-bash は
 *     この形式を安定して扱える（C:\ 形式はバックスラッシュが展開されて壊れる）。
 *   - あわせて、Windows のアンチウイルス・インデクサが一瞬掴んだ直後の
 *     rmSync（EBUSY）を再試行する rmRetry を提供する。
 */

const fs = require("fs");
const path = require("path");

/** win32 で使う bash.exe（git 付属）。見つからなければ "bash" */
const bashExe = (() => {
  if (process.platform !== "win32") return "bash";
  const cands = [];
  for (const base of [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]) {
    if (base) {
      cands.push(path.join(base, "Git", "bin", "bash.exe"));
      cands.push(path.join(base, "Programs", "Git", "bin", "bash.exe"));
    }
  }
  for (const c of cands) {
    try { if (fs.existsSync(c)) return c; } catch (_) { /* 次へ */ }
  }
  return "bash";
})();

/** bash へ渡すパス引数。win32 ではスラッシュ区切り（C:/…）へ正規化 */
const bashArg = (p) => (process.platform === "win32" ? String(p).split(path.sep).join("/") : String(p));

/** EBUSY 等で一瞬掴まれた rmSync を少し待って再試行する（最後は諦めて例外を握る） */
function rmRetry(p) {
  for (let i = 0; i < 3; i++) {
    try { fs.rmSync(p, { recursive: true, force: true }); return; } catch (e) { /* 次の試行へ */ }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
  }
}

module.exports = { bashExe, bashArg, rmRetry };
