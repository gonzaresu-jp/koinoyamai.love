#!/bin/bash
# 日次ログ異常検知: pm2 ログのエラー率を監視し、異常があれば Discord 通知する
# cron: 0 6 * * * /var/www/html/koinoyamai.love/scripts/ops/log-anomaly.sh >> /var/www/html/koinoyamai.love/logs/log-anomaly.log 2>&1
set -uo pipefail

BASE="/var/www/html/koinoyamai.love"
PM2_LOG_DIR="${LOG_ANOMALY_PM2_LOG_DIR:-$HOME/.pm2/logs}"
STATE_FILE="${LOG_ANOMALY_STATE_FILE:-/var/lib/mai-push/log-anomaly-state.json}"
NODE_BIN="${NODE_BIN:-$HOME/.nvm/versions/node/v24.22.3/bin/node}"
[ -x "$NODE_BIN" ] || NODE_BIN="node"
source "$(dirname "$0")/discord-alert.sh"

env_val() {
    grep -m1 "^$1=" "$BASE/.env" 2>/dev/null | cut -d= -f2- | tr -d "\"'" | tr -d ' \r\n'
}
DISCORD_BOT_TOKEN="${DISCORD_BOT_TOKEN:-$(env_val DISCORD_BOT_TOKEN)}"
DISCORD_CHANNEL_ID="${DISCORD_CHANNEL_ID:-$(env_val DISCORD_CHANNEL_ID)}"
HOSTNAME=$(hostname)

send_alert() {
    local level="$1" title="$2" desc="$3"
    [ -z "$DISCORD_BOT_TOKEN" ] || [ -z "$DISCORD_CHANNEL_ID" ] && return 0
    send_discord_alert "$level" "$title" "$desc" "log-anomaly"
}

log() { echo "[$(date '+%F %T')] $*"; }

# --- 監視対象プロセス ---
PROCS="mai-push-api mai-push-worker discord-bot"

# --- しきい値の厳密整数パース（非数値による比較エラー・検知無効化を防止）---
parse_nonneg_int() {
    local name="$1" raw="$2" def="$3"
    if [[ "$raw" =~ ^[0-9]+$ ]]; then
        printf '%s' "$((10#$raw))"
    else
        log "WARN: $name='$raw' は非負整数ではないため既定値 $def を使用します" >&2
        printf '%s' "$def"
    fi
}

# --- 高エラー継続の絶対しきい値（ベースライン麻痺防止）---
# 前回比 2 倍ルールだけだと、毎日 500 件以上の定常エラーが続いたときに
# 「前回と同じ件数＝異常なし」と判定されて麻痺する（issue #375）。
# 0 を明示指定すると無効化。非数値は既定値 100 へフォールバック。
HIGH_ERROR_THRESHOLD="$(parse_nonneg_int LOG_ANOMALY_HIGH_ERROR_THRESHOLD "${LOG_ANOMALY_HIGH_ERROR_THRESHOLD:-100}" 100)"

# --- 継続障害（ログ抑制中の連続失敗）の検知しきい値 ---
# バックオフ＋1時間ごとのログ抑制が入ると、恒久障害（例: Twitch 認証失効・vector-sync 500）は
# 約 22〜24 件/日となり、2 日目以降は「前回比 2 倍超」も「絶対しきい値 100」も満たさない。
# エラー行に含まれる `consecutive N`（連続失敗回数）がしきい値以上（既定 4 ≒ 1 時間超継続）なら
# 継続障害として検知する（1〜3 回の一時瞬断は対象外にして誤報を抑える）。0 で無効化。
SUSTAINED_CONSECUTIVE_THRESHOLD="$(parse_nonneg_int LOG_ANOMALY_SUSTAINED_CONSECUTIVE "${LOG_ANOMALY_SUSTAINED_CONSECUTIVE:-4}" 4)"

# --- エラーパターン ---
# これらにマッチする行を「エラー」としてカウントする
ERROR_PATTERNS="ERROR|Error:|error:|FATAL|fatal|Uncaught|uncaught|Exception|SQLITE_BUSY|ECONNREFUSED|ETIMEDOUT|AbortError|TypeError|ReferenceError|SyntaxError|Cannot find module|MODULE_NOT_FOUND"

# --- 前回実行からの差分を走査する ---
# PM2 のエラーログは行頭に日時が付かない行（スタックトレース・console.error の素の出力）が大半のため、
# 「行頭の日付で今日分を絞る」方式では実ログのほぼ全件が除外され、監視が盲目になる（PR #299 レビュー B3）。
# そこで「前回実行時点のファイル位置（inode + バイト位置）」を状態に記録し、その後に追記された部分だけを
# 走査する。エラー数（count）と重大エラー（criticals）は**同じ区間**から数える（過去の重大エラーを毎日
# 再通知しない）。
#   - 同じ inode でサイズが記録以上 → 記録位置から末尾まで
#   - inode が変わった（pm2-logrotate の rename） → 旧 inode のローテート済みファイルを記録位置から、
#     それ以外で前回実行より後に更新されたローテート済みファイルは全体、現行ファイルは先頭から
#   - 同じ inode でサイズが縮んだ、または前回実行後に新規ローテート済みが出来た（copytruncate。縮んだ後に
#     前回位置以上まで伸びた場合も含む） → 前回実行後に作られた最新のローテート済みファイルを
#     記録位置から、それ以外の新しいローテート済みファイルは全体、現行ファイルは先頭から
#   - 位置の記録が無い（初回・旧形式の状態ファイル） → 位置だけ記録し、その回は通知しない
#   - ローテート済みファイルは pm2-logrotate の圧縮（compress）有効時の .log.gz も対象にする（#307）
# 出力（US \x1f 区切り・1 プロセス 1 行）: proc count prev_count baseline(0/1) max_consec 重大エラーの要約 継続障害の要約
CRITICAL_PATTERNS="Uncaught|FATAL|SQLITE_BUSY|ECONNREFUSED|MODULE_NOT_FOUND|Cannot find module"

