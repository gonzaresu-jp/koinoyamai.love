#!/usr/bin/env bash
# deploy.sh — テンプレートから生成した nginx 設定を本番へ配置する（フェーズ2）
#
# 使い方:
#   bash scripts/nginx/deploy.sh            # dry-run: render + 本番との diff + サンドボックス nginx -t のみ。本番へは書かない
#   sudo bash scripts/nginx/deploy.sh --apply   # 配置する（要 root。本番 nginx を reload する）
#   ※ 通常は自動で反映される（auto-apply.sh。本番の自動デプロイが済んだコミットのテンプレートを root の timer が配置）。
#     手で実行するのは自動反映を入れていないときや、急ぎのときだけ
#   --allow-stale  # ツリーが origin/main と異なる／未コミット変更を含む状態での適用を明示的に許可する
#
# ツリーの最新性ガード（2026-11-29 の反映漏れ事故の再発防止）:
#   適用（--apply）は HEAD が origin/main と一致し、作業ツリーがクリーンなときだけ実行する。
#   実例: #165 の適用が auto-deploy のツリー更新より 25 秒早く走り、古いテンプレートを
#   配置してしまった（適用 → ツリー更新の順になった）。差し込む側が止まる仕組みが無かった。
#   dry-run は警告のみ。オフライン等で確認不能な場合も --allow-stale で明示的に通せる。
#
# --apply の流れ:
#   0. ツリーの最新性確認（上記）
#   1. render（render.sh、一時ディレクトリへ生成）
#   2. メンテナンス ON 検出 → ON なら中止（fail-closed。下記）
#   3. 生成結果をサンドボックスで nginx -t（配置前検証）
#   4. /etc/nginx の現行ファイルを *.bak-template-<日時> へバックアップ
#   5. 配置 → 本番 nginx -t → systemctl reload nginx
#   6. いずれか失敗したらバックアップへ自動で戻し、nginx -t で復旧を確認してから終了する
#
# 配置対象（render の生成物のうち、本番で有効な設定だけ）:
#   nginx.conf / mai-test.conf / media.conf / discord.conf / snippets/mai-security-headers.conf /
#   snippets/ext-security-headers.conf（koinoyamai.love 以外のアプリ用。PR #144）
# snippets/maintenance.conf は配置しない:
#   メンテナンス OFF の通常状態では本番に存在しないのが正であり、
#   配置は apply-maintenance.sh --on の役割（スニペット単体では include されないため無害だが、
#   「OFF = ファイルなし」という apply-maintenance の状態管理と揃える）。
#
# メンテナンス ON の間は配置しない:
#   生成結果はメンテナンス OFF の状態（include 行なし）なので、ON のまま配置すると
#   メンテナンスが無言で解除されてしまう。先に apply-maintenance.sh --off で解除すること。
#
# .env の場所: render.sh と同じ（ENV_FILE 環境変数、既定はリポジトリ直下の .env）。
#   本番配置は本番ツリー（/var/www/html/koinoyamai.love）で実行する想定。
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
MODE="dry-run"
ALLOW_STALE=0
for ARG in "$@"; do
  case "$ARG" in
    --apply) MODE="apply" ;;
    --allow-stale) ALLOW_STALE=1 ;;
    *) echo "usage: bash scripts/nginx/deploy.sh [--apply] [--allow-stale]" >&2; exit 1 ;;
  esac
done

# --- 0. ツリーの最新性（2026-11-29 の反映漏れ事故の再発防止） ---
# このスクリプトは「実行した時点のツリー」から render する。ツリーが古いままだと
# 古いテンプレートを配置してしまう（#165 で auto-deploy より 25 秒早く適用して実害があった）。
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

# git はリポジトリの持ち主として実行する（2026-12-02 実事故）:
#   sudo で --apply したとき、root のまま git fetch / status を実行すると .git/index や FETCH_HEAD が
#   root の持ち物で書き換わり、以後 auto-deploy（持ち主のユーザーで動く）の git fetch が
#   「.git/index: index file open failed」で失敗し続けて、本番に何も反映されなくなった。
#   root で動いていても git だけは持ち主のユーザー・その HOME で動かし、.git に root の持ち物を作らない。
REPO_OWNER="$(stat -c %U "$REPO_ROOT/.git" 2>/dev/null || echo "")"
GIT_AS=()
if [ "$(id -u)" -eq 0 ] && [ -n "$REPO_OWNER" ] && [ "$REPO_OWNER" != "root" ]; then
  OWNER_HOME="$(getent passwd "$REPO_OWNER" | cut -d: -f6)"
  if command -v runuser >/dev/null 2>&1; then
    GIT_AS=(runuser -u "$REPO_OWNER" -- env HOME="${OWNER_HOME:-/}")
  else
    GIT_AS=(sudo -u "$REPO_OWNER" -H --)
  fi
