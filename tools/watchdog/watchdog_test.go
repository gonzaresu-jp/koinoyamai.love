package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

type recNotifier struct {
	mu   sync.Mutex
	msgs []string
}

type failThenRecordNotifier struct {
	mu       sync.Mutex
	failures int
	msgs     []string
}

func (r *failThenRecordNotifier) Notify(_ context.Context, title, body string, ok bool) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.failures > 0 {
		r.failures--
		return errors.New("temporary notify failure")
	}
	r.msgs = append(r.msgs, title)
	return nil
}

func (r *failThenRecordNotifier) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.msgs)
}

func (r *recNotifier) Notify(_ context.Context, title, body string, ok bool) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.msgs = append(r.msgs, title)
	return nil
}

func (r *recNotifier) list() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.msgs...)
}

func quiet(string, ...any) {}

// しきい値に達したら 1 回だけ異常を通知し、復旧したら 1 回だけ復旧を通知する
func TestMonitorAlertsOnceAndRecovers(t *testing.T) {
	fail := true
	rec := &recNotifier{}
	m := &Monitor{
		Checks:    []Check{{Name: "x", Run: func(context.Context) error { if fail { return errors.New("down") }; return nil }}},
		Notifier:  rec,
		Threshold: 3,
		Logf:      quiet,
	}
	ctx := context.Background()
	for i := 0; i < 2; i++ {
		m.Tick(ctx)
	}
	if got := rec.list(); len(got) != 0 {
		t.Fatalf("しきい値前に通知した: %v", got)
	}
	for i := 0; i < 5; i++ {
		m.Tick(ctx)
	}
	if got := rec.list(); len(got) != 1 || !strings.HasPrefix(got[0], "異常: x") {
		t.Fatalf("異常の通知は 1 回だけのはず: %v", got)
	}
	fail = false
	m.Tick(ctx)
	m.Tick(ctx)
	got := rec.list()
	if len(got) != 2 || !strings.HasPrefix(got[1], "復旧: x") {
		t.Fatalf("復旧の通知は 1 回だけのはず: %v", got)
	}
}

// 一瞬の失敗（しきい値未満）では通知しない・復旧も送らない
func TestMonitorIgnoresBlips(t *testing.T) {
	n := 0
	rec := &recNotifier{}
	m := &Monitor{
		Checks:    []Check{{Name: "x", Run: func(context.Context) error { n++; if n%2 == 0 { return errors.New("blip") }; return nil }}},
		Notifier:  rec,
		Threshold: 3,
		Logf:      quiet,
	}
	for i := 0; i < 10; i++ {
		m.Tick(context.Background())
	}
	if got := rec.list(); len(got) != 0 {
		t.Fatalf("一瞬の失敗で通知した: %v", got)
	}
}

// 監視側（Pi）がネットに出られないときは判定を保留し、誤報しない
func TestMonitorSuppressesWhenReachFails(t *testing.T) {
	rec := &recNotifier{}
	m := &Monitor{
		Checks:    []Check{{Name: "x", Run: func(context.Context) error { return errors.New("down") }}},
		Reach:     func(context.Context) error { return errors.New("no network") },
		Notifier:  rec,
		Threshold: 1,
		Logf:      quiet,
	}
	for i := 0; i < 5; i++ {
		m.Tick(context.Background())
	}
	if got := rec.list(); len(got) != 0 {
		t.Fatalf("監視側の不調で通知した: %v", got)
	}
}

// 通知失敗時は状態を確定せず、次の Tick で同じ異常を再送する。
func TestMonitorRetriesWhenNotificationFails(t *testing.T) {
	n := &failThenRecordNotifier{failures: 1}
	m := &Monitor{
		Checks:    []Check{{Name: "x", Run: func(context.Context) error { return errors.New("down") }}},
		Notifier:  n,
		Threshold: 1,
		Logf:      quiet,
	}
	m.Tick(context.Background())
	m.Tick(context.Background())
	if got := n.count(); got != 1 {
		t.Fatalf("通知成功後の記録が 1 件ではない: %d", got)
	}
	m.Tick(context.Background())
	if got := n.count(); got != 1 {
		t.Fatalf("通知成功後も異常を再送した: %d", got)
	}
}

