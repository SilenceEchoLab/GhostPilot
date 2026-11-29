package guard

import (
	"path/filepath"
	"testing"
	"time"

	"github.com/workbuddy/wb-bridge/internal/protocol"
)

func TestRiskCircuitBreakerLifecycle(t *testing.T) {
	now := time.Date(2026, 11, 29, 12, 0, 0, 0, time.UTC)
	g := New(Config{
		Now: func() time.Time { return now },
	})

	tabID := 7
	if err := g.CheckCircuit("https://www.zhipin.com/web/geek/job", tabID); err != nil {
		t.Fatalf("expected closed circuit initially, got %v", err)
	}

	g.TripCircuit("https://www.zhipin.com/web/user/safe/verify-slider", &tabID, "zhipin_verify_slider")

	if err := g.CheckCircuit("https://www.zhipin.com/web/geek/job", 99); err == nil || err.Code != protocol.ErrRiskCircuitOpen {
		t.Fatalf("expected ERR_RISK_CIRCUIT_OPEN on same host, got %v", err)
	}
	if err := g.CheckCircuit("https://other.example.com", tabID); err == nil || err.Code != protocol.ErrRiskCircuitOpen {
		t.Fatalf("expected ERR_RISK_CIRCUIT_OPEN on tripped tab, got %v", err)
	}
	if err := g.CheckCircuit("https://other.example.com", 99); err != nil {
		t.Fatalf("unrelated host/tab should stay closed, got %v", err)
	}

	status := g.Status()
	if len(status.OpenCircuits) != 1 || status.OpenCircuits[0].Reason != "zhipin_verify_slider" {
		t.Fatalf("unexpected status: %+v", status)
	}

	g.ResetCircuit("https://www.zhipin.com/", tabID)
	if err := g.CheckCircuit("https://www.zhipin.com/web/geek/job", tabID); err != nil {
		t.Fatalf("expected closed circuit after reset, got %v", err)
	}
}

func TestObserveNetworkEntriesTripsOnConsecutive429(t *testing.T) {
	g := New(Config{HTTP4xxThreshold: 3})

	trip := g.ObserveNetworkEntries(1, []protocol.NetworkEntry{
		{RequestID: "1", URL: "https://api.meituan.com/a", Status: 429},
		{RequestID: "2", URL: "https://api.meituan.com/b", Status: 429},
	})
	if trip != nil {
		t.Fatalf("should not trip after 2x 429, got %+v", trip)
	}

	// A 200 resets the streak.
	g.ObserveNetworkEntries(1, []protocol.NetworkEntry{
		{RequestID: "3", URL: "https://api.meituan.com/c", Status: 200},
	})

	trip = g.ObserveNetworkEntries(1, []protocol.NetworkEntry{
		{RequestID: "4", URL: "https://api.meituan.com/d", Status: 403},
		{RequestID: "5", URL: "https://api.meituan.com/e", Status: 429},
		{RequestID: "6", URL: "https://api.meituan.com/f", Status: 429},
	})
	if trip == nil || trip.Host != "api.meituan.com" {
		t.Fatalf("expected trip after 3 consecutive 403/429, got %+v", trip)
	}
	if err := g.CheckCircuit("https://api.meituan.com/x", 1); err == nil || err.Code != protocol.ErrRiskCircuitOpen {
		t.Fatalf("expected ERR_RISK_CIRCUIT_OPEN, got %v", err)
	}
}

func TestUploadPathGuardAllowlistAndSensitiveBlock(t *testing.T) {
	allowedDir := t.TempDir()
	otherDir := t.TempDir()

	g := New(Config{
		UploadAllowDirs: []string{allowedDir},
	})

	okFile := filepath.Join(allowedDir, "resume.pdf")
	if err := g.ValidateUploadPaths([]string{okFile}); err != nil {
		t.Fatalf("expected allowed file to pass, got %v", err)
	}

	deniedFile := filepath.Join(otherDir, "secret.txt")
	if err := g.ValidateUploadPaths([]string{deniedFile}); err == nil || err.Code != protocol.ErrUploadPathDenied {
		t.Fatalf("expected ERR_UPLOAD_PATH_DENIED for outside dir, got %v", err)
	}

	traversal := filepath.Join(allowedDir, "..", "escape.txt")
	if err := g.ValidateUploadPaths([]string{traversal}); err == nil || err.Code != protocol.ErrUploadPathDenied {
		t.Fatalf("expected ERR_UPLOAD_PATH_DENIED for traversal, got %v", err)
	}

	// Even without allowlist, sensitive credential dirs must be blocked.
	gDefault := New(Config{})
	if err := gDefault.ValidateUploadPaths([]string{"/home/user/.ssh/id_rsa"}); err == nil || err.Code != protocol.ErrUploadPathDenied {
		t.Fatalf("expected sensitive .ssh/id_rsa blocked, got %v", err)
	}
}

func TestBudgetGuardSlidingWindow(t *testing.T) {
	cur := time.Date(2026, 11, 29, 12, 0, 0, 0, time.UTC)
	g := New(Config{
		MaxActionsPerMinute: 3,
		Now:                 func() time.Time { return cur },
	})

	if err := g.CheckAndConsumeBudget("https://example.com/a", 2); err != nil {
		t.Fatalf("cost 2 should pass: %v", err)
	}
	if err := g.CheckAndConsumeBudget("https://example.com/b", 1); err != nil {
		t.Fatalf("cost 1 (total 3) should pass: %v", err)
	}
	if err := g.CheckAndConsumeBudget("https://example.com/c", 1); err == nil || err.Code != protocol.ErrBudgetExceeded {
		t.Fatalf("expected ERR_BUDGET_EXCEEDED on 4th action, got %v", err)
	}

	// Advance > 60s: window expires.
	cur = cur.Add(61 * time.Second)
	if err := g.CheckAndConsumeBudget("https://example.com/d", 1); err != nil {
		t.Fatalf("expected budget replenished after 61s, got %v", err)
	}
}

func TestHighRiskGuardPaymentDomain(t *testing.T) {
	g := New(Config{
		PaymentDomains: DefaultPaymentDomains,
		BlockHighRisk:  true,
	})

	if err := g.CheckHighRiskInteract("https://cashier.alipay.com/pay", false); err == nil || err.Code != protocol.ErrHITLRejected {
		t.Fatalf("expected ERR_HITL_REJECTED on alipay subdomain, got %v", err)
	}
	if err := g.CheckHighRiskInteract("https://cashier.alipay.com/pay", true); err != nil {
		t.Fatalf("confirmHighRisk=true should allow, got %v", err)
	}
	if err := g.CheckHighRiskInteract("https://example.com", false); err != nil {
		t.Fatalf("normal domain should pass, got %v", err)
	}
}