fi
rgit() { ${GIT_AS[@]+"${GIT_AS[@]}"} git -C "$REPO_ROOT" "$@"; }

# 既に root の持ち物が混ざっていたら知らせる（auto-deploy が止まっている可能性が高い）
if [ -n "$REPO_OWNER" ] && [ "$REPO_OWNER" != "root" ] && [ -n "$(find "$REPO_ROOT/.git" ! -user "$REPO_OWNER" -print -quit 2>/dev/null)" ]; then
  echo "[WARN] ${REPO_ROOT}/.git に ${REPO_OWNER} 以外の持ち物のファイルがあります。auto-deploy の git が失敗します" >&2
  echo "       直す: sudo chown -R ${REPO_OWNER}: ${REPO_ROOT}/.git" >&2
fi

TREE_ISSUE=""
# NGINX_DEPLOY_PINNED=1: auto-apply.sh から呼ぶとき。root クローンは呼び出し側が fetch して対象コミットに固定済みなので、
#   ここで fetch し直さない（判定から配置までの間に main が進むと、最新性チェックで一時的に失敗してしまうため）
FETCH_OK=1
if [ "${NGINX_DEPLOY_PINNED:-}" != "1" ] && ! rgit fetch origin main --quiet 2>/dev/null; then
  FETCH_OK=0
fi
if [ "$FETCH_OK" -eq 0 ]; then
  echo "[WARN] origin/main を取得できません（オフライン?）。ツリーの最新性を確認できません" >&2
elif ! TREE_HEAD="$(rgit rev-parse HEAD 2>/dev/null)" || ! TREE_REMOTE="$(rgit rev-parse origin/main 2>/dev/null)"; then
  TREE_ISSUE="git リポジトリの状態を確認できません"
elif [ "$TREE_HEAD" != "$TREE_REMOTE" ]; then
  TREE_ISSUE="HEAD が origin/main と異なります（HEAD=$(rgit rev-parse --short HEAD) / origin/main=$(rgit rev-parse --short origin/main)）"
elif [ -n "$(rgit status --porcelain 2>/dev/null)" ]; then
  TREE_ISSUE="作業ツリーに未コミットの変更があります"
fi
if [ -n "$TREE_ISSUE" ]; then
  if [ "$MODE" = "apply" ] && [ "$ALLOW_STALE" -eq 0 ]; then
    echo "[ERR] ${TREE_ISSUE} のため中止します。このまま適用すると古い（または意図しない）テンプレートを配置します（2026-11-29 実例）" >&2
    echo "      最新へ: git -C ${REPO_ROOT} pull --ff-only && bash scripts/nginx/deploy.sh --apply" >&2
    echo "      意図的にこの状態で適用する: --allow-stale を付ける" >&2
    exit 1
  fi
  echo "[WARN] ${TREE_ISSUE}$([ "$ALLOW_STALE" -eq 1 ] && echo '（--allow-stale 指定のため続行）' || echo '（dry-run のため続行）')" >&2
fi

TARGETS=(
  "nginx.conf"
  "mai-test.conf"
  "media.conf"
  "discord.conf"
  "snippets/mai-security-headers.conf"
  "snippets/ext-security-headers.conf"
)
# 配置先（既定 /etc/nginx。サンドボックス検証時のみ環境変数で差し替える）
NGINX_DIR="${NGINX_DIR:-/etc/nginx}"

# --apply は nginx 設定を変更する root の経路（auto-apply.sh・apply-maintenance.sh）と同じ排他ロックを取る。
#   メンテナンス ON 検出から配置・reload までの間に apply-maintenance.sh が割り込むと、
#   ON にした直後の設定を（メンテナンス OFF の生成結果で）上書きしてしまうため。
#   auto-apply.sh から呼ばれるとき（NGINX_DEPLOY_PINNED=1）は、呼び出し元が同じロックを保持したまま
#   呼んでいるので取り直さない（別に開き直すと自分自身と競合して止まる）。
#   root 以外（サンドボックス検証など）は /etc/nginx に書けないため取らない。
if [ "$MODE" = "apply" ] && [ "$(id -u)" -eq 0 ] && [ "${NGINX_DEPLOY_PINNED:-}" != "1" ]; then
  NGINX_LOCK_FILE="/var/lib/koinoyamai-nginx/lock"
  mkdir -p "$(dirname "$NGINX_LOCK_FILE")"
  exec 9>"$NGINX_LOCK_FILE"
  flock -w 600 9 || { echo "[ERR] nginx 設定の自動反映・メンテナンス切り替えが実行中のため待ちきれませんでした: $NGINX_LOCK_FILE" >&2; exit 1; }
