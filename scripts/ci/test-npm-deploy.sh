#!/usr/bin/env bash
# scripts/deploy/npm-deploy.sh と scripts/deploy/deploy-staging.sh の判定テスト
#   使い捨ての fixture ツリーと pm2 / npm / curl の代役で以下を検証する:
#   - npm-deploy.sh の pm2 停止対象判定（online のみ stop/start、stopped/errored/別 cwd を触らない、jlist 警告行・異常時 fail-closed）
#   - npm-deploy.sh の自己修復（隠しロック食い違い時の該当ディレクトリ削除→1 回再試行→再検証、余剰パッケージ削除、失敗時 fail-closed）
#   - npm-deploy.sh の削除パス安全性（.. / 絶対パス / 空文字 / 隠しディレクトリ / symlink 脱出を拒否）
#   - deploy-staging.sh の依存同期（dry-run / 乖離あり＋online 二重再起動なし / 乖離あり＋stopped 起動あり / 同期失敗中断 / 乖離なし）
#   本物の本番・staging ツリー・pm2・npm レジストリには一切触れない。
set -uo pipefail
unset $(git rev-parse --local-env-vars 2>/dev/null)

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NPM_DEPLOY="$ROOT/scripts/deploy/npm-deploy.sh"
DEPLOY_STAGING="$ROOT/scripts/deploy/deploy-staging.sh"
REAL_NODE="${NODE_BIN:-$HOME/.nvm/versions/node/v24.22.3/bin/node}"
[ -x "$REAL_NODE" ] || REAL_NODE="$(command -v node)"

W="$(mktemp -d "${TMPDIR:-/tmp}/npm-deploy-test.XXXXXX")"
trap 'rm -rf "$W"' EXIT

mkdir -p "$W/bin"
ln -s "$REAL_NODE" "$W/bin/node"

# ---- pm2 代役 ----
cat > "$W/bin/pm2" <<'EOF'
#!/usr/bin/env bash
echo "pm2 $*" >> "$TEST_LOG"
if [ "${1:-}" = "jlist" ]; then
  if [ "${PM2_JLIST_FAIL:-0}" = "1" ]; then
    echo "pm2 daemon error" >&2
    exit 1
  fi
  if [ "${PM2_JLIST_NOISE:-0}" = "1" ]; then
    echo ">>>> In-memory PM2 is out-of-date, do:"
    echo ">>>> \$ pm2 update"
  fi
  if [ -n "${PM2_JLIST_JSON:-}" ]; then
    printf '%s\n' "$PM2_JLIST_JSON"
  else
    printf '[{"name":"mai-push-api-test","pm2_env":{"status":"online"}},{"name":"mai-push-worker-test","pm2_env":{"status":"stopped"}},{"name":"mai-push-api","pm2_env":{"status":"online"}}]\n'
  fi
  exit 0
fi
exit 0
EOF

# ---- npm 代役 ----
# NPM_MODE:
#   sync-all      … package-lock.json の内容に合わせて全パッケージを書き換え、余剰を削除する
#   hidden-lock   … node_modules/<pkg> が既に存在すれば更新をスキップ（隠しロック食い違いの再現）。
#                   ディレクトリが無ければ（自己修復で削除後なら）新版を作成する。余剰は放置する。
#   always-stale  … 削除後に再試行されても parse5 を旧版 7.3.0 で作り直す（再試行後も乖離が残るケース）
#   fail          … 常に exit 1
cat > "$W/bin/npm" <<'EOF'
#!/usr/bin/env bash
echo "npm $*" >> "$TEST_LOG"
n=$(cat "$TEST_LOG.npm_count" 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" > "$TEST_LOG.npm_count"

mode="${NPM_MODE:-sync-all}"
if [ "$mode" = "fail" ]; then
  echo "npm ERR! simulated registry failure" >&2
  exit 1
fi

"$W_NODE" -e '
const fs = require("fs");
const path = require("path");
const mode = process.env.NPM_MODE || "sync-all";
const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
const pkgs = lock.packages || {};
for (const [k, meta] of Object.entries(pkgs)) {
  if (!k.startsWith("node_modules/") || !meta || !meta.version) continue;
  const dir = path.resolve(process.cwd(), k);
  const exists = fs.existsSync(dir);
  if (mode === "hidden-lock" && exists) {
    // 隠しロックにより既設ディレクトリを「最新」と誤認してスキップする挙動を模す
    continue;
  }
  fs.mkdirSync(dir, { recursive: true });
  let ver = meta.version;
  if (mode === "always-stale" && k === "node_modules/parse5") {
    ver = "7.3.0";
  }
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: k.slice("node_modules/".length), version: ver }));
}
if (mode === "sync-all" && fs.existsSync("node_modules")) {
  for (const ent of fs.readdirSync("node_modules", { withFileTypes: true })) {
    if (ent.name.startsWith(".") || ent.name.startsWith("@")) continue;
    const key = "node_modules/" + ent.name;
    if (!pkgs[key]) fs.rmSync(path.join("node_modules", ent.name), { recursive: true, force: true });
  }
}
'
EOF

