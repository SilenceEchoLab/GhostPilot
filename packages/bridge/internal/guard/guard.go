// Package guard implements P0 security & stability safeguards for wb-bridge:
//   - RiskCircuitBreaker: trips on risk_detected events or repeated 403/429 responses
//   - UploadPathGuard: local upload path whitelist & sensitive directory denylist
//   - BudgetGuard: per-domain 1-minute sliding window action budget
//   - HighRiskGuard: payment/banking domain & high-risk action protection
package guard

import (
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/workbuddy/wb-bridge/internal/protocol"
)

const (
	EnvUploadAllowDirs     = "WB_UPLOAD_ALLOW_DIRS"
	EnvMaxActionsPerMin    = "WB_MAX_ACTIONS_PER_MIN"
	EnvPaymentDomains      = "WB_PAYMENT_DOMAINS"
	EnvBlockHighRisk       = "WB_BLOCK_HIGH_RISK"
	DefaultHTTP4xxThreshold = 3
)

// DefaultPaymentDomains lists sensitive financial/payment domains protected by HighRiskGuard.
var DefaultPaymentDomains = []string{
	"alipay.com",
	"pay.weixin.qq.com",
	"paypal.com",
	"checkout.stripe.com",
	"pay.google.com",
}

// CircuitTrip records an active anti-bot circuit breaker trip.
type CircuitTrip struct {
	Key         string `json:"key"`
	Host        string `json:"host,omitempty"`
	TabID       *int   `json:"tabId,omitempty"`
	Reason      string `json:"reason"`
	URL         string `json:"url,omitempty"`
	TrippedAtMs int64  `json:"trippedAtMs"`
}

// RiskStatusSnapshot is exposed via browser://risk/status MCP resource.
type RiskStatusSnapshot struct {
	OpenCircuits        []CircuitTrip  `json:"openCircuits"`
	MaxActionsPerMinute int            `json:"maxActionsPerMinute"`
	DomainActionCounts  map[string]int `json:"domainActionCounts"`
	UploadAllowDirs     []string       `json:"uploadAllowDirs,omitempty"`
	HighRiskGuardActive bool           `json:"highRiskGuardActive"`
}

// Config configures a Guard instance.
type Config struct {
	UploadAllowDirs     []string
	MaxActionsPerMinute int
	HTTP4xxThreshold    int
	PaymentDomains      []string
	BlockHighRisk       bool
	Now                 func() time.Time
}

// Guard coordinates circuit breaking, upload validation, action budgeting, and high-risk checks.
type Guard struct {
	mu               sync.Mutex
	now              func() time.Time
	http4xxThreshold int

	// Circuit breaker state
	openByHost   map[string]*CircuitTrip
	openByTab    map[int]*CircuitTrip
	http4xxCount map[string]int

	// Upload path policy
	uploadAllowDirs []string

	// Per-domain 1-minute sliding window budget
	maxActionsPerMin int
	domainActions    map[string][]time.Time

	// High-risk domain guard
	paymentDomains map[string]struct{}
	blockHighRisk  bool
}

// Default builds a Guard initialized from environment variables with safe defaults.
func Default() *Guard {
	cfg := Config{
		HTTP4xxThreshold: DefaultHTTP4xxThreshold,
		PaymentDomains:   DefaultPaymentDomains,
	}

	if rawDirs := strings.TrimSpace(os.Getenv(EnvUploadAllowDirs)); rawDirs != "" {
		sep := string(os.PathListSeparator)
		// Also support comma separation when path list separator isn't present.
		parts := strings.Split(rawDirs, sep)
		if len(parts) == 1 && strings.Contains(rawDirs, ",") {
			parts = strings.Split(rawDirs, ",")
		}
		for _, p := range parts {
			if cleaned := strings.TrimSpace(p); cleaned != "" {
				cfg.UploadAllowDirs = append(cfg.UploadAllowDirs, cleaned)
			}
		}
	}

	if rawMax := strings.TrimSpace(os.Getenv(EnvMaxActionsPerMin)); rawMax != "" {
		if n, err := strconv.Atoi(rawMax); err == nil && n > 0 {
			cfg.MaxActionsPerMinute = n
		}
	}

	if rawPay := strings.TrimSpace(os.Getenv(EnvPaymentDomains)); rawPay != "" {
		for _, p := range strings.Split(rawPay, ",") {
			if h := normalizeHost(p); h != "" {
				cfg.PaymentDomains = append(cfg.PaymentDomains, h)
			}
		}
	}

	if rawBlock := strings.TrimSpace(strings.ToLower(os.Getenv(EnvBlockHighRisk))); rawBlock == "1" || rawBlock == "true" || rawBlock == "yes" {
		cfg.BlockHighRisk = true
	}

	return New(cfg)
}