func TestPageCheck(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ok":
			fmt.Fprint(w, `<!-- render-pages.mjs --><div id="logs"></div>`)
		case "/nomarker":
			fmt.Fprint(w, `<html>maintenance</html>`)
		case "/host":
			if r.Host != "koinoyamai.love" {
				http.Error(w, "wrong host", http.StatusMisdirectedRequest)
				return
			}
			fmt.Fprint(w, `<div id="logs"></div>`)
		case "/redirect":
			http.Redirect(w, r, "/ok", http.StatusMovedPermanently)
		default:
			http.Error(w, "x", http.StatusBadGateway)
		}
	}))
	defer srv.Close()
	c := newClient(5 * time.Second)
	ctx := context.Background()
	if err := PageCheck("t", c, srv.URL+"/ok", "", "render-pages.mjs", `id="logs"`).Run(ctx); err != nil {
		t.Fatalf("正常なページを異常と判定: %v", err)
	}
	if err := PageCheck("t", c, srv.URL+"/nomarker", "", `id="logs"`).Run(ctx); err == nil {
		t.Fatal("目印の無いページを正常と判定")
	}
	if err := PageCheck("t", c, srv.URL+"/bad", "").Run(ctx); err == nil || !strings.Contains(err.Error(), "502") {
		t.Fatalf("502 を正常と判定: %v", err)
	}
	if err := PageCheck("t", c, srv.URL+"/host", "koinoyamai.love", `id="logs"`).Run(ctx); err != nil {
		t.Fatalf("Host ヘッダの上書きが効いていない: %v", err)
	}
	if err := PageCheck("t", c, srv.URL+"/redirect", "").Run(ctx); err == nil {
		t.Fatal("リダイレクトを正常と判定（たどらずに異常とするはず）")
	}
}

func TestHealthCheck(t *testing.T) {
	body := `{"status":"ok","runtimePages":{"index":"ok","archive":"pending"}}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, body) }))
	defer srv.Close()
	c := newClient(5 * time.Second)
	if err := HealthCheck("h", c, srv.URL).Run(context.Background()); err != nil {
		t.Fatalf("ok / pending を異常と判定: %v", err)
	}
	body = `{"status":"ok","runtimePages":{"index":"error: boom (2026-11-29T00:00:00Z)","archive":"ok"}}`
	if err := HealthCheck("h", c, srv.URL).Run(context.Background()); err == nil || !strings.Contains(err.Error(), "index") {
		t.Fatalf("実行時ページの失敗を見逃した: %v", err)
	}
	body = `not json`
	if err := HealthCheck("h", c, srv.URL).Run(context.Background()); err == nil {
		t.Fatal("JSON でない応答を正常と判定")
	}
}

func TestTLSCheck(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	defer srv.Close()
	c := srv.Client() // テスト用の自己署名証明書を信頼するクライアント
	notAfter := srv.Certificate().NotAfter
	// 残り日数が十分
	if err := TLSCheck("tls", c, srv.URL, 14, func() time.Time { return notAfter.Add(-30 * 24 * time.Hour) }).Run(context.Background()); err != nil {
		t.Fatalf("残り 30 日を異常と判定: %v", err)
	}
	// 残りが少ない
	if err := TLSCheck("tls", c, srv.URL, 14, func() time.Time { return notAfter.Add(-3 * 24 * time.Hour) }).Run(context.Background()); err == nil {
		t.Fatal("残り 3 日を正常と判定")
	}
}

func TestDiscordNotifierDoesNotLeakURL(t *testing.T) {
	d := &DiscordNotifier{WebhookURL: "http://127.0.0.1:1/api/webhooks/123/SECRET-TOKEN", Client: newClient(time.Second), Host: "pi"}
	err := d.Notify(context.Background(), "t", "b", false)
	if err == nil {
		t.Fatal("届かない宛先で成功した")
	}
	if strings.Contains(err.Error(), "SECRET-TOKEN") || strings.Contains(err.Error(), "webhooks/123") {
		t.Fatalf("エラーに webhook の URL が含まれている: %v", err)
	}
}

func TestDiscordNotifierPayload(t *testing.T) {
	var got string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b := make([]byte, 4096)
		n, _ := r.Body.Read(b)
		got = string(b[:n])
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()
	d := &DiscordNotifier{WebhookURL: srv.URL, Client: newClient(time.Second), Host: "pi"}
	if err := d.Notify(context.Background(), "異常: x", "本文", false); err != nil {
		t.Fatalf("送信に失敗: %v", err)
	}
	if !strings.Contains(got, `"embeds"`) || !strings.Contains(got, "異常: x") || !strings.Contains(got, "外部監視（pi）") {
		t.Fatalf("送信内容が想定と違う: %s", got)
	}
}

func TestDiscordNotifierRetriesRateLimit(t *testing.T) {
	attempts := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempts++
		if attempts == 1 {
			w.Header().Set("Retry-After", "0")
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()
	d := &DiscordNotifier{WebhookURL: srv.URL, Client: newClient(time.Second), Host: "pi"}
	if err := d.Notify(context.Background(), "t", "b", false); err != nil {
		t.Fatalf("429 後の再試行に失敗: %v", err)
	}
	if attempts != 2 {
		t.Fatalf("429 後に 1 回だけ再試行するはず: %d", attempts)
	}
}

func TestBuildChecks(t *testing.T) {
	c := newClient(time.Second)
	if n := len(buildChecks("https://example.com", "", "", c, 14)); n != 4 {
		t.Fatalf("サーバー直結なしは 4 項目のはず: %d", n)
	}
	if n := len(buildChecks("https://example.com/", "http://100.64.0.1:1717", "koinoyamai.love", c, 14)); n != 5 {
		t.Fatalf("サーバー直結ありは 5 項目のはず: %d", n)
	}
}