scan_logs() {
    LA_DIR="$PM2_LOG_DIR" LA_PROCS="$PROCS" LA_STATE="$STATE_FILE" LA_TODAY="$TODAY" \
    LA_ERR="$ERROR_PATTERNS" LA_CRIT="$CRITICAL_PATTERNS" LA_SUSTAINED="$SUSTAINED_CONSECUTIVE_THRESHOLD" python3 -c '
import glob, gzip, json, os, re, sys, tempfile, time, zlib

d = os.environ["LA_DIR"]
state_path = os.environ["LA_STATE"]
err_re = re.compile(os.environ["LA_ERR"])
crit_re = re.compile(os.environ["LA_CRIT"])
consec_re = re.compile(r"\bconsecutive\s+([0-9]+)\b")
sustained_th = int(os.environ.get("LA_SUSTAINED", "4") or "0")
try:
    with open(state_path, encoding="utf-8") as f:
        old = json.load(f)
    if not isinstance(old, dict):
        old = {}
except Exception:
    old = {}

def read_from(path, offset):
    # pm2-logrotate の compress 有効時、退避先は .log.gz になる（#307）。offset は圧縮前のバイト位置なので
    # 展開しながら読み進めれば同じ位置から続きを読める。書き込み途中で末尾が欠けた .gz は読めた分だけ使う
    opener = gzip.open if path.endswith(".gz") else open
    chunks = []
    try:
        with opener(path, "rb") as f:
            f.seek(max(0, offset))
            while True:
                b = f.read1(1 << 16)  # read() だと末尾欠けの例外で読めた分まで捨てるため read1
                if not b:
                    break
                chunks.append(b)
    except (OSError, EOFError, zlib.error):
        pass
    return b"".join(chunks).decode("utf-8", "replace").splitlines()

now = time.time()
new_state = {}
for proc in os.environ["LA_PROCS"].split():
    cur = os.path.join(d, proc + "-error.log")
    prev = old.get(proc) if isinstance(old.get(proc), dict) else {}
    try:
        st = os.stat(cur)
        cur_ino, cur_size = st.st_ino, st.st_size
    except OSError:
        cur_ino, cur_size = None, 0
    p_ino, p_off, p_at = prev.get("inode"), prev.get("offset"), prev.get("at")
    baseline = not (isinstance(p_off, int) and isinstance(p_at, (int, float)))
    lines = []
    if not baseline:
        rotated = []
        pattern = os.path.join(d, glob.escape(proc) + "-error__*.log")
        for r in glob.glob(pattern) + glob.glob(pattern + ".gz"):
            try:
                rs = os.stat(r)
            except OSError:
                continue
            rotated.append((rs.st_mtime, rs.st_ino, r))
        rotated.sort()
        # 前回実行後に作られた（mtime > 前回時刻）ローテート済み。copytruncate の退避先はここに現れる
        newer = [x for x in rotated if x[0] > p_at]
        if cur_ino is not None and cur_ino == p_ino and cur_size >= p_off and not newer:
            lines = read_from(cur, p_off)
        else:
            renamed = [x for x in rotated if x[1] == p_ino]
            # copytruncate: 同じ inode が縮んだ、または縮んだ後に再び伸びた（新規ローテート済みがある）→ 直後に作られた（最も古い新規）ローテート済みが前回の続き
            truncated = cur_ino is not None and cur_ino == p_ino
            cont = renamed[-1] if renamed else (newer[0] if truncated and newer else None)
            if cont is not None:
                lines += read_from(cont[2], p_off)
            for x in newer:
                if cont is None or x[2] != cont[2]:
                    lines += read_from(x[2], 0)
            if cur_ino is not None:
                lines += read_from(cur, 0)
    err_lines = [l for l in lines if err_re.search(l)]
    count = len(err_lines)
    crits = [l for l in lines if crit_re.search(l)][-5:]
    max_consec = 0
    sustained_line = ""
    for l in err_lines:
        m = consec_re.search(l)
        if m:
            n = int(m.group(1))
            if n >= max_consec:
                max_consec = n
                sustained_line = l
    prev_count = prev.get("count", 0) if isinstance(prev.get("count", 0), int) else 0
    summary = " ".join(c.strip() for c in crits[:3])
    summary = re.sub(r"[\x00-\x1f\x7f\\\\\"]", " ", summary)[:200]
    sustained_summary = ""
    if sustained_th > 0 and max_consec >= sustained_th:
        sustained_summary = re.sub(r"[\x00-\x1f\x7f\\\\\"]", " ", sustained_line.strip())[:200]
    print("\x1f".join([proc, str(count), str(prev_count), "1" if baseline else "0", str(max_consec), summary, sustained_summary]))
    new_state[proc] = {"count": count, "date": os.environ["LA_TODAY"],
                       "inode": cur_ino, "offset": cur_size, "at": now}

os.makedirs(os.path.dirname(state_path) or ".", exist_ok=True)
fd, tmp = tempfile.mkstemp(prefix=os.path.basename(state_path) + ".", dir=os.path.dirname(state_path) or ".")
with os.fdopen(fd, "w", encoding="utf-8") as f:
    json.dump(new_state, f)
    f.write("\n")
os.replace(tmp, state_path)
'
}

