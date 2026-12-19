package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Check は 1 つの監視項目。Run はエラーなら異常（メッセージは通知にそのまま出るので短く・秘密を含めない）。
type Check struct {
	Name string
	Run  func(ctx context.Context) error
}

// maxBody は読み込む本文の上限（巨大な応答でメモリを使い切らない）。
const maxBody = 2 << 20

func fetch(ctx context.Context, client *http.Client, url, host string) (*http.Response, string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, "", err
	}
	req.Header.Set("User-Agent", "mai-watchdog/1")
	req.Header.Set("Cache-Control", "no-cache")
	if host != "" {
		req.Host = host
	}
	res, err := client.Do(req)
	if err != nil {
		return nil, "", err
	}
	defer res.Body.Close()
	b, err := io.ReadAll(io.LimitReader(res.Body, maxBody))
	if err != nil {
		return res, "", fmt.Errorf("本文の読み取りに失敗: %w", err)
	}
	return res, string(b), nil
}

// PageCheck は URL が 200 を返し、本文に markers がすべて含まれることを確かめる。
// host を指定すると Host ヘッダを上書きする（Tailscale 経由でサーバーへ直接つなぐとき用）。
func PageCheck(name string, client *http.Client, url, host string, markers ...string) Check {
	return Check{Name: name, Run: func(ctx context.Context) error {
		res, body, err := fetch(ctx, client, url, host)
		if err != nil {
			return shortErr(err)
		}
		if res.StatusCode != http.StatusOK {
			return fmt.Errorf("HTTP %d", res.StatusCode)
		}
		for _, m := range markers {
			if !strings.Contains(body, m) {
				return fmt.Errorf("本文に %q が無い（壊れたページ・別のページの可能性）", m)
			}
		}
		return nil
	}}
}

// healthResponse は /api/health の応答のうち監視に使う部分。
type healthResponse struct {
	Status       string            `json:"status"`
	RuntimePages map[string]string `json:"runtimePages"`
}

// HealthCheck は /api/health が status=ok で、実行時ページ（index / archive）の書き出しがすべて ok であることを確かめる。
func HealthCheck(name string, client *http.Client, url string) Check {
	return Check{Name: name, Run: func(ctx context.Context) error {
		res, body, err := fetch(ctx, client, url, "")
		if err != nil {
			return shortErr(err)
		}
		if res.StatusCode != http.StatusOK {
			return fmt.Errorf("HTTP %d", res.StatusCode)
		}
		var h healthResponse
		if err := json.Unmarshal([]byte(body), &h); err != nil {
			return fmt.Errorf("JSON として読めない")
		}
		if h.Status != "ok" {
			return fmt.Errorf("status=%q", h.Status)
		}
		for page, st := range h.RuntimePages {
			// 起動直後は pending。ok と pending 以外（error: …）を異常とする
			if st != "ok" && st != "pending" {
				return fmt.Errorf("実行時ページ %s: %s", page, truncate(st, 120))
			}
		}
		return nil
	}}
}

// TLSCheck は HTTPS の証明書の残り日数が minDays 以上であることを確かめる。
func TLSCheck(name string, client *http.Client, url string, minDays int, now func() time.Time) Check {
	return Check{Name: name, Run: func(ctx context.Context) error {
		req, err := http.NewRequestWithContext(ctx, http.MethodHead, url, nil)
		if err != nil {
			return shortErr(err)
		}
		req.Header.Set("User-Agent", "mai-watchdog/1")
		res, err := client.Do(req)
		if err != nil {
			return shortErr(err)
		}
		res.Body.Close()
		if res.TLS == nil || len(res.TLS.PeerCertificates) == 0 {
			return fmt.Errorf("TLS の証明書を取得できない")
		}
		left := res.TLS.PeerCertificates[0].NotAfter.Sub(now())
		days := int(left.Hours() / 24)
		if days < minDays {
			return fmt.Errorf("証明書の残りが %d 日（%s まで）", days, res.TLS.PeerCertificates[0].NotAfter.Format("2006-01-02"))
		}
		return nil
	}}
}

// ReachCheck は監視側（Pi）自身がインターネットに出られるかの確認用。失敗したら通知を止める（監視側の不調で誤報しない）。
func ReachCheck(client *http.Client, url string) func(ctx context.Context) error {
	return func(ctx context.Context) error {
		res, _, err := fetch(ctx, client, url, "")
		if err != nil {
			return shortErr(err)
		}
		if res.StatusCode >= 500 {
			return fmt.Errorf("HTTP %d", res.StatusCode)
		}
		return nil
	}
}

func newClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout: timeout,
		Transport: &http.Transport{
			TLSClientConfig:   &tls.Config{MinVersion: tls.VersionTLS12},
			DisableKeepAlives: true, // 毎回つなぎ直して「今つながるか」を見る
		},
		// リダイレクトはたどらない（/ が 301 になっていたら異常として気づけるように）
		CheckRedirect: func(req *http.Request, via []*http.Request) error { return http.ErrUseLastResponse },
	}
}

func shortErr(err error) error {
	// http.Client.Do は URL を含む *url.Error でラップするため、Webhook や
	// 設定値の URL が Discord 通知・ログへ露出しないよう内側のエラーだけを使う。
	for err != nil {
		var urlErr *url.Error
		if !errors.As(err, &urlErr) || urlErr.Err == nil {
			break
		}
		err = urlErr.Err
	}
	if err == nil {
		return fmt.Errorf("不明なネットワークエラー")
	}
	return fmt.Errorf("%s", truncate(err.Error(), 160))
}

func truncate(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n]) + "…"
}
