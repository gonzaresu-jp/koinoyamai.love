package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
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
	res, err := d.Client.Do(req)
	if err != nil {
		// net/http のエラーには URL が含まれるので、そのまま返さない
		return fmt.Errorf("webhook に送れない（ネットワーク）")
	}
	defer res.Body.Close()
	io.Copy(io.Discard, io.LimitReader(res.Body, 1<<16))
	if res.StatusCode/100 != 2 {
		return fmt.Errorf("webhook が HTTP %d を返した", res.StatusCode)
	}
	return nil
}

// LogNotifier は送らずにログへ出すだけ（webhook 未設定時・-once の試運転用）。
type LogNotifier struct{ Logf func(string, ...any) }

func (l LogNotifier) Notify(_ context.Context, title, body string, ok bool) error {
	l.Logf("[通知（送信なし）] %s / %s", title, body)
	return nil
}