# ---- curl / sleep 代役（deploy-staging.sh の smoke test 用）----
cat > "$W/bin/curl" <<'EOF'
#!/usr/bin/env bash
echo "curl $*" >> "$TEST_LOG"
printf '%s' "${CURL_CODE:-200}"
EOF
cat > "$W/bin/sleep" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF

chmod +x "$W/bin/pm2" "$W/bin/npm" "$W/bin/curl" "$W/bin/sleep"
export PATH="$W/bin:$PATH"
export W_NODE="$W/bin/node"
export TEST_LOG="$W/log"

fail=0; n=0
check() { # 説明 条件評価結果(0=OK)
  n=$((n + 1))
  if [ "$2" != "0" ]; then echo "  NG: $1"; fail=1; fi
}
t() { "$@" >/dev/null 2>&1; echo $?; }

# 必須モジュールのロード確認を通す最小 fixture ツリーを作る
create_fixture_tree() { # dir [other_cwd]
  local dir="$1" other="${2:-/var/www/html/koinoyamai.love}"
  rm -rf "$dir" "$TEST_LOG" "$TEST_LOG.npm_count" "$W/out"
  : > "$TEST_LOG"
  mkdir -p "$dir/services" "$dir/node_modules"
  cat > "$dir/services/sqlite-compat.js" <<'EOF'
module.exports = { DRIVER: "node:sqlite" };
EOF
  cat > "$dir/ecosystem.config.js" <<EOF
module.exports = {
  apps: [
    { name: "mai-push-api-test", cwd: "$dir" },
    { name: "mai-push-worker-test", cwd: "$dir" },
    { name: "mai-push-api", cwd: "$other" }
  ]
};
EOF
  cat > "$dir/package-lock.json" <<'EOF'
{
  "name": "fixture",
  "lockfileVersion": 3,
  "packages": {
    "": { "name": "fixture", "version": "1.0.0" },
    "node_modules/bcrypt": { "version": "6.0.0" },
    "node_modules/@simplewebauthn/server": { "version": "14.1.0" },
    "node_modules/sharp": { "version": "0.35.4" },
    "node_modules/firebase-admin": { "version": "14.5.0" },
    "node_modules/puppeteer": { "version": "25.16.0" },
    "node_modules/parse5": { "version": "8.1.1" },
    "node_modules/semver": { "version": "7.8.6" }
  }
}
EOF
  # ロード確認を通すスタブモジュールを配置
  mkdir -p "$dir/node_modules/bcrypt" "$dir/node_modules/@simplewebauthn/server" \
           "$dir/node_modules/sharp" "$dir/node_modules/firebase-admin" \
           "$dir/node_modules/puppeteer" "$dir/node_modules/parse5" "$dir/node_modules/semver"
  printf '{"name":"bcrypt","version":"6.0.0","main":"index.js"}\n' > "$dir/node_modules/bcrypt/package.json"
  printf 'module.exports = {};\n' > "$dir/node_modules/bcrypt/index.js"

  printf '{"name":"@simplewebauthn/server","version":"14.1.0","main":"index.js"}\n' > "$dir/node_modules/@simplewebauthn/server/package.json"
  printf 'module.exports = { generateRegistrationOptions(){}, verifyAuthenticationResponse(){} };\n' > "$dir/node_modules/@simplewebauthn/server/index.js"

  printf '{"name":"sharp","version":"0.35.4","main":"index.js"}\n' > "$dir/node_modules/sharp/package.json"
  printf 'module.exports = { versions: { vips: "8.15" } };\n' > "$dir/node_modules/sharp/index.js"

  printf '{"name":"firebase-admin","version":"14.5.0","exports":{"./app":"./app.js","./messaging":"./messaging.js"}}\n' > "$dir/node_modules/firebase-admin/package.json"
  printf 'module.exports = { initializeApp(){}, getApps(){}, cert(){} };\n' > "$dir/node_modules/firebase-admin/app.js"
  printf 'module.exports = { getMessaging(){} };\n' > "$dir/node_modules/firebase-admin/messaging.js"

  printf '{"name":"puppeteer","version":"25.16.0","main":"index.js"}\n' > "$dir/node_modules/puppeteer/package.json"
  printf 'module.exports = { launch(){} };\n' > "$dir/node_modules/puppeteer/index.js"

  printf '{"name":"parse5","version":"8.1.1"}\n' > "$dir/node_modules/parse5/package.json"
  printf '{"name":"semver","version":"7.8.6"}\n' > "$dir/node_modules/semver/package.json"
}