// New constructs a Guard with the given configuration.
func New(cfg Config) *Guard {
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	threshold := cfg.HTTP4xxThreshold
	if threshold <= 0 {
		threshold = DefaultHTTP4xxThreshold
	}

	allowDirs := make([]string, 0, len(cfg.UploadAllowDirs))
	for _, d := range cfg.UploadAllowDirs {
		if abs, err := filepath.Abs(strings.TrimSpace(d)); err == nil {
			if resolved, rerr := filepath.EvalSymlinks(abs); rerr == nil {
				abs = resolved
			}
			allowDirs = append(allowDirs, filepath.Clean(abs))
		}
	}

	payDomains := make(map[string]struct{}, len(cfg.PaymentDomains))
	for _, d := range cfg.PaymentDomains {
		if h := normalizeHost(d); h != "" {
			payDomains[h] = struct{}{}
		}
	}

	return &Guard{
		now:              nowFn,
		http4xxThreshold: threshold,
		openByHost:       make(map[string]*CircuitTrip),
		openByTab:        make(map[int]*CircuitTrip),
		http4xxCount:     make(map[string]int),
		uploadAllowDirs:  allowDirs,
		maxActionsPerMin: cfg.MaxActionsPerMinute,
		domainActions:    make(map[string][]time.Time),
		paymentDomains:   payDomains,
		blockHighRisk:    cfg.BlockHighRisk,
	}
}

// --- 1. Risk Circuit Breaker ---

// TripCircuit opens the risk circuit breaker for the given URL's host and/or tabID.
func (g *Guard) TripCircuit(rawURL string, tabID *int, reason string) *CircuitTrip {
	host := extractHost(rawURL)
	if strings.TrimSpace(reason) == "" {
		reason = "risk_detected"
	}

	g.mu.Lock()
	defer g.mu.Unlock()

	key := host
	if key == "" && tabID != nil {
		key = fmt.Sprintf("tab:%d", *tabID)
	}
	if key == "" {
		key = "global"
	}

	var tabCopy *int
	if tabID != nil {
		v := *tabID
		tabCopy = &v
	}

	trip := &CircuitTrip{
		Key:         key,
		Host:        host,
		TabID:       tabCopy,
		Reason:      reason,
		URL:         rawURL,
		TrippedAtMs: g.now().UnixMilli(),
	}
	if host != "" {
		g.openByHost[host] = trip
	}
	if tabID != nil {
		g.openByTab[*tabID] = trip
	}
	return trip
}

// CheckCircuit returns a DomainError(ERR_RISK_CIRCUIT_OPEN) if the host or tab is currently tripped.
func (g *Guard) CheckCircuit(rawURL string, tabID int) *protocol.DomainError {
	host := extractHost(rawURL)

	g.mu.Lock()
	defer g.mu.Unlock()

	var trip *CircuitTrip
	if host != "" {
		if t, ok := g.openByHost[host]; ok {
			trip = t
		}
	}
	if trip == nil {
		if t, ok := g.openByTab[tabID]; ok {
			trip = t
		}
	}
	if trip == nil {
		return nil
	}

	return protocol.NewDetailedDomainError(
		protocol.ErrRiskCircuitOpen,
		fmt.Sprintf("risk circuit breaker open for %s (%s)", trip.Key, trip.Reason),
		protocol.DefaultLLMHint(protocol.ErrRiskCircuitOpen),
		false,
		map[string]any{
			"key":         trip.Key,
			"host":        trip.Host,
			"reason":      trip.Reason,
			"url":         trip.URL,
			"trippedAtMs": trip.TrippedAtMs,
		},
	)
}