fi

WORK="$(mktemp -d /tmp/nginx-deploy.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT
RENDERED="$WORK/rendered"

echo "=== nginx deploy (mode: $MODE) ==="

# 1. render
bash "$SCRIPT_DIR/render.sh" "$RENDERED" >/dev/null
echo "[OK] render: $RENDERED"

# 2. メンテナンス ON 検出（dry-run でも状態として報告する）
MAINT_ON=0
if grep -q 'snippets/maintenance.conf' "$NGINX_DIR/nginx.conf" "$NGINX_DIR/mai-test.conf" 2>/dev/null \
   || [ -f "$NGINX_DIR/snippets/maintenance.conf" ]; then
  MAINT_ON=1
fi
if [ "$MAINT_ON" -eq 1 ]; then
  echo "[WARN] メンテナンス ON の状態です（snippets/maintenance.conf が有効）"
  if [ "$MODE" = "apply" ]; then
    echo "[ERR] メンテナンス ON のまま配置すると解除されてしまうため中止します。先に apply-maintenance.sh --off で解除してください" >&2
    exit 1
  fi
fi

# 本番との diff（dry-run の主出力。apply 時も事前確認として出す）
echo "--- 本番との diff ---"
DIFF_FOUND=0
UNCOMPARED=()
for f in "${TARGETS[@]}"; do
  if [ -f "$NGINX_DIR/$f" ] && [ ! -r "$NGINX_DIR/$f" ]; then
    # nginx.conf は秘密値を含むため 0600（root のみ）で配置している
    echo "  比較不可（読み取り権限なし。sudo で実行すると比較できます）: $f"
    UNCOMPARED+=("$f")
  elif [ -f "$NGINX_DIR/$f" ] && diff -q "$RENDERED/$f" "$NGINX_DIR/$f" >/dev/null 2>&1; then
    echo "  一致: $f"
  else
    echo "  差分あり: $f"
    DIFF_FOUND=1
  fi
done
if [ "$DIFF_FOUND" -eq 0 ] && [ "${#UNCOMPARED[@]}" -eq 0 ]; then
  echo "  （全ファイル一致。本番はテンプレートと同内容です）"
elif [ "$DIFF_FOUND" -eq 0 ]; then
  echo "  （比較できたファイルは一致。未比較: ${UNCOMPARED[*]}。全件の確認は sudo で実行してください）"
fi

# 3. サンドボックス nginx -t（生成結果そのものは書き換えず、コピー側だけパス等を付け替える）
#    付け替え: /etc/nginx → サンドボックス、ログ/pid → サンドボックス、listen 80 → 18080
#    （一般ユーザでは特権ポートに bind できないため。root 実行時も実ポートと競合させない）
#    Certbot の証明書類が読めないユーザで実行する場合は、自己署名のダミーへ差し替える
#    （root 実行時は実ファイルで検証する）。
sandbox_test() {
  local sb="$WORK/sandbox"
  mkdir -p "$sb/etc/nginx/snippets" "$sb/log" "$sb/run" "$sb/ssl"
  cp -a "$RENDERED/." "$sb/etc/nginx/"
  cp "$NGINX_DIR/mime.types" "$NGINX_DIR/fastcgi_params" "$sb/etc/nginx/"
  cp "$NGINX_DIR/mime.types" "$sb/mime.types"
  if [ ! -r /etc/letsencrypt/options-ssl-nginx.conf ]; then
    openssl req -x509 -newkey rsa:2048 -nodes \
      -keyout "$sb/ssl/privkey.pem" -out "$sb/ssl/fullchain.pem" \
      -days 1 -subj "/CN=localhost" >/dev/null 2>&1
    printf 'ssl_protocols TLSv1.2 TLSv1.3;\nssl_prefer_server_ciphers off;\n' > "$sb/etc/nginx/options-ssl-test.conf"
    openssl dhparam -out "$sb/ssl/dhparams.pem" 2048 >/dev/null 2>&1
  fi
  find "$sb/etc/nginx" -type f -name '*.conf' -exec sed -i \
    -e "s|/etc/nginx/|$sb/etc/nginx/|g" \
    -e "s|/var/log/nginx/|$sb/log/|g" \
    -e "s|/run/nginx.pid|$sb/run/nginx.pid|g" \
    -e 's/listen \[::\]:80;/listen [::]:18080;/' \
    -e 's/listen 80;/listen 18080;/' \
    {} +
  if [ ! -r /etc/letsencrypt/options-ssl-nginx.conf ]; then
    sed -i \
      -e "s|ssl_certificate .*|ssl_certificate $sb/ssl/fullchain.pem;|" \
      -e "s|ssl_certificate_key .*|ssl_certificate_key $sb/ssl/privkey.pem;|" \
      -e "s|include /etc/letsencrypt/options-ssl-nginx.conf;.*|include $sb/etc/nginx/options-ssl-test.conf;|" \
      -e "s|ssl_dhparam .*|ssl_dhparam $sb/ssl/dhparams.pem;|" \
      "$sb/etc/nginx/nginx.conf"
  fi
  nginx -t -c "$sb/etc/nginx/nginx.conf" -p "$sb"
}
echo "--- サンドボックス nginx -t ---"
if sandbox_test; then
  echo "[OK] nginx -t (sandbox)"
