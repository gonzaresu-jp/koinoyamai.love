package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// DiscordNotifier は Discord の webhook に送る。URL は秘密値なので、ログやエラーに含めない。
type DiscordNotifier struct {
	WebhookURL string
	Client     *http.Client
	Host       string // 監視元の名前（通知のフッター）
}

type discordEmbed struct {
	Title       string `json:"title"`
	Description string `json:"description"`
	Color       int    `json:"color"`
	Footer      struct {
		Text string `json:"text"`
	} `json:"footer"`
}

type discordPayload struct {
	Username string         `json:"username"`
	Embeds   []discordEmbed `json:"embeds"`
}

func (d *DiscordNotifier) Notify(ctx context.Context, title, body string, ok bool) error {
	color := 0xE53935 // 異常: 赤
	if ok {
		color = 0x43A047 // 復旧: 緑
	}
	e := discordEmbed{Title: truncate(title, 200), Description: truncate(body, 3500), Color: color}
	e.Footer.Text = "外部監視（" + d.Host + "）"
	b, err := json.Marshal(discordPayload{Username: "mai-watchdog", Embeds: []discordEmbed{e}})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, d.WebhookURL, bytes.NewReader(b))
	if err != nil {
		return fmt.Errorf("webhook のリクエストを作れない")
	}
	req.Header.Set("Content-Type", "application/json")
	for attempt := 0; attempt < 3; attempt++ {
		res, err := d.Client.Do(req)
		if err != nil {
			// net/http のエラーには URL が含まれるので、そのまま返さない
			return fmt.Errorf("webhook に送れない（ネットワーク）")
		}
		io.Copy(io.Discard, io.LimitReader(res.Body, 1<<16))
		res.Body.Close()
		if res.StatusCode/100 == 2 {
			return nil
		}
		if res.StatusCode != http.StatusTooManyRequests || attempt == 2 {
			return fmt.Errorf("webhook が HTTP %d を返した", res.StatusCode)
		}

		wait := retryAfter(res.Header.Get("Retry-After"))
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return fmt.Errorf("webhook の再試行前にキャンセルされた")
		case <-timer.C:
		}
		// NewRequestWithContext は body を消費するため、各試行で作り直す。
		req, err = http.NewRequestWithContext(ctx, http.MethodPost, d.WebhookURL, bytes.NewReader(b))
		if err != nil {
			return fmt.Errorf("webhook のリクエストを作れない")
		}
		req.Header.Set("Content-Type", "application/json")
	}
	return fmt.Errorf("webhook の送信に失敗した")
}

func retryAfter(value string) time.Duration {
	seconds, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
	if err != nil || seconds < 0 {
		seconds = 1
	}
	if seconds > 30 {
		seconds = 30
	}
	return time.Duration(seconds * float64(time.Second))
}

// LogNotifier は送らずにログへ出すだけ（webhook 未設定時・-once の試運転用）。
type LogNotifier struct{ Logf func(string, ...any) }

func (l LogNotifier) Notify(_ context.Context, title, body string, ok bool) error {
	l.Logf("[通知（送信なし）] %s / %s", title, body)
	return nil
}
