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
# curl の代役: 引数（1 呼び出し 1 行の ALERT 行）と、送信本文（1 呼び出し 1 行）を記録する。
# 通知ヘルパー（scripts/ops/discord-alert.sh）は本文を引数ではなく stdin（--data-binary @-）で渡すため、
# 引数だけを見ても本文は検査できない（#309: 引数に本文が載っていた旧実装前提のままで、本文を見ていなかった）。
cat > "$W/bin/curl" <<'EOF'
#!/usr/bin/env bash
body="" prev=""
for a in "$@"; do
  case "$prev" in
    -d|--data|--data-binary|--data-raw)
      if [ "$a" = "@-" ]; then body="$(cat)"; else body="$a"; fi ;;
  esac
  prev="$a"
done
echo "ALERT $*" >> "$TEST_LOG"
printf '%s\n' "$body" | tr -d '\r\n' >> "$TEST_BODY"; echo >> "$TEST_BODY"
EOF
chmod +x "$W/bin/curl"
export PATH="$W/bin:$PATH" TEST_LOG="$W/alerts" TEST_BODY="$W/bodies" PYTHONIOENCODING=utf-8
export DISCORD_BOT_TOKEN="test-token-not-in-argv" DISCORD_CHANNEL_ID="1"
export LOG_ANOMALY_PM2_LOG_DIR="$W/logs" LOG_ANOMALY_STATE_FILE="$W/state.json"

L="$W/logs/mai-push-api-error.log"
run() { : > "$TEST_LOG"; : > "$TEST_BODY"; bash "$SCRIPT" > "$W/out" 2>&1; }
cnt() { python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['mai-push-api']['count'])" "$W/state.json"; }
alerts() { grep -c '^ALERT' "$TEST_LOG" 2>/dev/null || true; }
# 送信本文（Discord の JSON）を解釈し、embed の description に $1 が含まれる通知があれば 0
desc_has() {
  python3 -c '
import json, sys
found = False
for line in open(sys.argv[1], encoding="utf-8"):
    line = line.strip()
    if not line:
        continue
    for e in json.loads(line).get("embeds", []):
        if sys.argv[2] in e.get("description", ""):
            found = True
sys.exit(0 if found else 1)
' "$TEST_BODY" "$1"
}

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
ok "通知に新しい重大エラーが入る" "$(t desc_has 'new-critical')"
ok "通知に重大エラーを出したプロセス名が入る" "$(t desc_has '**mai-push-api**')"
ok "通知に過去の重大エラーは入らない" "$(t bash -c "! grep -q 'old-critical' '$TEST_LOG' '$TEST_BODY'")"
ok "Bot トークンを curl の引数に載せない" "$(t bash -c "! grep -q 'test-token-not-in-argv' '$TEST_LOG'")"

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

