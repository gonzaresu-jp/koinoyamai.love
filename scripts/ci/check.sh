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
secret_files="$(git ls-files \
  | grep -E '(^|/)\.env(\.[^/]+)?$|\.pem$|id_rsa|\.key$' \
  | grep -vE '(^|/)\.env\.example$' || true)"
if [ -n "$secret_files" ]; then
  echo "  NG: 秘密情報らしきファイルが Git 管理されています:"
  printf '%s\n' "$secret_files" | sed 's/^/    /'
  fail=1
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
