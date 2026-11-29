package policy

import (
	"context"
	"math/rand"
	"testing"
	"time"
)

func TestRouterResolveMode(t *testing.T) {
	r := New(Config{})

	cases := []struct {
		name      string
		requested string
		url       string
		want      string
	}{
		{"zhipin root auto", ModeAuto, "https://www.zhipin.com/web/geek/job", ModeStealth},
		{"zhipin bare auto", "", "https://zhipin.com/", ModeStealth},
		{"meituan subdomain", ModeAuto, "https://bj.meituan.com/meishi/", ModeStealth},
		{"xiaohongshu", ModeAuto, "https://www.xiaohongshu.com/explore", ModeStealth},
		{"taobao", ModeAuto, "https://s.taobao.com/search?q=go", ModeStealth},
		{"douyin", ModeAuto, "https://www.douyin.com/", ModeStealth},
		{"regular domain auto", ModeAuto, "https://example.com/page", ModeTurbo},
		{"localhost auto", "", "http://127.0.0.1:8080/test", ModeTurbo},
		{"lookalike suffix not matched", ModeAuto, "https://notzhipin.com/", ModeTurbo},
		{"explicit turbo overrides high risk", ModeTurbo, "https://www.zhipin.com/", ModeTurbo},
		{"explicit stealth overrides regular", ModeStealth, "https://example.com/", ModeStealth},
		{"case insensitive override", "STEALTH", "https://example.com/", ModeStealth},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := r.ResolveMode(tc.requested, tc.url)
			if got != tc.want {
				t.Fatalf("ResolveMode(%q, %q) = %q, want %q", tc.requested, tc.url, got, tc.want)
			}
		})
	}
}

func TestRouterDynamicDomains(t *testing.T) {
	r := New(Config{
		HighRiskDomains: []string{"*.zhipin.com", "https://www.meituan.com/path"},
		ExtraDomains:    []string{"jd.com"},
	})

	if !r.IsHighRisk("https://www.zhipin.com") {
		t.Fatal("expected zhipin.com to be high-risk")
	}
	if !r.IsHighRisk("https://www.meituan.com") {
		t.Fatal("expected www.meituan.com to be high-risk")
	}
	if !r.IsHighRisk("https://item.jd.com/123.html") {
		t.Fatal("expected jd.com to be high-risk")
	}

	r.AddDomain("pinduoduo.com")
	if !r.IsHighRisk("https://mobile.pinduoduo.com") {
		t.Fatal("expected pinduoduo.com to be high-risk after AddDomain")
	}

	r.RemoveDomain("jd.com")
	if r.IsHighRisk("https://item.jd.com/123.html") {
		t.Fatal("expected jd.com to be removed after RemoveDomain")
	}
}

func TestRouterThrottle(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	var slept []time.Duration

	r := New(Config{
		MinDelay: 200 * time.Millisecond,
		MaxDelay: 500 * time.Millisecond,
		Rand:     rand.New(rand.NewSource(42)),
		Now:      func() time.Time { return now },
		Sleep: func(ctx context.Context, d time.Duration) error {
			slept = append(slept, d)
			now = now.Add(d)
			return nil
		},
	})

	ctx := context.Background()

	// Regular domain: never throttled.
	if err := r.Throttle(ctx, "https://example.com"); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if err := r.Throttle(ctx, "https://example.com"); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(slept) != 0 {
		t.Fatalf("expected 0 sleeps for regular domain, got %d", len(slept))
	}

	// First action on high-risk domain: no wait.
	if err := r.Throttle(ctx, "https://www.zhipin.com/a"); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(slept) != 0 {
		t.Fatalf("expected 0 sleeps on first high-risk action, got %d", len(slept))
	}

	// Immediate second action on same host: waits in [200ms, 500ms].
	if err := r.Throttle(ctx, "https://www.zhipin.com/b"); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(slept) != 1 {
		t.Fatalf("expected 1 sleep on consecutive high-risk action, got %d", len(slept))
	}
	if slept[0] < 200*time.Millisecond || slept[0] > 500*time.Millisecond {
		t.Fatalf("sleep duration %v out of [200ms, 500ms]", slept[0])
	}

	// After >500ms elapsed naturally: no wait needed.
	now = now.Add(600 * time.Millisecond)
	if err := r.Throttle(ctx, "https://www.zhipin.com/c"); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(slept) != 1 {
		t.Fatalf("expected no additional sleep after 600ms elapsed, got %d", len(slept))
	}
}

func TestRouterThrottleContextCancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	r := New(Config{
		MinDelay: 500 * time.Millisecond,
		MaxDelay: 500 * time.Millisecond,
	})
	_ = r.Throttle(context.Background(), "https://www.zhipin.com/1")
	if err := r.Throttle(ctx, "https://www.zhipin.com/2"); err == nil {
		t.Fatal("expected context canceled error")
	}
}