# ============================================================
# 1. pm2 停止対象判定: online のみ stop/start、stopped と別 cwd は触らない（警告行あり）
# ============================================================
create_fixture_tree "$W/t1"
printf '{"name":"parse5","version":"7.3.0"}\n' > "$W/t1/node_modules/parse5/package.json"
PM2_JLIST_NOISE=1 NPM_MODE=sync-all ROOT="$W/t1" NODE_BIN="$W/bin/node" \
  bash "$NPM_DEPLOY" --apply > "$W/out" 2>&1
rc=$?
check "pm2 online 絞り込み＋警告行ありで成功する" "$(t test "$rc" -eq 0)"
check "online の mai-push-api-test を stop する" "$(t grep -q '^pm2 stop mai-push-api-test$' "$TEST_LOG")"
check "online の mai-push-api-test を start する" "$(t grep -q '^pm2 start ecosystem.config.js --only mai-push-api-test --update-env$' "$TEST_LOG")"
check "stopped の mai-push-worker-test を stop しない" "$(t bash -c "! grep -q 'mai-push-worker-test' '$TEST_LOG'")"
check "別 cwd の mai-push-api を触らない" "$(t bash -c "! grep -q 'mai-push-api$' '$TEST_LOG'")"

# ============================================================
# 2. pm2 が全停止（online 0 件）→ pm2 stop / start / save を一切呼ばない
# ============================================================
create_fixture_tree "$W/t2"
printf '{"name":"parse5","version":"7.3.0"}\n' > "$W/t2/node_modules/parse5/package.json"
PM2_JLIST_JSON='[{"name":"mai-push-api-test","pm2_env":{"status":"stopped"}},{"name":"mai-push-worker-test","pm2_env":{"status":"errored"}}]' \
  NPM_MODE=sync-all ROOT="$W/t2" NODE_BIN="$W/bin/node" \
  bash "$NPM_DEPLOY" --apply > "$W/out" 2>&1
rc=$?
check "全停止（online 0 件）でも同期成功する" "$(t test "$rc" -eq 0)"
check "全停止なら pm2 stop を呼ばない" "$(t bash -c "! grep -q '^pm2 stop ' '$TEST_LOG'")"
check "全停止なら pm2 start を呼ばない" "$(t bash -c "! grep -q '^pm2 start ' '$TEST_LOG'")"
check "全停止なら pm2 save を呼ばない" "$(t bash -c "! grep -q '^pm2 save' '$TEST_LOG'")"

# ============================================================
# 3. pm2 jlist が失敗 / 壊れた JSON → fail-closed（npm install を実行しない）
# ============================================================
create_fixture_tree "$W/t3"
printf '{"name":"parse5","version":"7.3.0"}\n' > "$W/t3/node_modules/parse5/package.json"
PM2_JLIST_FAIL=1 ROOT="$W/t3" NODE_BIN="$W/bin/node" \
  bash "$NPM_DEPLOY" --apply > "$W/out" 2>&1
rc=$?
check "pm2 jlist 失敗時は非 0 で中止する" "$(t test "$rc" -ne 0)"
check "pm2 jlist 失敗時は npm install を実行しない" "$(t bash -c "! grep -q '^npm ' '$TEST_LOG'")"

