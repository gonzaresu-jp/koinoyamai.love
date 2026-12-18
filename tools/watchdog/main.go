// mai-watchdog: koinoyamai.love の外部死活監視。
//
// 本番サーバーとは別のマシン（Pi）で動かし、公開ページ・API・サーバー直結（Tailscale）・TLS 証明書を
// 定期的に確かめる。連続して失敗したら Discord の webhook に 1 回だけ知らせ、復旧したら 1 回だけ知らせる。
// 監視される側（本番サーバー・Node・Bot）が止まっていても届くよう、通知は Pi から直接送る。
//
// 設定は環境変数（systemd の EnvironmentFile）。詳しくは README.md。
package main

import (
	"context"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func env(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func envInt(key string, def int) int {
	if v, err := strconv.Atoi(env(key, "")); err == nil && v > 0 {
		return v
	}
	return def
}

// buildChecks は監視項目を組み立てる（テストからも使う）。
func buildChecks(site, originURL, originHost string, client *http.Client, tlsMinDays int) []Check {
	site = strings.TrimRight(site, "/")
	checks := []Check{
		// トップ: 実行時ページ（Node が書き出す）か控えが返り、通知履歴の枠があること
		PageCheck("公開ページ（トップ）", client, site+"/", "", "render-pages.mjs", `id="logs"`),
		// 配信アーカイブ
		PageCheck("公開ページ（配信アーカイブ）", client, site+"/archive/", "", "render-pages.mjs", `id="ar-results"`),
		// API（Node）が生きていて、実行時ページの書き出しが正常
		HealthCheck("API（/api/health）", client, site+"/api/health"),
		// TLS 証明書（Cloudflare の自動更新が止まっていないか）
		TLSCheck("TLS 証明書", client, site+"/", tlsMinDays, time.Now),
	}
	if originURL != "" {
		// Cloudflare を通さずサーバーへ直接（Tailscale）。公開ページだけ落ちていれば Cloudflare 側、
		// こちらも落ちていればサーバー側の問題と切り分けられる
		checks = append(checks, PageCheck("サーバー直結（Cloudflare を経由しない）", client, strings.TrimRight(originURL, "/")+"/", originHost, `id="logs"`))
	}
	return checks
}

func main() {
	once := flag.Bool("once", false, "1 回だけ確認して終了する（試運転用。通知はしきい値に関係なくログに出す）")
	flag.Parse()

	logf := log.New(os.Stdout, "", log.LstdFlags).Printf
	timeout := time.Duration(envInt("WATCHDOG_TIMEOUT_SEC", 15)) * time.Second
	client := newClient(timeout)

	site := env("WATCHDOG_SITE", "https://koinoyamai.love")
	checks := buildChecks(site, env("WATCHDOG_ORIGIN_URL", ""), env("WATCHDOG_ORIGIN_HOST", "koinoyamai.love"), client, envInt("WATCHDOG_TLS_MIN_DAYS", 14))

	var notifier Notifier = LogNotifier{Logf: logf}
	if hook := env("WATCHDOG_DISCORD_WEBHOOK", ""); hook != "" {
		hostname, _ := os.Hostname()
		notifier = &DiscordNotifier{WebhookURL: hook, Client: newClient(timeout), Host: hostname}
	} else {
		logf("WATCHDOG_DISCORD_WEBHOOK が未設定のため、通知はログに出すだけにします")
	}

	m := &Monitor{
		Checks:    checks,
		Reach:     ReachCheck(client, env("WATCHDOG_REACH_URL", "https://www.cloudflare.com/cdn-cgi/trace")),
		Notifier:  notifier,
		Threshold: envInt("WATCHDOG_FAIL_THRESHOLD", 3),
		Timeout:   timeout,
		Logf:      logf,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if *once {
		m.Threshold = 1
		m.Notifier = LogNotifier{Logf: logf}
		m.Tick(ctx)
		failed := 0
		for _, c := range checks {
			if st := m.state[c.Name]; st != nil && st.fails > 0 {
				failed++
			}
		}
		logf("試運転: %d 項目中 %d 項目が失敗", len(checks), failed)
		// ReachCheck が失敗すると個別チェックを実行せず Tick が戻るため、
		// state だけを見て成功扱いにしない。
		if failed > 0 || m.reachFails > 0 {
			if m.reachFails > 0 {
				logf("試運転: 監視側のネット接続を確認できませんでした")
			}
			os.Exit(1)
		}
		return
	}

	interval := time.Duration(envInt("WATCHDOG_INTERVAL_SEC", 60)) * time.Second
	logf("監視を開始: %s（%d 項目、間隔 %s、%d 回連続失敗で通知）", site, len(checks), interval, m.Threshold)
	m.Run(ctx, interval)
	logf("監視を終了")
}