# --- main ---
# 初回実行時はベースラインを記録するだけでアラートは送らない
FIRST_RUN=0
if [ ! -f "$STATE_FILE" ]; then
    FIRST_RUN=1
    log "初回実行: ベースラインを記録します（アラートは送りません）"
fi
TODAY=$(date +%Y%m%d)
ALERT_NEEDED=0
ALERT_MSG=""

if ! SCAN_OUT="$(scan_logs | tr -d '\r')"; then
    log "ERROR: ログの走査または状態ファイル（$STATE_FILE）の更新に失敗"
    send_alert "ERROR" "Log Anomaly: 監視の実行に失敗" "pm2 ログの走査または状態ファイルの更新に失敗しました。log-anomaly.log を確認してください。"
    exit 1
fi

while IFS=$'\x1f' read -r proc CURRENT PREV BASELINE MAX_CONSEC CRIT_SUMMARY SUSTAINED_SUMMARY; do
    [ -n "$proc" ] || continue
    if [ "$BASELINE" = "1" ]; then
        log "$proc: ログ位置を記録（前回位置の記録が無いため、この回は数えない）"
        continue
    fi
    log "$proc: errors since last run=$CURRENT, previous run=$PREV"

    # 異常判定: 前回の 2 倍以上、前回 0 で今回 5 件以上、絶対しきい値以上の高エラー継続、
    # ログ抑制中の継続障害（consecutive >= しきい値）、または重大エラーあり
    ANOMALY=0
    ANOMALY_REASON=""
    if [ "$PREV" -gt 0 ] && [ "$CURRENT" -gt $((PREV * 2)) ]; then
        ANOMALY=1
        ANOMALY_REASON="前回の 2 倍以上"
    elif [ "$PREV" -eq 0 ] && [ "$CURRENT" -ge 5 ]; then
        ANOMALY=1
        ANOMALY_REASON="前回 0 件から 5 件以上へ増加"
    fi
    if [ "$HIGH_ERROR_THRESHOLD" -gt 0 ] && [ "$CURRENT" -ge "$HIGH_ERROR_THRESHOLD" ]; then
        ANOMALY=1
        if [ -n "$ANOMALY_REASON" ]; then
            ANOMALY_REASON="${ANOMALY_REASON}・高エラー継続（しきい値 ${HIGH_ERROR_THRESHOLD} 件以上）"
        else
            ANOMALY_REASON="高エラー継続（しきい値 ${HIGH_ERROR_THRESHOLD} 件以上）"
        fi
    fi
    if [ -n "$SUSTAINED_SUMMARY" ]; then
        ANOMALY=1
        if [ -n "$ANOMALY_REASON" ]; then
            ANOMALY_REASON="${ANOMALY_REASON}・継続障害（連続 ${MAX_CONSEC} 回失敗）"
        else
            ANOMALY_REASON="継続障害（連続 ${MAX_CONSEC} 回失敗）"
        fi
    fi
    if [ -n "$CRIT_SUMMARY" ]; then
        ANOMALY=1
        ALERT_MSG="${ALERT_MSG}\\n**$proc**: $CURRENT 件 (前回 $PREV 件)\\n重大エラー: $CRIT_SUMMARY"
    elif [ "$ANOMALY" -eq 1 ]; then
        ALERT_MSG="${ALERT_MSG}\\n**$proc**: $CURRENT 件 (前回 $PREV 件) — ${ANOMALY_REASON}"
        if [ -n "$SUSTAINED_SUMMARY" ]; then
            ALERT_MSG="${ALERT_MSG}\\n継続障害: $SUSTAINED_SUMMARY"
        fi
    fi
    if [ "$ANOMALY" -eq 1 ]; then
        ALERT_NEEDED=1
    fi
done <<< "$SCAN_OUT"

if [ "$FIRST_RUN" -eq 1 ]; then
    log "初回実行: ベースライン記録完了（アラートスキップ）"
elif [ "$ALERT_NEEDED" -eq 1 ]; then
    send_alert "WARN" "Log Anomaly: エラー率が上昇" "$ALERT_MSG"
    log "ALERT sent: $ALERT_MSG"
else
    log "OK: 異常なし"
fi

exit 0