create_fixture_tree "$W/t3b"
printf '{"name":"parse5","version":"7.3.0"}\n' > "$W/t3b/node_modules/parse5/package.json"
PM2_JLIST_JSON='not-json-at-all' ROOT="$W/t3b" NODE_BIN="$W/bin/node" \
  bash "$NPM_DEPLOY" --apply > "$W/out" 2>&1
rc=$?
check "pm2 jlist が不正 JSON なら非 0 で中止する" "$(t test "$rc" -ne 0)"
check "pm2 jlist が不正 JSON なら npm install を実行しない" "$(t bash -c "! grep -q '^npm ' '$TEST_LOG'")"

# ============================================================
# 4. 自己修復成功（隠しロック食い違い: parse5/semver ＋ 余剰パッケージ cheerio）
# ============================================================
create_fixture_tree "$W/t4"
printf '{"name":"parse5","version":"7.3.0"}\n' > "$W/t4/node_modules/parse5/package.json"
printf '{"name":"semver","version":"7.8.5"}\n' > "$W/t4/node_modules/semver/package.json"
mkdir -p "$W/t4/node_modules/cheerio"
printf '{"name":"cheerio","version":"1.0.0"}\n' > "$W/t4/node_modules/cheerio/package.json"
echo "keep-me" > "$W/t4/node_modules/bcrypt/keep.marker"

NPM_MODE=hidden-lock ROOT="$W/t4" NODE_BIN="$W/bin/node" \
  bash "$NPM_DEPLOY" --apply > "$W/out" 2>&1
rc=$?
check "隠しロック食い違い＋余剰パッケージを自己修復して成功する" "$(t test "$rc" -eq 0)"
check "npm install は初回＋再試行のちょうど 2 回だけ呼ばれる" "$(t test "$(cat "$TEST_LOG.npm_count")" = "2")"
check "parse5 が 8.1.1 に更新される" "$(t grep -q '"8.1.1"' "$W/t4/node_modules/parse5/package.json")"
check "semver が 7.8.6 に更新される" "$(t grep -q '"7.8.6"' "$W/t4/node_modules/semver/package.json")"
check "余剰パッケージ cheerio が削除される" "$(t test ! -e "$W/t4/node_modules/cheerio")"
check "無関係なパッケージ bcrypt は削除されない" "$(t test -f "$W/t4/node_modules/bcrypt/keep.marker")"

# ============================================================
# 5. 自己修復後も乖離が残る → 1 回だけ再試行して fail-closed、stopped は起動しない
# ============================================================
create_fixture_tree "$W/t5"
printf '{"name":"parse5","version":"7.3.0"}\n' > "$W/t5/node_modules/parse5/package.json"
NPM_MODE=always-stale ROOT="$W/t5" NODE_BIN="$W/bin/node" \
  bash "$NPM_DEPLOY" --apply > "$W/out" 2>&1
rc=$?
check "再試行後も乖離が残れば失敗終了する（fail-closed）" "$(t test "$rc" -ne 0)"
check "再試行は 1 回だけ（npm install 合計 2 回）" "$(t test "$(cat "$TEST_LOG.npm_count")" = "2")"
check "失敗時 trap で online だった mai-push-api-test は復旧起動する" "$(t grep -q '^pm2 start ecosystem.config.js --only mai-push-api-test --update-env$' "$TEST_LOG")"
check "失敗時 trap でも stopped の mai-push-worker-test は起動しない" "$(t bash -c "! grep -q 'mai-push-worker-test' '$TEST_LOG'")"

# ============================================================
# 6. 削除パスの安全性（.. / 絶対パス / 空文字 / 隠しディレクトリ / symlink 脱出を拒否）
# ============================================================
create_fixture_tree "$W/t6"
echo "outside" > "$W/t6/sentinel-outside"
echo "abs" > "$W/sentinel-abs"
echo "hidden-lock" > "$W/t6/node_modules/.package-lock.json"
mkdir -p "$W/t6/node_modules/.bin"
echo "bin-keep" > "$W/t6/node_modules/.bin/keep"
mkdir -p "$W/outside-target/pkg"
echo "symlink-escape" > "$W/outside-target/pkg/keep"
ln -s "$W/outside-target" "$W/t6/node_modules/@evil-scope"

