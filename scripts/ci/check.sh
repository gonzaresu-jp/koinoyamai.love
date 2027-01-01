#!/usr/bin/env bash
# CI と pre-push フックが共通で呼ぶ検査。ローカルと CI で同じ基準を使うため、検査はここに集約する
# （2026-12-03 に agents-template 方式へ統合。旧 pre-push 個別検査・CI 個別ステップから移管）。
#   SKIP_PREPUSH_TESTS=1    … テスト（回帰テスト）を飛ばす（構文チェック・秘密検査は実行）
#   SKIP_FULL_SECRET_SCAN=1 … pre-push で差分スキャン済みの場合に全ファイル再スキャンを省く
#   SKIP_PREPUSH_VERSION=1  … アプリバージョン整合を飛ばす
#   IN_PREPUSH_TEST=1       … test-pre-push から呼ばれた pre-push の中では test-pre-push を再実行しない
set -euo pipefail
cd "$(dirname "$0")/../.."

fail=0

echo "[check] シェルスクリプトの構文チェック"
while IFS= read -r -d '' f; do
  if ! bash -n "$f"; then echo "  NG: $f"; fail=1; fi
done < <(git ls-files -z -- '*.sh' 'scripts/hooks/*')

echo "[check] 秘密情報らしきファイルが追跡されていないか"
# 対象の一覧は docs/GUARD.md「秘密ファイル保護の対応表」と揃える（.gitignore / .cursorignore /
# .geminiignore / .claude/settings.json / guard-rules.txt の read-deny も同じ範囲）。
# 大文字小文字は区別しない（Windows / macOS では .ENV も .env と同じファイルになるため）。
secret_files="$(git ls-files \
  | grep -iE '(^|/)\.env(rc|\.[^/]+)?$|\.(pem|key|p12|pfx|jks|keystore)$|(^|/)id_(rsa|dsa|ecdsa|ed25519)[^/]*$|(^|/)(\.npmrc|\.pypirc|\.netrc|_netrc|credentials\.json|service-account[^/]*\.json)$' \
  | grep -viE '(^|/)\.env\.(example|sample|template)$|(^|/)id_[^/]*\.pub$' || true)"
# 秘密を含まないと確認できたファイル（トークン無しの .npmrc 等）は .secret-scan-ignore に
# パス（grep -E の正規表現）を書いて除外する。.secret-scan-ignore は CODEOWNERS の保護対象。
if [ -n "$secret_files" ] && [ -f .secret-scan-ignore ]; then
  # CRLF で保存された場合の \r を除く（行末に \r が残ると正規表現の照合が崩れる）
  ignore_re="$(tr -d '\r' < .secret-scan-ignore | grep -vE '^[[:space:]]*(#|$)' | paste -sd'|' - || true)"
  if [ -n "$ignore_re" ]; then
    # grep -v の終了コード: 0 = 残りあり / 1 = すべて除外 / 2 以上 = 正規表現の誤り等。
    # 2 以上を握りつぶすと出力が空になり、追跡された秘密ファイルをすべて見逃す（fail-open）ため、
    # 除外せずに失敗として扱う（fail-closed）。
    ignore_rc=0
    filtered="$(printf '%s\n' "$secret_files" | grep -vE -- "$ignore_re")" || ignore_rc=$?
    case "$ignore_rc" in
      0|1) secret_files="$filtered" ;;
      *)
        echo "  NG: .secret-scan-ignore の正規表現を解釈できません（grep の終了コード $ignore_rc）。除外を適用せずに判定します"
        fail=1
        ;;
    esac
  fi
fi
if [ -n "$secret_files" ]; then
  echo "  NG: 秘密情報らしきファイルが Git 管理されています:"
  printf '%s\n' "$secret_files" | sed 's/^/    /'
  fail=1
fi