// ResetCircuit clears an open circuit breaker for the given URL's host and/or tabID.
// If rawURL is empty and tabID < 0, resets all open circuits.
func (g *Guard) ResetCircuit(rawURL string, tabID int) {
	host := extractHost(rawURL)

	g.mu.Lock()
	defer g.mu.Unlock()

	if host == "" && tabID < 0 {
		g.openByHost = make(map[string]*CircuitTrip)
		g.openByTab = make(map[int]*CircuitTrip)
		g.http4xxCount = make(map[string]int)
		return
	}

	if host != "" {
		delete(g.openByHost, host)
		delete(g.http4xxCount, host)
		for tid, t := range g.openByTab {
			if t.Host == host {
				delete(g.openByTab, tid)
			}
		}
	}
	if tabID >= 0 {
		if t, ok := g.openByTab[tabID]; ok {
			if t.Host != "" {
				delete(g.openByHost, t.Host)
				delete(g.http4xxCount, t.Host)
			}
			delete(g.openByTab, tabID)
		}
	}
}

// ObserveNetworkEntries inspects newly observed HTTP responses; consecutive 403/429
// responses on a host automatically trip the risk circuit breaker.
func (g *Guard) ObserveNetworkEntries(tabID int, entries []protocol.NetworkEntry) *CircuitTrip {
	if len(entries) == 0 {
		return nil
	}

	g.mu.Lock()
	var trippedHost, trippedURL string
	var trippedStatus int

	for _, e := range entries {
		host := extractHost(e.URL)
		if host == "" {
			continue
		}
		if e.Status == 403 || e.Status == 429 {
			g.http4xxCount[host]++
			if g.http4xxCount[host] >= g.http4xxThreshold {
				trippedHost = host
				trippedURL = e.URL
				trippedStatus = e.Status
			}
		} else if e.Status >= 200 && e.Status < 400 {
			g.http4xxCount[host] = 0
		}
	}
	g.mu.Unlock()

	if trippedHost != "" {
		tid := tabID
		return g.TripCircuit(trippedURL, &tid, fmt.Sprintf("consecutive_http_%d", trippedStatus))
	}
	return nil
}

// --- 2. Upload Path Whitelist & Sensitive Path Denylist ---

// ValidateUploadPaths verifies every path in filePaths against the upload path policy.
func (g *Guard) ValidateUploadPaths(filePaths []string) *protocol.DomainError {
	if len(filePaths) == 0 {
		return protocol.NewDetailedDomainError(
			protocol.ErrInvalidParams,
			"browser_upload requires a non-empty filePaths array",
			"",
			false,
			nil,
		)
	}

	g.mu.Lock()
	allowDirs := append([]string(nil), g.uploadAllowDirs...)
	g.mu.Unlock()

	for _, raw := range filePaths {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			return protocol.NewDetailedDomainError(
				protocol.ErrUploadPathDenied,
				"upload path must not be empty",
				protocol.DefaultLLMHint(protocol.ErrUploadPathDenied),
				false,
				nil,
			)
		}

		// Reject raw path traversal segments before cleaning.
		if containsTraversalSegment(trimmed) {
			return protocol.NewDetailedDomainError(
				protocol.ErrUploadPathDenied,
				fmt.Sprintf("upload path contains disallowed traversal segment: %s", trimmed),
				protocol.DefaultLLMHint(protocol.ErrUploadPathDenied),
				false,
				map[string]any{"path": trimmed},
			)
		}

		cleaned := filepath.Clean(trimmed)
		absPath, err := filepath.Abs(cleaned)
		if err != nil {
			return protocol.NewDetailedDomainError(
				protocol.ErrUploadPathDenied,
				fmt.Sprintf("invalid upload path %q: %v", trimmed, err),
				protocol.DefaultLLMHint(protocol.ErrUploadPathDenied),
				false,
				map[string]any{"path": trimmed},
			)
		}

		// Resolve symlinks if the file (or its parent directory) exists on disk,
		// which also normalizes Windows 8.3 short paths (e.g. FADEDI~1 -> fadedinks).
		effectivePath := absPath
		if resolved, rerr := filepath.EvalSymlinks(absPath); rerr == nil {
			effectivePath = filepath.Clean(resolved)
		} else if parentResolved, perr := filepath.EvalSymlinks(filepath.Dir(absPath)); perr == nil {
			effectivePath = filepath.Clean(filepath.Join(parentResolved, filepath.Base(absPath)))
		}

		// Always block sensitive system & credential paths.
		if reason := checkSensitivePath(effectivePath); reason != "" {
			return protocol.NewDetailedDomainError(
				protocol.ErrUploadPathDenied,
				fmt.Sprintf("upload path blocked (%s): %s", reason, trimmed),
				protocol.DefaultLLMHint(protocol.ErrUploadPathDenied),
				false,
				map[string]any{"path": trimmed, "reason": reason},
			)
		}

		// If an explicit allowlist is configured, require containment in at least one directory.
		if len(allowDirs) > 0 {
			allowed := false
			for _, dir := range allowDirs {
				if isSubPath(dir, effectivePath) {
					allowed = true
					break
				}
			}
			if !allowed {
				return protocol.NewDetailedDomainError(
					protocol.ErrUploadPathDenied,
					fmt.Sprintf("upload path %q is outside allowed directories", trimmed),
					protocol.DefaultLLMHint(protocol.ErrUploadPathDenied),
					false,
					map[string]any{"path": trimmed, "allowedDirs": allowDirs},
				)
			}
		}
	}

	return nil
}