else
  echo "[ERR] 生成結果の nginx -t が失敗したため中止します（本番は無変更）" >&2
  exit 1
fi

if [ "$MODE" = "dry-run" ]; then
  echo "=== dry-run 終了（本番は無変更です） ==="
  echo "  配置するには: sudo bash scripts/nginx/deploy.sh --apply"
  exit 0
fi

# ここから --apply（root 必須）
if [ "$(id -u)" -ne 0 ]; then
  echo "[ERR] --apply は sudo で実行してください" >&2
  exit 1
fi

# 4. バックアップ
BAK_TS="$(date +%Y%m%d-%H%M%S-%N)"
MISSING_LIST="$WORK/missing-targets"
MODE_LIST="$WORK/original-modes"
: > "$MISSING_LIST"
: > "$MODE_LIST"
for f in "${TARGETS[@]}"; do
  if [ -f "$NGINX_DIR/$f" ]; then
    cp -a "$NGINX_DIR/$f" "$NGINX_DIR/$f.bak-template-$BAK_TS"
    # バックアップも秘密値を含み得るので root のみにする。復旧時に戻せるよう元の権限を記録する
    printf '%s %s\n' "$(stat -c %a "$NGINX_DIR/$f")" "$f" >> "$MODE_LIST"
    chmod 600 "$NGINX_DIR/$f.bak-template-$BAK_TS"
  else
    # 配置前に存在しなかったファイルは、復旧時に削除できるよう記録する
    echo "$f" >> "$MISSING_LIST"
  fi
done
echo "[OK] バックアップ: *.bak-template-$BAK_TS"

restore_from_backup() {
  echo "[WARN] バックアップへ戻します: *.bak-template-$BAK_TS" >&2
  for f in "${TARGETS[@]}"; do
    if grep -qx "$f" "$MISSING_LIST"; then
      rm -f "$NGINX_DIR/$f"
    elif [ -f "$NGINX_DIR/$f.bak-template-$BAK_TS" ]; then
      cp -a "$NGINX_DIR/$f.bak-template-$BAK_TS" "$NGINX_DIR/$f"
      orig_mode="$(awk -v f="$f" '$2 == f { print $1 }' "$MODE_LIST")"
      [ -n "$orig_mode" ] && chmod "$orig_mode" "$NGINX_DIR/$f"
    fi
  done
  if nginx -t; then
    echo "[OK] 復元後の nginx -t は通りました" >&2
  else
    echo "[ERR] 復元後も nginx -t が失敗しています。手動確認が必要です" >&2
  fi
}

# 5. 配置 → nginx -t → reload
# 途中で止められたら（timer のタイムアウト・Ctrl-C 等）半端な設定を残さないよう、バックアップへ戻してから終わる
trap 'echo "[ERR] 配置の途中で中断されました" >&2; restore_from_backup; systemctl reload nginx || true; exit 1' TERM INT HUP
for f in "${TARGETS[@]}"; do
  # 秘密値（TAILNET_ADMIN_SECRET）を含むのは nginx.conf のみ。読むのは root の master だけなので 0600 で足りる
  mode=0644
  [ "$f" = "nginx.conf" ] && mode=0600
  install -m "$mode" -o root -g root "$RENDERED/$f" "$NGINX_DIR/$f"
done
echo "[OK] 配置完了"

if ! nginx -t; then
  echo "[ERR] 配置後の nginx -t が失敗しました" >&2
  restore_from_backup
  exit 1
fi

if ! systemctl reload nginx; then
  echo "[ERR] reload が失敗しました" >&2
  restore_from_backup
  # 復元した設定で再度 reload を試みる（旧設定へ戻すため）
  systemctl reload nginx || echo "[ERR] 復元後の reload も失敗しています。手動確認が必要です" >&2
  exit 1
fi

trap - TERM INT HUP
CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 http://127.0.0.1:1717/ || echo 000)"
echo "  疎通確認: http://127.0.0.1:1717/ → HTTP $CODE（200 が期待値）"
if [ "$CODE" != "200" ]; then
  echo "[WARN] 期待と異なる応答です。ログを確認してください（設定の復元はしていません）" >&2
fi
echo "=== 配置完了 ==="