echo "[check] GitHub Actions のアクションがコミット SHA で固定されているか"
# タグ（@v4 等）は付け替えられるため、外部アクションはフル SHA で固定する（AT-06）。
# ローカルのアクション（./）と docker:// は対象外。
if ls .github/workflows/*.yml .github/workflows/*.yaml >/dev/null 2>&1; then
  unpinned="$(grep -nE '^[[:space:]-]*uses:' .github/workflows/*.y*ml 2>/dev/null \
    | grep -vE 'uses:[[:space:]]*["'"'"']?(\./|docker://|[^@[:space:]"'"'"']+@[0-9a-f]{40}(["'"'"']|[[:space:]]|$))' || true)"
  if [ -n "$unpinned" ]; then
    echo "  NG: SHA で固定されていないアクションがあります（例: uses: owner/action@<40 桁の SHA> # vX.Y.Z）:"
    printf '%s\n' "$unpinned" | sed 's/^/    /'
    fail=1
  fi
fi

if [ "${SKIP_FULL_SECRET_SCAN:-0}" = "1" ]; then
  echo "[check] 秘密値らしき文字列（全ファイル検査は pre-push 差分検査済みのためスキップ）"
else
  echo "[check] 秘密値らしき文字列（トークン・鍵）"
  bash scripts/ci/secret-scan.sh || fail=1
fi

if [ -f scripts/guard/guard-check.sh ]; then
  echo "[check] エージェント用ガード（scripts/guard）の判定テスト"
  bash scripts/ci/test-guard.sh || fail=1
fi

# pre-push は最後にこの check.sh を呼ぶ。test-pre-push から呼ばれた pre-push の中では
# 再度 test-pre-push を走らせない（判定が壊れたときに check → test → pre-push → check と循環しないため）
if [ "${IN_PREPUSH_TEST:-0}" != "1" ]; then
  echo "[check] pre-push の保護ブランチ判定テスト"
  bash scripts/ci/test-pre-push.sh || fail=1
fi

# test-check は一時リポジトリでこの check.sh を実行するため、その中では再度走らせない
if [ "${IN_CHECK_TEST:-0}" != "1" ]; then
  echo "[check] check.sh 自体の判定テスト（追跡された秘密ファイルの検知・除外指定）"
  bash scripts/ci/test-check.sh || fail=1
fi

# ---- プロジェクト固有の検査 ----

# package.json は commonjs のため node --check は ESM を弾く。
# CJS として検査し、失敗したら ES module として再検査する（webui/js/main.js 等は import/export を持つ）。
echo "[check] JS 構文チェック（Git 追跡の *.js / *.mjs）"
while IFS= read -r -d '' f; do
  [ -f "$f" ] || continue
  if ! out=$(node --check "$f" 2>&1) && ! out=$(node --input-type=module --check < "$f" 2>&1); then
    echo "  NG: $f"
    echo "$out" | head -3 | sed 's/^/         /'
    fail=1
  fi
done < <(git ls-files -z -- '*.js' '*.mjs' | grep -zv '^webui/dist/' || true)

echo "[check] PHP 構文チェック（Git 追跡の *.php）"
php_files="$(git ls-files -- '*.php' || true)"
if [ -n "$php_files" ] && command -v php >/dev/null 2>&1; then
  while IFS= read -r -d '' f; do
    [ -f "$f" ] || continue
    if ! out=$(php -l "$f" 2>&1); then
      echo "  NG: $f"
      echo "$out" | head -3 | sed 's/^/         /'
      fail=1
    fi
  done < <(git ls-files -z -- '*.php')
elif [ -n "$php_files" ]; then
  echo "  （php コマンドが無いため .php は検査スキップ）"
fi

if [ "${SKIP_PREPUSH_VERSION:-0}" != "1" ]; then
  echo "[check] アプリバージョンの2箇所整合（Windows csproj / installer.iss）"
  # 1箇所だけ更新すると「最新版なのに更新通知が出ない/出る」事故になるため。
  bash scripts/ops/check-app-version.sh || fail=1
else
  echo "[check] SKIP_PREPUSH_VERSION=1 によりバージョン整合をスキップ"
fi

echo "[check] 静的ページ（webui/pages → webui/*.html）の生成物が最新か"
# 忘れると main に入った時点で自動デプロイが止まる（AGENTS.md §12 の updatelogs 記法とセットの運用）
node scripts/build/render-pages.mjs --check || fail=1

echo "[check] 自動デプロイ関連の判定テスト"
bash scripts/ci/test-auto-deploy.sh || fail=1
bash scripts/ci/test-npm-deploy.sh || fail=1
bash scripts/ci/test-deploy-trigger.sh || fail=1
bash scripts/ci/test-nginx-auto-apply.sh || fail=1
bash scripts/ci/test-log-anomaly.sh || fail=1
# ------------------------------------------------

if [ "${SKIP_PREPUSH_TESTS:-0}" = "1" ]; then
  echo "[check] SKIP_PREPUSH_TESTS=1 によりテストをスキップ（PR の CI で必ず通すこと）"
else
  echo "[check] 回帰テスト（npm test）"
  npm test || fail=1
fi

if [ "$fail" -ne 0 ]; then
  echo "[check] 失敗" >&2
  exit 1
fi
echo "[check] OK"