// --- 3. Per-Domain Action Budget ---

// SetMaxActionsPerMinute updates the per-domain 1-minute action budget (0 disables budget).
func (g *Guard) SetMaxActionsPerMinute(limit int) {
	if limit < 0 {
		limit = 0
	}
	g.mu.Lock()
	g.maxActionsPerMin = limit
	g.mu.Unlock()
}

// CheckAndConsumeBudget checks and consumes `cost` actions for the host of rawURL.
func (g *Guard) CheckAndConsumeBudget(rawURL string, cost int) *protocol.DomainError {
	if cost <= 0 {
		cost = 1
	}

	g.mu.Lock()
	defer g.mu.Unlock()

	if g.maxActionsPerMin <= 0 {
		return nil
	}

	host := extractHost(rawURL)
	if host == "" {
		host = "_local"
	}

	now := g.now()
	cutoff := now.Add(-1 * time.Minute)
	history := g.domainActions[host]
	pruned := history[:0]
	for _, ts := range history {
		if ts.After(cutoff) {
			pruned = append(pruned, ts)
		}
	}

	if len(pruned)+cost > g.maxActionsPerMin {
		g.domainActions[host] = pruned
		return protocol.NewDetailedDomainError(
			protocol.ErrBudgetExceeded,
			fmt.Sprintf("domain %s exceeded action budget (%d/%d actions in last 60s)", host, len(pruned), g.maxActionsPerMin),
			protocol.DefaultLLMHint(protocol.ErrBudgetExceeded),
			false,
			map[string]any{
				"host":                host,
				"usedInLastMinute":    len(pruned),
				"maxActionsPerMinute": g.maxActionsPerMin,
			},
		)
	}

	for i := 0; i < cost; i++ {
		pruned = append(pruned, now)
	}
	g.domainActions[host] = pruned
	return nil
}

// --- 4. High-Risk Domain & Action Protection ---

// SetBlockHighRisk enables or disables high-risk payment/banking domain blocking.
func (g *Guard) SetBlockHighRisk(enabled bool) {
	g.mu.Lock()
	g.blockHighRisk = enabled
	g.mu.Unlock()
}

// CheckHighRiskInteract blocks automated interactions on sensitive payment/banking domains
// when high-risk protection is active and confirmHighRisk is false.
func (g *Guard) CheckHighRiskInteract(rawURL string, confirmHighRisk bool) *protocol.DomainError {
	if confirmHighRisk {
		return nil
	}
	host := extractHost(rawURL)
	if host == "" {
		return nil
	}

	g.mu.Lock()
	active := g.blockHighRisk
	matched := false
	if active {
		if _, ok := g.paymentDomains[host]; ok {
			matched = true
		} else {
			for d := range g.paymentDomains {
				if strings.HasSuffix(host, "."+d) {
					matched = true
					break
				}
			}
		}
	}
	g.mu.Unlock()

	if !matched {
		return nil
	}

	return protocol.NewDetailedDomainError(
		protocol.ErrHITLRejected,
		fmt.Sprintf("automated interaction blocked on protected payment domain %s; require user handover or explicit approval", host),
		protocol.DefaultLLMHint(protocol.ErrHITLRejected),
		false,
		map[string]any{"host": host, "url": rawURL},
	)
}

