"use strict";
// 回帰テスト [30] 使い捨てのリポジトリを作るスクリプトは、呼び出し元の GIT_DIR などを引き継がない
//
// 2026-12-03 実事故: GIT_DIR が設定された環境で scripts/ci/test-auto-deploy.sh が動き、
// 使い捨てのつもりの init --bare・コミット・push が本物のリポジトリに入った（main へ A / B / 「fix "quoted" title」）。
// git を -C で使うスクリプトでも、GIT_DIR が残っていると -C は効かない。
const fs = require("fs");
const path = require("path");

module.exports = {
  id: 30,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[30] git の環境変数を引き継がない");
    const ciDir = path.join(projectDir, "scripts", "ci");
    const targets = fs.readdirSync(ciDir).filter((n) => n.endsWith(".sh")).map((n) => path.join(ciDir, n));
    targets.push(path.join(projectDir, "scripts", "ops", "auto-deploy.sh"));
    const rel = (f) => path.relative(projectDir, f).replace(/\\/g, "/");
    const missing = [];
    let checked = 0;
    for (const f of targets) {
      const src = fs.readFileSync(f, "utf8");
      // git でリポジトリを作る・コミットする・push するスクリプトが対象（auto-deploy.sh は本体なので常に対象）
      const makesRepos = /\b(init|clone)\s+-q\b|\bcommit\s+-q\b|\bpush\s+-q\b/.test(src) || f.endsWith("auto-deploy.sh");
      if (!makesRepos) continue;
      checked++;
      // 先頭のほう（最初の git 呼び出しより前）で unset していること
      const unsetAt = src.search(/unset \$\(git rev-parse --local-env-vars/);
      const firstGit = src.search(/^\s*(git|g)\s+(-C|-c|init|clone|fetch)\b/m);
      if (unsetAt < 0 || (firstGit >= 0 && unsetAt > firstGit)) missing.push(rel(f));
    }
    ok("リポジトリを作る・push するスクリプトは最初に GIT_DIR などを unset する", checked >= 2 && missing.length === 0,
      missing.length ? missing.join(" / ") : `checked=${checked}`);
  },
};