# 悪意ある drift 出力を返す代役 check-node-modules-drift.js を隣に置いてテスト
mkdir -p "$W/evil-scripts"
cp "$NPM_DEPLOY" "$W/evil-scripts/npm-deploy.sh"
cat > "$W/evil-scripts/check-node-modules-drift.js" <<EOF
#!/usr/bin/env node
console.log("../sentinel-outside: lock=1.0.0 installed=0.9.0");
console.log("$W/sentinel-abs: lock=1.0.0 installed=0.9.0");
console.log(": lock=1.0.0 installed=0.9.0");
console.log(".package-lock.json: lock=1.0.0 installed=0.9.0");
console.log(".bin: lock=1.0.0 installed=0.9.0");
console.log("@evil-scope/pkg: lock=1.0.0 installed=0.9.0");
console.log("... 他 5 件");
process.exit(10);
EOF
NPM_MODE=hidden-lock ROOT="$W/t6" NODE_BIN="$W/bin/node" \
  bash "$W/evil-scripts/npm-deploy.sh" --apply > "$W/out" 2>&1
rc=$?
check "不正パスのみの乖離出力では失敗終了する（fail-closed）" "$(t test "$rc" -ne 0)"
check "削除対象 0 件のため npm install を再試行しない（1 回のみ）" "$(t test "$(cat "$TEST_LOG.npm_count")" = "1")"
check ".. パスで node_modules 外のファイルが消されない" "$(t test -f "$W/t6/sentinel-outside")"
check "絶対パスで外部ファイルが消されない" "$(t test -f "$W/sentinel-abs")"
check ".package-lock.json が消されない" "$(t test -f "$W/t6/node_modules/.package-lock.json")"
check ".bin 配下が消されない" "$(t test -f "$W/t6/node_modules/.bin/keep")"
check "symlink 経由の親ディレクトリ脱出で外部ファイルが消されない" "$(t test -f "$W/outside-target/pkg/keep")"

# ============================================================
# 7. deploy-staging.sh のテスト（dry-run / 乖離あり / 停止中 / 失敗中断 / 乖離なし）
# ============================================================
g() { git -c user.email=t@t -c user.name=t -c core.autocrlf=false "$@"; }

setup_staging_repo() {
  rm -rf "$W/stg-remote.git" "$W/stg-dev" "$W/stg-work" "$TEST_LOG" "$TEST_LOG.npm_count" "$W/out"
  : > "$TEST_LOG"
  g init -q --bare -b main "$W/stg-remote.git"
  g clone -q "$W/stg-remote.git" "$W/stg-dev" 2>/dev/null
  create_fixture_tree "$W/stg-dev-tmp"
  cp "$W/stg-dev-tmp/package-lock.json" "$W/stg-dev/"
  mkdir -p "$W/stg-dev/services"
  cp "$W/stg-dev-tmp/services/sqlite-compat.js" "$W/stg-dev/services/"
  cat > "$W/stg-dev/ecosystem.config.js" <<EOF
module.exports = {
  apps: [
    { name: "mai-push-api-test", cwd: "$W/stg-work" },
    { name: "mai-push-worker-test", cwd: "$W/stg-work" }
  ]
};
EOF
  g -C "$W/stg-dev" add -A
  g -C "$W/stg-dev" commit -q -m init
  g -C "$W/stg-dev" push -q origin HEAD:main
  g clone -q "$W/stg-remote.git" "$W/stg-work" 2>/dev/null
  cp -a "$W/stg-dev-tmp/node_modules" "$W/stg-work/node_modules"
  rm -rf "$W/stg-dev-tmp"
}

# 7a. --dry-run は手順表示のみ（npm も pm2 も実行しない）
setup_staging_repo
printf '{"name":"parse5","version":"7.3.0"}\n' > "$W/stg-work/node_modules/parse5/package.json"
STAGING="$W/stg-work" NODE_BIN="$W/bin/node" \
  bash "$DEPLOY_STAGING" main --dry-run > "$W/out" 2>&1
