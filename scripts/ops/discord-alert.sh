#!/bin/bash
# 運用スクリプト共通の Discord Bot API 通知ヘルパー。
# title/description は環境変数経由で Python に渡し、JSON の引用符・改行を安全に処理する。
send_discord_alert() {
    local level="$1" title="$2" desc="$3" source="${4:-ops}"
    if [ -z "${DISCORD_BOT_TOKEN:-}" ] || [ -z "${DISCORD_CHANNEL_ID:-}" ]; then
        return 0
    fi

    local color=3066993
    [ "$level" = "ERROR" ] && color=16711680
    [ "$level" = "WARN" ] && color=16776960

    DISCORD_ALERT_TITLE="$title" \
    DISCORD_ALERT_DESC="$desc" \
    DISCORD_ALERT_COLOR="$color" \
    DISCORD_ALERT_HOST="${HOSTNAME:-$(hostname)}" \
    DISCORD_ALERT_SOURCE="$source" \
    python3 -c '
import datetime
import json
import os
import sys

description = os.environ["DISCORD_ALERT_DESC"].replace("\\n", "\n")[:3900]
payload = {"embeds": [{
    "title": os.environ["DISCORD_ALERT_TITLE"][:256],
    "description": description,
    "color": int(os.environ["DISCORD_ALERT_COLOR"]),
    "footer": {"text": "Host: " + os.environ["DISCORD_ALERT_HOST"] + " | " + os.environ["DISCORD_ALERT_SOURCE"]},
    "timestamp": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
}]}
sys.stdout.write(json.dumps(payload, ensure_ascii=True))
' | curl -s \
        -K <(printf 'header = "Authorization: Bot %s"\n' "$DISCORD_BOT_TOKEN") \
        -H "Content-Type: application/json" \
        -H "User-Agent: mai-push-${source} (https://koinoyamai.love, 1.0)" \
        -X POST "https://discord.com/api/v10/channels/$DISCORD_CHANNEL_ID/messages" \
        --data-binary @- > /dev/null 2>&1
}
