#!/usr/bin/env bash
# scripts/ops/log-anomaly.sh の判定テスト（PR #299 レビュー B3）
#   使い捨ての pm2 ログディレクトリ・状態ファイルと curl の代役で、
#   「行頭に日時の無い実ログ」を数えられること・前回実行からの差分だけを数えること・
#   ローテート（rename / copytruncate）をまたいでも取りこぼさず二重に数えないことを確かめる。
#   本物の pm2 ログ・Discord には触れない。
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/scripts/ops/log-anomaly.sh"
W="$(mktemp -d "${TMPDIR:-/tmp}/log-anomaly-test.XXXXXX")"
trap 'rm -rf "$W"' EXIT

mkdir -p "$W/bin" "$W/logs"
cat > "$W/bin/curl" <<'EOF'
#!/usr/bin/env bash
echo "ALERT $*" >> "$TEST_LOG"
EOF
chmod +x "$W/bin/curl"
export PATH="$W/bin:$PATH" TEST_LOG="$W/alerts" PYTHONIOENCODING=utf-8
export DISCORD_BOT_TOKEN="dummy" DISCORD_CHANNEL_ID="1"
export LOG_ANOMALY_PM2_LOG_DIR="$W/logs" LOG_ANOMALY_STATE_FILE="$W/state.json"

L="$W/logs/mai-push-api-error.log"
run() { : > "$TEST_LOG"; bash "$SCRIPT" > "$W/out" 2>&1; }
cnt() { python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['mai-push-api']['count'])" "$W/state.json"; }
alerts() { grep -c '^ALERT' "$TEST_LOG" 2>/dev/null || true; }

PASS=0; FAIL=0
ok() { if [ "$2" = "0" ]; then PASS=$((PASS + 1)); else FAIL=$((FAIL + 1)); echo "  NG: $1"; tail -5 "$W/out" | sed 's/^/     /'; fi; }
t() { "$@" >/dev/null 2>&1; echo $?; }

# 1. 初回: 既存の過去ログ（重大エラー含む）は位置だけ記録し、数えない・通知しない
printf 'TypeError: old\n    at x (a.js:1:1)\nUncaught old-critical\n' > "$L"
run
ok "初回は通知しない" "$(t test "$(alerts)" = 0)"
ok "初回は位置を記録する" "$(t python3 -c "import json,sys;d=json.load(open(sys.argv[1]))['mai-push-api'];sys.exit(0 if d['offset']>0 and d['inode'] else 1)" "$W/state.json")"

# 2. 日時の接頭辞が無い行も数える（旧方式は ^[YYYY-MM-DD の行しか数えず、ほぼ全件を落としていた）
printf 'TypeError: a\nError: b\nReferenceError: c\n' >> "$L"
run
ok "日時の無い行も数える（3 件）" "$(t test "$(cnt)" = 3)"
ok "過去の重大エラーは再通知しない（新しい区間に無い）" "$(t test "$(alerts)" = 0)"

# 3. 何も追記されなければ 0 件・通知なし（前回の重大エラーを毎日再通知しない）
run
ok "追記なしなら 0 件" "$(t test "$(cnt)" = 0)"
ok "追記なしなら通知しない" "$(t test "$(alerts)" = 0)"

# 4. 新しい重大エラーは通知する（エラー数と同じ区間から拾う）
printf 'Uncaught new-critical "quoted"\n' >> "$L"
run
ok "新しい重大エラーを数える" "$(t test "$(cnt)" = 1)"
ok "新しい重大エラーは通知する" "$(t test "$(alerts)" = 1)"
ok "通知に新しい重大エラーが入る" "$(t grep -q 'new-critical' "$TEST_LOG")"
ok "通知に過去の重大エラーは入らない" "$(t bash -c "! grep -q 'old-critical' '$TEST_LOG'")"

# 5. rename でローテート（pm2-logrotate）: 旧ファイルの続き＋新ファイル全体を数え、二重に数えない
printf 'Error: before-rotate\n' >> "$L"
mv "$L" "$W/logs/mai-push-api-error__2026-12-19_00-00-00.log"
printf 'Error: after-rotate-1\nError: after-rotate-2\n' > "$L"
run
ok "rename ローテートをまたいで 3 件" "$(t test "$(cnt)" = 3)"

# 6. copytruncate: 同じ inode が縮む → 直後のローテート済みの続き＋現行全体
printf 'Error: x1\nError: x2\n' >> "$L"
sleep 1
cp "$L" "$W/logs/mai-push-api-error__2026-12-20_00-00-00.log"; : > "$L"
printf 'Error: y1\n' >> "$L"
run
ok "copytruncate をまたいで 3 件（重複なし）" "$(t test "$(cnt)" = 3)"

# 7. 旧形式の状態ファイル（位置の記録なし）からの移行: その回は数えず位置を記録する
printf '{"mai-push-api":{"count":0,"date":"20261218"}}\n' > "$W/state.json"
printf 'Uncaught legacy\n' >> "$L"
run
ok "旧形式の状態からの移行回は通知しない" "$(t test "$(alerts)" = 0)"
printf 'Error: z\n' >> "$L"
run
ok "移行後は差分を数える" "$(t test "$(cnt)" = 1)"

# 8. 前回の現行ファイルが空（位置 0）→ copytruncate で退避された 6 件を数える（位置 0 でも新規ローテート済みを見る）
rm -f "$W/logs"/*; : > "$L"; printf '{}\n' > "$W/state.json"
run
sleep 1
printf 'Error: r1\nError: r2\nError: r3\nError: r4\nError: r5\nError: r6\n' >> "$L"
cp "$L" "$W/logs/mai-push-api-error__2026-12-21_00-00-00.log"; : > "$L"
run
ok "位置 0 からの copytruncate で退避先の 6 件を数える" "$(t test "$(cnt)" = 6)"

# 9. 前回位置 10 バイト → copytruncate 後に現行が前回位置以上まで再び伸びた場合も、退避先の続き（4 件）＋現行全体（6 件）＝ 10 件
rm -f "$W/logs"/*; printf 'Error: h1\n' > "$L"; printf '{}\n' > "$W/state.json"
run
sleep 1
printf 'Error: e1\nError: e2\nError: e3\nError: e4\n' >> "$L"
cp "$L" "$W/logs/mai-push-api-error__2026-12-22_00-00-00.log"; : > "$L"
printf 'Error: c1\nError: c2\nError: c3\nError: c4\nError: c5\nError: c6\n' >> "$L"
run
ok "copytruncate 後に伸びても退避先の続き＋現行先頭を欠かさず 10 件" "$(t test "$(cnt)" = 10)"

echo "[test-log-anomaly] $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