rc=$?
check "deploy-staging --dry-run は成功する" "$(t test "$rc" -eq 0)"
check "deploy-staging --dry-run は npm-deploy 手順を表示する" "$(t grep -q 'npm-deploy.sh --apply' "$W/out")"
check "deploy-staging --dry-run は npm を実行しない" "$(t bash -c "! grep -q '^npm ' '$TEST_LOG'")"
check "deploy-staging --dry-run は pm2 を実行しない" "$(t bash -c "! grep -q '^pm2 ' '$TEST_LOG'")"

# 7b. 乖離あり + mai-push-api-test online + worker stopped → 依存同期し二重再起動なし・worker 未起動
setup_staging_repo
printf '{"name":"parse5","version":"7.3.0"}\n' > "$W/stg-work/node_modules/parse5/package.json"
NPM_MODE=hidden-lock STAGING="$W/stg-work" NODE_BIN="$W/bin/node" \
  bash "$DEPLOY_STAGING" main > "$W/out" 2>&1
rc=$?
check "deploy-staging 乖離あり（online）で成功する" "$(t test "$rc" -eq 0)"
check "deploy-staging で parse5 が 8.1.1 に同期される" "$(t grep -q '"8.1.1"' "$W/stg-work/node_modules/parse5/package.json")"
check "deploy-staging で mai-push-api-test の起動は 1 回のみ（二重再起動しない）" "$(t test "$(grep -c '^pm2 start .*--only mai-push-api-test' "$TEST_LOG")" = "1")"
check "deploy-staging で停止中の mai-push-worker-test は起動しない" "$(t bash -c "! grep -q 'mai-push-worker-test' '$TEST_LOG'")"

# 7c. 乖離あり + mai-push-api-test stopped → npm-deploy は起動しないが deploy-staging が 1 回起動する
setup_staging_repo
printf '{"name":"parse5","version":"7.3.0"}\n' > "$W/stg-work/node_modules/parse5/package.json"
PM2_JLIST_JSON='[{"name":"mai-push-api-test","pm2_env":{"status":"stopped"}},{"name":"mai-push-worker-test","pm2_env":{"status":"stopped"}}]' \
  NPM_MODE=sync-all STAGING="$W/stg-work" NODE_BIN="$W/bin/node" \
  bash "$DEPLOY_STAGING" main > "$W/out" 2>&1
rc=$?
check "deploy-staging 乖離あり（stopped）で成功する" "$(t test "$rc" -eq 0)"
check "deploy-staging で stopped の mai-push-api-test を 1 回起動する" "$(t test "$(grep -c '^pm2 start .*--only mai-push-api-test' "$TEST_LOG")" = "1")"

# 7d. 乖離あり + 依存同期失敗 → 中断し smoke test に進まない
setup_staging_repo
printf '{"name":"parse5","version":"7.3.0"}\n' > "$W/stg-work/node_modules/parse5/package.json"
NPM_MODE=fail STAGING="$W/stg-work" NODE_BIN="$W/bin/node" \
  bash "$DEPLOY_STAGING" main > "$W/out" 2>&1
rc=$?
check "deploy-staging 依存同期失敗時は非 0 で中断する" "$(t test "$rc" -ne 0)"
check "deploy-staging 依存同期失敗時は smoke test に進まない" "$(t bash -c "! grep -q '^curl ' '$TEST_LOG'")"

# 7e. 乖離なし → npm-deploy をスキップして mai-push-api-test を 1 回再起動する
setup_staging_repo
STAGING="$W/stg-work" NODE_BIN="$W/bin/node" \
  bash "$DEPLOY_STAGING" main > "$W/out" 2>&1
rc=$?
check "deploy-staging 乖離なしで成功する" "$(t test "$rc" -eq 0)"
check "deploy-staging 乖離なしなら npm を呼ばない" "$(t bash -c "! grep -q '^npm ' '$TEST_LOG'")"
check "deploy-staging 乖離なしなら mai-push-api-test を 1 回起動する" "$(t test "$(grep -c '^pm2 start .*--only mai-push-api-test' "$TEST_LOG")" = "1")"

if [ "$fail" -ne 0 ]; then
  echo "[test-npm-deploy] 失敗（出力の末尾）:" >&2
  tail -30 "$W/out" >&2
  exit 1
fi
echo "[test-npm-deploy] OK（${n} 件）"