// Status returns a snapshot of active risk circuits, budget usage, and security configuration.
func (g *Guard) Status() RiskStatusSnapshot {
	g.mu.Lock()
	defer g.mu.Unlock()

	seen := make(map[string]struct{})
	circuits := make([]CircuitTrip, 0, len(g.openByHost)+len(g.openByTab))
	for _, t := range g.openByHost {
		seen[t.Key] = struct{}{}
		circuits = append(circuits, *t)
	}
	for _, t := range g.openByTab {
		if _, ok := seen[t.Key]; !ok {
			seen[t.Key] = struct{}{}
			circuits = append(circuits, *t)
		}
	}
	sort.Slice(circuits, func(i, j int) bool {
		return circuits[i].Key < circuits[j].Key
	})

	now := g.now()
	cutoff := now.Add(-1 * time.Minute)
	counts := make(map[string]int, len(g.domainActions))
	for host, history := range g.domainActions {
		n := 0
		for _, ts := range history {
			if ts.After(cutoff) {
				n++
			}
		}
		if n > 0 {
			counts[host] = n
		}
	}

	return RiskStatusSnapshot{
		OpenCircuits:        circuits,
		MaxActionsPerMinute: g.maxActionsPerMin,
		DomainActionCounts:  counts,
		UploadAllowDirs:     append([]string(nil), g.uploadAllowDirs...),
		HighRiskGuardActive: g.blockHighRisk,
	}
}

// --- helpers ---

func extractHost(rawURL string) string {
	s := strings.TrimSpace(rawURL)
	if s == "" {
		return ""
	}
	if !strings.Contains(s, "://") {
		s = "https://" + s
	}
	u, err := url.Parse(s)
	if err != nil {
		return ""
	}
	return strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
}

func normalizeHost(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.TrimPrefix(s, "*.")
	s = strings.TrimPrefix(s, ".")
	s = strings.TrimSuffix(s, ".")
	if strings.Contains(s, "://") {
		return extractHost(s)
	}
	if idx := strings.IndexByte(s, '/'); idx >= 0 {
		s = s[:idx]
	}
	if idx := strings.IndexByte(s, ':'); idx >= 0 {
		s = s[:idx]
	}
	return s
}

func containsTraversalSegment(p string) bool {
	norm := strings.ReplaceAll(p, "\\", "/")
	for _, seg := range strings.Split(norm, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

func checkSensitivePath(absPath string) string {
	norm := strings.ToLower(strings.ReplaceAll(absPath, "\\", "/"))
	base := strings.ToLower(filepath.Base(absPath))

	// Block well-known credential / secret files and directories across OSes.
	sensitiveSegments := []string{
		"/.ssh/",
		"/.aws/",
		"/.gnupg/",
		"/.kube/",
		"/appdata/local/google/chrome/user data",
		"/appdata/local/microsoft/edge/user data",
		"/library/application support/google/chrome",
		"/.config/google-chrome",
	}
	for _, seg := range sensitiveSegments {
		if strings.Contains(norm, seg) || strings.HasSuffix(norm, strings.TrimSuffix(seg, "/")) {
			return "sensitive_credential_or_browser_profile_dir"
		}
	}

	if strings.HasPrefix(norm, "c:/windows/") || norm == "c:/windows" ||
		strings.HasPrefix(norm, "/etc/") || strings.HasPrefix(norm, "/proc/") || strings.HasPrefix(norm, "/sys/") {
		return "sensitive_system_dir"
	}

	switch base {
	case "id_rsa", "id_ed25519", "id_ecdsa", "credentials", "shadow", "passwd", "sam":
		return "sensitive_credential_file"
	}
	return ""
}

func isSubPath(baseDir, targetPath string) bool {
	if runtime.GOOS == "windows" {
		if !strings.EqualFold(filepath.VolumeName(baseDir), filepath.VolumeName(targetPath)) {
			return false
		}
		baseDir = strings.ToLower(baseDir)
		targetPath = strings.ToLower(targetPath)
	}
	rel, err := filepath.Rel(baseDir, targetPath)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}