# 10. pm2-logrotate の圧縮（compress）有効時は退避先が .log.gz になる（#307）:
#     圧縮済みの退避先の続き（4 件）＋現行全体（2 件）＝ 6 件。退避先にある重大エラーも通知する
rm -f "$W/logs"/*; printf 'Uncaught gz-old\n' > "$L"; printf '{}\n' > "$W/state.json"
run
sleep 1
printf 'Error: g1\nError: g2\nError: g3\nUncaught gz-critical\n' >> "$L"
gzip -c "$L" > "$W/logs/mai-push-api-error__2026-12-23_00-00-00.log.gz"; : > "$L"
printf 'Error: g4\nError: g5\n' >> "$L"
run
ok "圧縮済みの退避先（.log.gz）も続きから数える（6 件）" "$(t test "$(cnt)" = 6)"
ok "圧縮済みの退避先にある重大エラーも通知する" "$(t desc_has 'gz-critical')"
ok "圧縮済みの退避先でも前回までの重大エラーは再通知しない" "$(t bash -c "! grep -q 'gz-old' '$TEST_BODY'")"

# 11. 高エラー継続時のベースライン麻痺防止（issue #375）:
#     前回と同件数（2倍未満）でも絶対しきい値以上なら異常アラートを出す
rm -f "$W/logs"/*; : > "$L"; printf '{}\n' > "$W/state.json"
run
for i in $(seq 1 12); do printf 'Error: steady-a-%d\n' "$i" >> "$L"; done
LOG_ANOMALY_HIGH_ERROR_THRESHOLD=10 run
ok "絶対しきい値以上の初回はアラート発報" "$(t test "$(alerts)" = 1)"
for i in $(seq 1 12); do printf 'Error: steady-b-%d\n' "$i" >> "$L"; done
LOG_ANOMALY_HIGH_ERROR_THRESHOLD=10 run
ok "前回と同件数（2倍未満）でも絶対しきい値以上なら麻痺せずアラート発報" "$(t test "$(alerts)" = 1)"
ok "高エラー継続の理由が通知本文に含まれる" "$(t desc_has '高エラー継続')"

# 12. NB2: ログ抑制で恒久障害が 22〜24 件/日（既定しきい値 100 未満）になっても、
#     consecutive >= 4 により 2 日目・3 日目も「異常なし」に沈黙しないこと。
#     一方で一時瞬断（consecutive 1〜3）は誤報にならないこと。
rm -f "$W/logs"/*; : > "$L"; printf '{}\n' > "$W/state.json"
run
# 一時瞬断（consecutive 1〜3 で 3 件のみ）は異常なし
printf '[Schedule Update] Twitch error: Twitch OAuth token endpoint returned 503 (consecutive 1, next retry in 600s)\n' >> "$L"
printf '[Schedule Update] Twitch error: Twitch OAuth token endpoint returned 503 (consecutive 2, next retry in 1200s)\n' >> "$L"
printf '[Schedule Update] Twitch error: Twitch OAuth token endpoint returned 503 (consecutive 3, next retry in 2400s)\n' >> "$L"
run
ok "一時瞬断（consecutive <= 3・計 3 件）は継続障害として誤報しない（NB2）" "$(t test "$(alerts)" = 0)"

# 恒久障害を 3 日分模擬（1日目 22件 consecutive 1..22、2日目 22件 consecutive 23..44、3日目 23件 consecutive 45..67）
for i in $(seq 1 22); do
  printf '[Schedule Update] Twitch error: Twitch OAuth token endpoint returned 403 (consecutive %d, next retry in 3600s)\n' "$i" >> "$L"
done
run
ok "恒久障害 1 日目（22件・consecutive 22）でアラート発報（NB2）" "$(t test "$(alerts)" = 1)"
for i in $(seq 23 44); do
  printf '[Schedule Update] Twitch error: Twitch OAuth token endpoint returned 403 (consecutive %d, next retry in 3600s)\n' "$i" >> "$L"
done
run
ok "恒久障害 2 日目（22件・2倍未満かつ100未満でも consecutive 44 で検知）（NB2）" "$(t test "$(alerts)" = 1)"
ok "継続障害の理由と詳細行が通知本文に含まれる（NB2）" "$(t desc_has '継続障害（連続 44 回失敗）')"
for i in $(seq 45 67); do
  printf '[Schedule Update] Twitch error: Twitch OAuth token endpoint returned 403 (consecutive %d, next retry in 3600s)\n' "$i" >> "$L"
done
run
ok "恒久障害 3 日目（23件・consecutive 67）も麻痺せず検知（NB2）" "$(t test "$(alerts)" = 1)"

# 13. NB5: しきい値に数値以外が入った場合、比較エラーで検知無効化せず既定値（100 / 4）へフォールバックする
rm -f "$W/logs"/*; : > "$L"; printf '{}\n' > "$W/state.json"
run
for i in $(seq 1 105); do printf 'Error: bad-thresh-a-%d\n' "$i" >> "$L"; done
LOG_ANOMALY_HIGH_ERROR_THRESHOLD="not-a-number" LOG_ANOMALY_SUSTAINED_CONSECUTIVE="invalid" run
ok "非数値しきい値でも既定値100へフォールバックして105件を検知する（NB5）" "$(t test "$(alerts)" = 1)"
for i in $(seq 1 105); do printf 'Error: bad-thresh-b-%d\n' "$i" >> "$L"; done
LOG_ANOMALY_HIGH_ERROR_THRESHOLD="not-a-number" LOG_ANOMALY_SUSTAINED_CONSECUTIVE="invalid" run
ok "非数値しきい値の2日目（105→105件）も既定値100で継続検知する（NB5）" "$(t test "$(alerts)" = 1)"
ok "非数値しきい値でフォールバック警告がログに出る（NB5）" "$(t grep -q '非負整数ではないため既定値' "$W/out")"

echo "[test-log-anomaly] $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
