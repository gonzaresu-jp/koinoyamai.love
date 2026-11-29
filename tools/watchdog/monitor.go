package main

import (
	"context"
	"fmt"
	"log"
	"strings"
	"time"
)

// Notifier は通知の送り先（本番は Discord webhook、テストは記録するだけ）。
type Notifier interface {
	Notify(ctx context.Context, title, body string, ok bool) error
}

// checkState は監視項目ごとの状態。
type checkState struct {
	fails    int       // 連続失敗回数
	alerted  bool      // 異常を通知済みか（復旧時に 1 回だけ「復旧」を送る）
	since    time.Time // 異常が始まった時刻
	lastErr  string
}

// Monitor は監視項目を順に実行し、連続失敗が閾値に達したら 1 回だけ通知、復旧したら 1 回だけ通知する。
type Monitor struct {
	Checks    []Check
	Reach     func(ctx context.Context) error // 監視側のネット接続確認（nil なら確認しない）
	Notifier  Notifier
	Threshold int
	Timeout   time.Duration
	Now       func() time.Time
	Logf      func(format string, args ...any)

	state         map[string]*checkState
	reachFails    int
}

func (m *Monitor) init() {
	if m.state == nil {
		m.state = map[string]*checkState{}
	}
	if m.Now == nil {
		m.Now = time.Now
	}
	if m.Logf == nil {
		m.Logf = log.Printf
	}
	if m.Threshold < 1 {
		m.Threshold = 3
	}
	if m.Timeout <= 0 {
		m.Timeout = 15 * time.Second
	}
}

// Tick は 1 回分の監視を行う。
func (m *Monitor) Tick(ctx context.Context) {
	m.init()

	// 監視側（Pi）がインターネットに出られないときは、全項目が失敗して誤報になるので判定を保留する
	if m.Reach != nil {
		rctx, cancel := context.WithTimeout(ctx, m.Timeout)
		err := m.Reach(rctx)
		cancel()
		if err != nil {
			m.reachFails++
			m.Logf("監視側のネット接続を確認できないため今回の判定を保留: %v", err)
			return
		}
		m.reachFails = 0
	}

	for _, c := range m.Checks {
		st := m.state[c.Name]
		if st == nil {
			st = &checkState{}
			m.state[c.Name] = st
		}
		cctx, cancel := context.WithTimeout(ctx, m.Timeout)
		err := c.Run(cctx)
		cancel()

		if err == nil {
			if st.alerted {
				dur := m.Now().Sub(st.since).Round(time.Second)
				m.send(ctx, fmt.Sprintf("復旧: %s", c.Name), fmt.Sprintf("正常に戻りました（異常の継続: 約 %s）", dur), true)
			}
			*st = checkState{}
			continue
		}

		if st.fails == 0 {
			st.since = m.Now()
		}
		st.fails++
		st.lastErr = err.Error()
		m.Logf("%s: 失敗 %d 回目: %v", c.Name, st.fails, err)
		if st.fails >= m.Threshold && !st.alerted {
			st.alerted = true
			m.send(ctx, fmt.Sprintf("異常: %s", c.Name),
				fmt.Sprintf("%d 回連続で失敗しました。\n最後のエラー: %s\n開始: %s", st.fails, st.lastErr, st.since.Format("2006-01-02 15:04:05 MST")), false)
		}
	}
}

func (m *Monitor) send(ctx context.Context, title, body string, ok bool) {
	if m.Notifier == nil {
		return
	}
	nctx, cancel := context.WithTimeout(ctx, m.Timeout)
	defer cancel()
	if err := m.Notifier.Notify(nctx, title, body, ok); err != nil {
		// 通知の送信に失敗してもプログラムは止めない（次の状態変化で再び送る）
		m.Logf("通知の送信に失敗: %s", strings.ReplaceAll(err.Error(), "\n", " "))
	}
}

// Run は interval ごとに Tick を繰り返す（ctx が終わるまで）。
func (m *Monitor) Run(ctx context.Context, interval time.Duration) {
	m.Tick(ctx)
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			m.Tick(ctx)
		}
	}
}
