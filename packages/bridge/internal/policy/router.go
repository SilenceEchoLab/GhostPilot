// Package policy implements the Phase 2 Domain Policy Router and per-domain
// behavior throttler. High-risk domains automatically route to "stealth" mode
// (zero CDP, OS-level input), while regular domains route to "turbo" (CDP) mode.
package policy

import (
	"context"
	"math/rand"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Execution modes supported by the Domain Policy Router.
const (
	ModeAuto    = "auto"
	ModeTurbo   = "turbo"
	ModeStealth = "stealth"
)

// Environment variable overrides for runtime configuration.
const (
	EnvStealthDomains    = "WB_STEALTH_DOMAINS"
	EnvStealthMinDelayMs = "WB_STEALTH_MIN_DELAY_MS"
	EnvStealthMaxDelayMs = "WB_STEALTH_MAX_DELAY_MS"
)

// Default pacing bounds for consecutive actions on high-risk domains.
const (
	DefaultMinDelay = 350 * time.Millisecond
	DefaultMaxDelay = 1100 * time.Millisecond
)

// DefaultHighRiskDomains lists domains with strict anti-bot / CDP detection
// that automatically route to stealth mode when mode is "auto" or omitted.
var DefaultHighRiskDomains = []string{
	"zhipin.com",
	"meituan.com",
	"xiaohongshu.com",
	"taobao.com",
	"douyin.com",
}

// Config configures a Router and its behavior throttler.
type Config struct {
	// HighRiskDomains overrides DefaultHighRiskDomains when non-nil.
	HighRiskDomains []string
	// ExtraDomains are appended to the active high-risk domain list.
	ExtraDomains []string
	// MinDelay and MaxDelay control random human-like pacing between
	// consecutive actions on the same high-risk domain. Set both to 0 to disable.
	MinDelay time.Duration
	MaxDelay time.Duration
	// DisableThrottle turns off pacing even when delays are configured.
	DisableThrottle bool
	// Now and Sleep allow deterministic testing. Nil uses time.Now / timer.
	Now   func() time.Time
	Sleep func(ctx context.Context, d time.Duration) error
	// Rand allows deterministic jitter in tests.
	Rand *rand.Rand
}

// Router resolves execution modes by URL and throttles actions on high-risk domains.
type Router struct {
	mu              sync.RWMutex
	domains         map[string]struct{}
	minDelay        time.Duration
	maxDelay        time.Duration
	disableThrottle bool

	throttleMu sync.Mutex
	lastAction map[string]time.Time
	now        func() time.Time
	sleep      func(ctx context.Context, d time.Duration) error
	rng        *rand.Rand
}

// Default creates a Router initialized with DefaultHighRiskDomains and any
// optional environment variable overrides (WB_STEALTH_DOMAINS, WB_STEALTH_MIN_DELAY_MS,
// WB_STEALTH_MAX_DELAY_MS).
func Default() *Router {
	cfg := Config{
		MinDelay: DefaultMinDelay,
		MaxDelay: DefaultMaxDelay,
	}
	if extra := strings.TrimSpace(os.Getenv(EnvStealthDomains)); extra != "" {
		for _, part := range strings.Split(extra, ",") {
			if d := normalizeDomain(part); d != "" {
				cfg.ExtraDomains = append(cfg.ExtraDomains, d)
			}
		}
	}
	if v := strings.TrimSpace(os.Getenv(EnvStealthMinDelayMs)); v != "" {
		if ms, err := strconv.Atoi(v); err == nil && ms >= 0 {
			cfg.MinDelay = time.Duration(ms) * time.Millisecond
		}
	}
	if v := strings.TrimSpace(os.Getenv(EnvStealthMaxDelayMs)); v != "" {
		if ms, err := strconv.Atoi(v); err == nil && ms >= 0 {
			cfg.MaxDelay = time.Duration(ms) * time.Millisecond
		}
	}
	return New(cfg)
}

// New creates a Router with the given Config.
func New(cfg Config) *Router {
	base := cfg.HighRiskDomains
	if base == nil {
		base = DefaultHighRiskDomains
	}

	domains := make(map[string]struct{}, len(base)+len(cfg.ExtraDomains))
	for _, d := range base {
		if nd := normalizeDomain(d); nd != "" {
			domains[nd] = struct{}{}
		}
	}
	for _, d := range cfg.ExtraDomains {
		if nd := normalizeDomain(d); nd != "" {
			domains[nd] = struct{}{}
		}
	}

	minD := cfg.MinDelay
	maxD := cfg.MaxDelay
	if minD < 0 {
		minD = 0
	}
	if maxD < minD {
		maxD = minD
	}

	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	sleepFn := cfg.Sleep
	if sleepFn == nil {
		sleepFn = contextSleep
	}
	rng := cfg.Rand
	if rng == nil {
		rng = rand.New(rand.NewSource(time.Now().UnixNano()))
	}

	return &Router{
		domains:         domains,
		minDelay:        minD,
		maxDelay:        maxD,
		disableThrottle: cfg.DisableThrottle,
		lastAction:      make(map[string]time.Time),
		now:             nowFn,
		sleep:           sleepFn,
		rng:             rng,
	}
}

// IsHighRisk reports whether rawURL belongs to a configured high-risk domain
// (exact match or subdomain match).
func (r *Router) IsHighRisk(rawURL string) bool {
	host := extractHost(rawURL)
	if host == "" {
		return false
	}

	r.mu.RLock()
	defer r.mu.RUnlock()

	if _, ok := r.domains[host]; ok {
		return true
	}
	for d := range r.domains {
		if strings.HasSuffix(host, "."+d) {
			return true
		}
	}
	return false
}

// ResolveMode returns the effective execution mode ("turbo" or "stealth").
// Explicit "turbo" or "stealth" requests are always honored; "auto" or empty
// routes high-risk domains to "stealth" and all other domains to "turbo".
func (r *Router) ResolveMode(requestedMode, rawURL string) string {
	switch strings.ToLower(strings.TrimSpace(requestedMode)) {
	case ModeTurbo:
		return ModeTurbo
	case ModeStealth:
		return ModeStealth
	default:
		if r.IsHighRisk(rawURL) {
			return ModeStealth
		}
		return ModeTurbo
	}
}

// AddDomain adds a domain to the high-risk set at runtime.
func (r *Router) AddDomain(domain string) {
	nd := normalizeDomain(domain)
	if nd == "" {
		return
	}
	r.mu.Lock()
	r.domains[nd] = struct{}{}
	r.mu.Unlock()
}

// RemoveDomain removes a domain from the high-risk set at runtime.
func (r *Router) RemoveDomain(domain string) {
	nd := normalizeDomain(domain)
	if nd == "" {
		return
	}
	r.mu.Lock()
	delete(r.domains, nd)
	r.mu.Unlock()
}

// Domains returns a sorted snapshot of the configured high-risk domains.
func (r *Router) Domains() []string {
	r.mu.RLock()
	out := make([]string, 0, len(r.domains))
	for d := range r.domains {
		out = append(out, d)
	}
	r.mu.RUnlock()
	sort.Strings(out)
	return out
}

// Throttle enforces human-like pacing between consecutive actions on the same
// high-risk host. For non-high-risk URLs (or when throttling is disabled), it
// returns immediately with nil error.
func (r *Router) Throttle(ctx context.Context, rawURL string) error {
	if !r.IsHighRisk(rawURL) {
		return nil
	}

	r.mu.RLock()
	disabled := r.disableThrottle || r.maxDelay <= 0
	minD := r.minDelay
	maxD := r.maxDelay
	r.mu.RUnlock()
	if disabled {
		return nil
	}

	host := extractHost(rawURL)
	if host == "" {
		return nil
	}

	r.throttleMu.Lock()
	defer r.throttleMu.Unlock()

	now := r.now()
	if last, ok := r.lastAction[host]; ok {
		target := minD
		if maxD > minD {
			target += time.Duration(r.rng.Int63n(int64(maxD - minD + 1)))
		}
		elapsed := now.Sub(last)
		if wait := target - elapsed; wait > 0 {
			if err := r.sleep(ctx, wait); err != nil {
				return err
			}
			now = r.now()
		}
	}
	r.lastAction[host] = now
	return nil
}

func normalizeDomain(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	if s == "" {
		return ""
	}
	if strings.Contains(s, "://") {
		if u, err := url.Parse(s); err == nil && u.Hostname() != "" {
			s = strings.ToLower(u.Hostname())
		}
	}
	s = strings.TrimPrefix(s, "*.")
	s = strings.TrimPrefix(s, ".")
	s = strings.TrimSuffix(s, ".")
	if idx := strings.IndexByte(s, '/'); idx >= 0 {
		s = s[:idx]
	}
	if idx := strings.IndexByte(s, ':'); idx >= 0 {
		s = s[:idx]
	}
	return s
}

func extractHost(rawURL string) string {
	s := strings.TrimSpace(rawURL)
	if s == "" {
		return ""
	}
	if !strings.Contains(s, "://") {
		// Support bare hostnames like "www.zhipin.com/web/geek/job"
		s = "https://" + s
	}
	u, err := url.Parse(s)
	if err != nil {
		return ""
	}
	return strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
}

func contextSleep(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return nil
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}
