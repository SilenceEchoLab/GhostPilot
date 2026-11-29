// Package tools implements the MCP tool handlers, MCP Resource providers,
// security guard enforcement, and dual-mode dispatcher (Turbo CDP vs Stealth OS input).
package tools

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math/rand"
	"sync"
	"sync/atomic"
	"time"

	"github.com/workbuddy/wb-bridge/internal/dataplane"
	"github.com/workbuddy/wb-bridge/internal/guard"
	"github.com/workbuddy/wb-bridge/internal/mcp"
	"github.com/workbuddy/wb-bridge/internal/native"
	"github.com/workbuddy/wb-bridge/internal/osinput"
	"github.com/workbuddy/wb-bridge/internal/policy"
	"github.com/workbuddy/wb-bridge/internal/protocol"
)

// reqCounter and handoverCounter generate unique IDs.
var (
	reqCounter      atomic.Uint64
	handoverCounter atomic.Uint64
)

func nextReqID() string {
	return fmt.Sprintf("req_%d", reqCounter.Add(1))
}

func nextHandoverID() string {
	return fmt.Sprintf("ho_%d", handoverCounter.Add(1))
}

// Dispatcher routes MCP tool calls & resource reads to the Chrome extension via the native host,
// enforces P0 security guards, and (in Stealth mode) drives OS-level humanized input via osinput.
type Dispatcher struct {
	host    *native.Host
	mu      sync.RWMutex
	dp      *dataplane.Server
	router  *policy.Router
	guard   *guard.Guard
	osInput osinput.Engine
	rng     *rand.Rand
	rngMu   sync.Mutex
	tabURLs map[int]string
	defs    []protocol.ToolDefinition

	// Resource backing stores updated by extension events
	resMu         sync.RWMutex
	sharedContext *protocol.SharedContextRecord
	downloads     []protocol.DownloadRecord
}

// New creates a Dispatcher backed by the given native Host.
func New(host *native.Host) *Dispatcher {
	return NewWithDataPlane(host, nil)
}

// NewWithDataPlane creates a Dispatcher backed by the given native Host and DataPlane Server.
func NewWithDataPlane(host *native.Host, dp *dataplane.Server) *Dispatcher {
	d := &Dispatcher{
		host:      host,
		dp:        dp,
		router:    policy.Default(),
		guard:     guard.Default(),
		osInput:   osinput.New(),
		rng:       rand.New(rand.NewSource(time.Now().UnixNano())),
		tabURLs:   make(map[int]string),
		downloads: make([]protocol.DownloadRecord, 0),
	}
	d.defs = buildDefinitions()
	return d
}

// SetDataPlane attaches or replaces the DataPlane server used for uploadId resolution
// and handover completion coordination.
func (d *Dispatcher) SetDataPlane(dp *dataplane.Server) {
	d.mu.Lock()
	d.dp = dp
	d.mu.Unlock()
}

// SetRouter replaces the Domain Policy Router (useful for custom configs or tests).
func (d *Dispatcher) SetRouter(r *policy.Router) {
	if r == nil {
		return
	}
	d.mu.Lock()
	d.router = r
	d.mu.Unlock()
}

// SetGuard replaces the security Guard (useful for custom configs or tests).
func (d *Dispatcher) SetGuard(g *guard.Guard) {
	if g == nil {
		return
	}
	d.mu.Lock()
	d.guard = g
	d.mu.Unlock()
}

// Guard returns the active security Guard.
func (d *Dispatcher) Guard() *guard.Guard {
	d.mu.RLock()
	g := d.guard
	d.mu.RUnlock()
	return g
}

// SetOSInput replaces the OS-level input engine (useful for injecting mocks in tests).
func (d *Dispatcher) SetOSInput(e osinput.Engine) {
	if e == nil {
		return
	}
	d.mu.Lock()
	d.osInput = e
	d.mu.Unlock()
}

// SetTabURL updates the cached URL for a tab (used by the Domain Policy Router & Guard).
func (d *Dispatcher) SetTabURL(tabID int, rawURL string) {
	if rawURL == "" {
		return
	}
	d.mu.Lock()
	d.tabURLs[tabID] = rawURL
	d.mu.Unlock()
}

func (d *Dispatcher) getDataPlane() *dataplane.Server {
	d.mu.RLock()
	dp := d.dp
	d.mu.RUnlock()
	return dp
}

func (d *Dispatcher) getRouter() *policy.Router {
	d.mu.RLock()
	r := d.router
	d.mu.RUnlock()
	return r
}

func (d *Dispatcher) getOSInput() osinput.Engine {
	d.mu.RLock()
	e := d.osInput
	d.mu.RUnlock()
	return e
}

func (d *Dispatcher) getCachedTabURL(tabID int) string {
	d.mu.RLock()
	u := d.tabURLs[tabID]
	d.mu.RUnlock()
	return u
}

func (d *Dispatcher) deleteCachedTabURL(tabID int) {
	d.mu.Lock()
	delete(d.tabURLs, tabID)
	d.mu.Unlock()
}

func (d *Dispatcher) sampleRect(rect *protocol.TargetRect) osinput.Point {
	d.rngMu.Lock()
	defer d.rngMu.Unlock()
	return osinput.SampleGaussianTarget(osinput.Rect{
		X:      rect.X,
		Y:      rect.Y,
		Width:  rect.Width,
		Height: rect.Height,
	}, d.rng)
}

// HandleNativeEvent processes asynchronous events pushed from the Chrome extension,
// updating the risk circuit breaker, budget settings, and MCP resource caches.
// Returns true if MCP resources list/content changed.
func (d *Dispatcher) HandleNativeEvent(evt *protocol.NativeEvent) bool {
	if evt == nil {
		return false
	}
	g := d.Guard()
	switch evt.Event {
	case protocol.EventRiskDetected:
		var p protocol.RiskDetectedPayload
		_ = json.Unmarshal(evt.Payload, &p)
		url := p.URL
		if url == "" && evt.TabID != nil {
			url = d.getCachedTabURL(*evt.TabID)
		}
		if g != nil {
			g.TripCircuit(url, evt.TabID, p.Reason)
		}
		return true

	case protocol.EventRiskCircuitReset:
		var p struct {
			URL   string `json:"url,omitempty"`
			TabID *int   `json:"tabId,omitempty"`
		}
		_ = json.Unmarshal(evt.Payload, &p)
		tid := -1
		if p.TabID != nil {
			tid = *p.TabID
		} else if evt.TabID != nil {
			tid = *evt.TabID
		}
		if g != nil {
			g.ResetCircuit(p.URL, tid)
		}
		return true

	case protocol.EventBudgetUpdated:
		var p struct {
			MaxActionsPerMinute int   `json:"maxActionsPerMinute"`
			BlockHighRisk       *bool `json:"blockHighRisk,omitempty"`
		}
		if err := json.Unmarshal(evt.Payload, &p); err == nil && g != nil {
			g.SetMaxActionsPerMinute(p.MaxActionsPerMinute)
			if p.BlockHighRisk != nil {
				g.SetBlockHighRisk(*p.BlockHighRisk)
			}
		}
		return true

	case protocol.EventContextShared:
		var rec protocol.SharedContextRecord
		if err := json.Unmarshal(evt.Payload, &rec); err == nil {
			if rec.SharedAt == 0 {
				rec.SharedAt = time.Now().UnixMilli()
			}
			d.resMu.Lock()
			d.sharedContext = &rec
			d.resMu.Unlock()
			return true
		}

	case protocol.EventDownloadUpdated:
		var rec protocol.DownloadRecord
		if err := json.Unmarshal(evt.Payload, &rec); err == nil {
			if rec.UpdatedAt == 0 {
				rec.UpdatedAt = time.Now().UnixMilli()
			}
			d.resMu.Lock()
			updated := false
			for i := range d.downloads {
				if d.downloads[i].ID == rec.ID {
					d.downloads[i] = rec
					updated = true
					break
				}
			}
			if !updated {
				d.downloads = append([]protocol.DownloadRecord{rec}, d.downloads...)
				if len(d.downloads) > 20 {
					d.downloads = d.downloads[:20]
				}
			}
			d.resMu.Unlock()
			return true
		}

	case protocol.EventTabsChanged:
		return true
	}
	return false
}

// --- MCP ResourceProvider implementation ---

func (d *Dispatcher) ListResources() []protocol.ResourceDefinition {
	return []protocol.ResourceDefinition{
		{
			URI:         protocol.ResourceURIAuthorizedTabs,
			Name:        "Authorized Browser Tabs",
			Description: "Live list of tabs inside the authorized Agent Workspace scope.",
			MimeType:    "application/json",
		},
		{
			URI:         protocol.ResourceURISharedContext,
			Name:        "User Shared Page Context",
			Description: "Page URL, title, and selected text explicitly shared by the user via the Side Panel.",
			MimeType:    "application/json",
		},
		{
			URI:         protocol.ResourceURIRecentDownload,
			Name:        "Recent Browser Downloads",
			Description: "Recent files downloaded in managed browser tabs with local paths.",
			MimeType:    "application/json",
		},
		{
			URI:         protocol.ResourceURIRiskStatus,
			Name:        "Risk Circuit & Security Budget Status",
			Description: "Active anti-bot circuit breakers, per-domain action budget usage, and path policies.",
			MimeType:    "application/json",
		},
	}
}

func (d *Dispatcher) ReadResource(ctx context.Context, uri string) (*protocol.ReadResourceResult, error) {
	switch uri {
	case protocol.ResourceURIAuthorizedTabs:
		resp, err := d.sendToExtension(ctx, protocol.ActionTabs, nil, protocol.TabsArgs{
			Action: protocol.TabsActionListAuthorized,
		}, 5000)
		text := `{"tabs":[]}`
		if err == nil && resp.OK && len(resp.Payload) > 0 {
			text = string(resp.Payload)
		}
		return &protocol.ReadResourceResult{
			Contents: []protocol.ResourceContent{{
				URI:      uri,
				MimeType: "application/json",
				Text:     text,
			}},
		}, nil

	case protocol.ResourceURISharedContext:
		d.resMu.RLock()
		rec := d.sharedContext
		d.resMu.RUnlock()
		var raw []byte
		if rec == nil {
			raw = []byte(`{"shared":false}`)
		} else {
			raw, _ = json.Marshal(rec)
		}
		return &protocol.ReadResourceResult{
			Contents: []protocol.ResourceContent{{
				URI:      uri,
				MimeType: "application/json",
				Text:     string(raw),
			}},
		}, nil

	case protocol.ResourceURIRecentDownload:
		d.resMu.RLock()
		list := append([]protocol.DownloadRecord(nil), d.downloads...)
		d.resMu.RUnlock()
		raw, _ := json.Marshal(map[string]any{"downloads": list})
		return &protocol.ReadResourceResult{
			Contents: []protocol.ResourceContent{{
				URI:      uri,
				MimeType: "application/json",
				Text:     string(raw),
			}},
		}, nil

	case protocol.ResourceURIRiskStatus:
		var status guard.RiskStatusSnapshot
		if g := d.Guard(); g != nil {
			status = g.Status()
		}
		raw, _ := json.Marshal(status)
		return &protocol.ReadResourceResult{
			Contents: []protocol.ResourceContent{{
				URI:      uri,
				MimeType: "application/json",
				Text:     string(raw),
			}},
		}, nil

	default:
		return nil, protocol.NewRPCError(protocol.JSONRPCInvalidParams, fmt.Sprintf("unknown resource uri: %s", uri))
	}
}

// Definitions returns the list of MCP tool definitions for tools/list.
func (d *Dispatcher) Definitions() []protocol.ToolDefinition {
	return d.defs
}

// Call dispatches a tool call and returns the CallToolResult or an error.
func (d *Dispatcher) Call(ctx context.Context, name string, rawArgs json.RawMessage) (*protocol.CallToolResult, error) {
	switch name {
	case protocol.ToolBrowserSnapshot:
		return d.browserSnapshot(ctx, rawArgs)
	case protocol.ToolBrowserInteract:
		return d.browserInteract(ctx, rawArgs)
	case protocol.ToolBrowserEvalJS:
		return d.browserEvalJS(ctx, rawArgs)
	case protocol.ToolBrowserNetwork:
		return d.browserNetwork(ctx, rawArgs)
	case protocol.ToolBrowserUpload:
		return d.browserUpload(ctx, rawArgs)
	case protocol.ToolBrowserTabs:
		return d.browserTabs(ctx, rawArgs)
	case protocol.ToolBrowserHandover:
		return d.browserHandover(ctx, rawArgs)
	case protocol.ToolBrowserScanVirtualList:
		return d.browserScanVirtualList(ctx, rawArgs)
	case protocol.ToolBrowserExtractContent:
		return d.browserExtractContent(ctx, rawArgs)
	default:
		return nil, protocol.NewRPCError(protocol.JSONRPCInvalidParams, fmt.Sprintf("unknown tool: %s", name))
	}
}

// --- mode & tab URL resolution ---

func (d *Dispatcher) resolveModeAndURL(ctx context.Context, requestedMode string, tabID int, refresh bool) (string, string) {
	router := d.getRouter()
	switch requestedMode {
	case protocol.ModeTurbo, protocol.ModeStealth:
		return requestedMode, d.getCachedTabURL(tabID)
	}

	tabURL := d.getCachedTabURL(tabID)
	if refresh || tabURL == "" {
		if liveURL := d.probeTabURL(ctx, tabID); liveURL != "" {
			tabURL = liveURL
			d.SetTabURL(tabID, liveURL)
		}
	}
	return router.ResolveMode(requestedMode, tabURL), tabURL
}

func (d *Dispatcher) probeTabURL(ctx context.Context, tabID int) string {
	resp, err := d.sendToExtension(ctx, protocol.ActionTabs, nil, protocol.TabsArgs{
		Action: protocol.TabsActionList,
	}, 3000)
	if err != nil || !resp.OK || len(resp.Payload) == 0 {
		return ""
	}
	var tr protocol.TabsResult
	if err := json.Unmarshal(resp.Payload, &tr); err != nil {
		return ""
	}
	var found string
	for _, t := range tr.Tabs {
		if t.URL != "" {
			d.SetTabURL(t.TabID, t.URL)
		}
		if t.TabID == tabID {
			found = t.URL
		}
	}
	return found
}

// --- tool handlers ---

func (d *Dispatcher) browserSnapshot(ctx context.Context, rawArgs json.RawMessage) (*protocol.CallToolResult, error) {
	var args protocol.SnapshotArgs
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return nil, fmt.Errorf("browser_snapshot: bad args: %w", err)
	}

	effectiveMode, tabURL := d.resolveModeAndURL(ctx, args.Mode, args.TabID, true)
	if g := d.Guard(); g != nil {
		if cerr := g.CheckCircuit(tabURL, args.TabID); cerr != nil {
			return domainErrObjResult(cerr), nil
		}
	}

	args.Mode = effectiveMode

	tabID := args.TabID
	resp, err := d.sendToExtension(ctx, protocol.ActionSnapshot, &tabID, args, protocol.DefaultTimeoutMs)
	if err != nil {
		return nil, err
	}
	if !resp.OK {
		return resultFromResp(resp)
	}

	if len(resp.Payload) > 0 {
		var snap protocol.SnapshotResult
		if err := json.Unmarshal(resp.Payload, &snap); err == nil {
			if snap.URL != "" {
				d.SetTabURL(tabID, snap.URL)
			}
			if g := d.Guard(); g != nil && len(snap.Network) > 0 {
				g.ObserveNetworkEntries(tabID, snap.Network)
			}
			if dp := d.getDataPlane(); dp != nil && snap.UploadID != "" {
				up, ok := dp.ConsumeUpload(snap.UploadID)
				if !ok {
					return &protocol.CallToolResult{
						Content: []protocol.TextContent{{
							Type: "text",
							Text: fmt.Sprintf("%s: offloaded upload %s not found or expired", protocol.ErrUploadFailed, snap.UploadID),
						}},
						IsError: true,
					}, nil
				}
				snap.Screenshot = base64.StdEncoding.EncodeToString(up.Data)
				snap.UploadID = ""
				if snap.Mode == "" {
					snap.Mode = effectiveMode
				}
				merged, merr := json.Marshal(snap)
				if merr != nil {
					return nil, fmt.Errorf("browser_snapshot: marshal merged result: %w", merr)
				}
				return &protocol.CallToolResult{
					Content: []protocol.TextContent{{Type: "text", Text: string(merged)}},
				}, nil
			}
		}
	}

	return resultFromResp(resp)
}

func (d *Dispatcher) browserInteract(ctx context.Context, rawArgs json.RawMessage) (*protocol.CallToolResult, error) {
	var args protocol.InteractArgs
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return nil, fmt.Errorf("browser_interact: bad args: %w", err)
	}

	if len(args.Actions) > protocol.MaxBatchActions {
		return domainErrorResult(protocol.ErrInvalidParams, fmt.Sprintf("actions batch exceeds max limit of %d", protocol.MaxBatchActions)), nil
	}
	if len(args.Actions) == 0 && args.Op == "" {
		return domainErrorResult(protocol.ErrInvalidParams, "browser_interact requires either op or non-empty actions array"), nil
	}

	timeout := args.TimeoutMs
	if timeout == 0 {
		timeout = protocol.DefaultTimeoutMs
		if len(args.Actions) > 1 {
			timeout = protocol.DefaultTimeoutMs * 2
		}
	}

	effectiveMode, tabURL := d.resolveModeAndURL(ctx, args.Mode, args.TabID, false)

	// P0 Guard checks: Risk circuit breaker, high-risk domain, and action budget.
	if g := d.Guard(); g != nil {
		if cerr := g.CheckCircuit(tabURL, args.TabID); cerr != nil {
			return domainErrObjResult(cerr), nil
		}
		if herr := g.CheckHighRiskInteract(tabURL, args.ConfirmHighRisk); herr != nil {
			return domainErrObjResult(herr), nil
		}
		cost := len(args.Actions)
		if cost == 0 {
			cost = 1
		}
		if berr := g.CheckAndConsumeBudget(tabURL, cost); berr != nil {
			return domainErrObjResult(berr), nil
		}
	}

	if effectiveMode == protocol.ModeStealth {
		if len(args.Actions) > 0 {
			return d.stealthInteractBatch(ctx, args, tabURL, timeout)
		}
		return d.stealthInteract(ctx, args, tabURL, timeout)
	}

	args.Mode = protocol.ModeTurbo
	tabID := args.TabID
	if len(args.Actions) > 1 {
		mcp.ReportProgress(ctx, 0, float64(len(args.Actions)), "executing batch interaction")
	}

	resp, err := d.sendToExtension(ctx, protocol.ActionInteract, &tabID, args, timeout)
	if err != nil {
		return nil, err
	}
	if resp.OK && len(resp.Payload) > 0 {
		var res protocol.InteractResult
		if err := json.Unmarshal(resp.Payload, &res); err == nil {
			if res.Diff.URLAfter != "" {
				d.SetTabURL(tabID, res.Diff.URLAfter)
			}
			if g := d.Guard(); g != nil && len(res.Diff.Network) > 0 {
				g.ObserveNetworkEntries(tabID, res.Diff.Network)
			}
		}
		if len(args.Actions) > 1 {
			mcp.ReportProgress(ctx, float64(len(args.Actions)), float64(len(args.Actions)), "batch interaction completed")
		}
	}
	return resultFromResp(resp)
}

func (d *Dispatcher) stealthInteractBatch(ctx context.Context, args protocol.InteractArgs, tabURL string, timeoutMs int) (*protocol.CallToolResult, error) {
	total := len(args.Actions)
	var lastResult *protocol.InteractResult
	currentURL := tabURL

	for i, step := range args.Actions {
		if err := ctx.Err(); err != nil {
			return domainErrObjResult(protocol.NewDetailedDomainError(
				protocol.ErrCanceled,
				fmt.Sprintf("batch canceled at step %d/%d", i, total),
				"",
				false,
				map[string]any{"completedCount": i, "failedIndex": i},
			)), nil
		}

		// Re-check circuit breaker between steps so mid-batch CAPTCHAs halt immediately.
		if g := d.Guard(); g != nil {
			if cerr := g.CheckCircuit(currentURL, args.TabID); cerr != nil {
				if cerr.Details == nil {
					cerr.Details = map[string]any{}
				}
				cerr.Details["completedCount"] = i
				cerr.Details["failedIndex"] = i
				return domainErrObjResult(cerr), nil
			}
		}

		mcp.ReportProgress(ctx, float64(i), float64(total), fmt.Sprintf("stealth step %d/%d: %s", i+1, total, step.Op))

		if step.Op == protocol.InteractOpWaitMs {
			dur := step.DurationMs
			if dur > 5000 {
				dur = 5000
			}
			if dur > 0 {
				timer := time.NewTimer(time.Duration(dur) * time.Millisecond)
				select {
				case <-ctx.Done():
					timer.Stop()
					return domainErrorResult(protocol.ErrCanceled, "wait_ms canceled"), nil
				case <-timer.C:
				}
			}
			continue
		}

		stepArgs := protocol.InteractArgs{
			TabID:           args.TabID,
			SnapshotID:      args.SnapshotID,
			Op:              step.Op,
			ElementID:       step.ElementID,
			Point:           step.Point,
			Text:            step.Text,
			Value:           step.Value,
			Key:             step.Key,
			Modifiers:       step.Modifiers,
			DeltaX:          step.DeltaX,
			DeltaY:          step.DeltaY,
			TargetElementID: step.TargetElementID,
			TargetPoint:     step.TargetPoint,
			TimeoutMs:       timeoutMs,
			Mode:            protocol.ModeStealth,
		}
		res, err := d.stealthInteract(ctx, stepArgs, currentURL, timeoutMs)
		if err != nil {
			return nil, err
		}
		if res.IsError {
			// Annotate partial progress so LLM knows not to replay already completed steps.
			msg := ""
			if len(res.Content) > 0 {
				msg = res.Content[0].Text
			}
			return &protocol.CallToolResult{
				Content: []protocol.TextContent{{
					Type: "text",
					Text: fmt.Sprintf("%s (completedCount=%d, failedIndex=%d)", msg, i, i),
				}},
				IsError: true,
			}, nil
		}
		if len(res.Content) > 0 {
			var parsed protocol.InteractResult
			if uerr := json.Unmarshal([]byte(res.Content[0].Text), &parsed); uerr == nil {
				lastResult = &parsed
				if parsed.Diff.URLAfter != "" {
					currentURL = parsed.Diff.URLAfter
				}
			}
		}
	}

	mcp.ReportProgress(ctx, float64(total), float64(total), "stealth batch completed")

	out := protocol.InteractResult{
		OK:             true,
		Op:             "batch",
		Mode:           protocol.ModeStealth,
		CompletedCount: total,
		TotalActions:   total,
	}
	if lastResult != nil {
		out.Diff = lastResult.Diff
	}
	b, err := json.Marshal(out)
	if err != nil {
		return nil, fmt.Errorf("stealth_batch: marshal result: %w", err)
	}
	return &protocol.CallToolResult{
		Content: []protocol.TextContent{{Type: "text", Text: string(b)}},
	}, nil
}

func (d *Dispatcher) stealthInteract(ctx context.Context, args protocol.InteractArgs, tabURL string, timeoutMs int) (*protocol.CallToolResult, error) {
	if err := d.getRouter().Throttle(ctx, tabURL); err != nil {
		return nil, err
	}

	if args.Op == protocol.InteractOpWaitMs {
		dur := args.DurationMs
		if dur > 5000 {
			dur = 5000
		}
		if dur > 0 {
			timer := time.NewTimer(time.Duration(dur) * time.Millisecond)
			select {
			case <-ctx.Done():
				timer.Stop()
				return domainErrorResult(protocol.ErrCanceled, "wait_ms canceled"), nil
			case <-timer.C:
			}
		}
		out := protocol.InteractResult{
			OK:   true,
			Op:   args.Op,
			Mode: protocol.ModeStealth,
			Diff: protocol.ActionDiff{
				DOM:        protocol.DOMDiff{Summary: "stable"},
				URLBefore:  tabURL,
				URLAfter:   tabURL,
				Stabilized: true,
				Effect:     "no_observable_change",
			},
		}
		b, _ := json.Marshal(out)
		return &protocol.CallToolResult{Content: []protocol.TextContent{{Type: "text", Text: string(b)}}}, nil
	}

	tabID := args.TabID
	resolveArgs := protocol.StealthResolveArgs{
		TabID:           tabID,
		ElementID:       args.ElementID,
		TargetElementID: args.TargetElementID,
		ScrollIntoView:  args.ElementID != nil,
		FocusTab:        true,
		StartDiff:       true,
	}
	resolveResp, err := d.sendToExtension(ctx, protocol.ActionStealthResolve, &tabID, resolveArgs, timeoutMs)
	if err != nil {
		return nil, err
	}
	if !resolveResp.OK {
		return resultFromResp(resolveResp)
	}

	var resolved protocol.StealthResolveResult
	if err := json.Unmarshal(resolveResp.Payload, &resolved); err != nil {
		return nil, fmt.Errorf("stealth_resolve: unmarshal result: %w", err)
	}
	if resolved.URL != "" {
		d.SetTabURL(tabID, resolved.URL)
	}

	metrics := osinput.ScreenMetrics{
		ScreenX:          resolved.Metrics.ScreenX,
		ScreenY:          resolved.Metrics.ScreenY,
		OuterWidth:       resolved.Metrics.OuterWidth,
		OuterHeight:      resolved.Metrics.OuterHeight,
		InnerWidth:       resolved.Metrics.InnerWidth,
		InnerHeight:      resolved.Metrics.InnerHeight,
		DevicePixelRatio: resolved.Metrics.DevicePixelRatio,
	}

	engine := d.getOSInput()

	// Resolve primary target viewport coordinates when needed.
	hasTarget := false
	var vpX, vpY float64
	if resolved.Rect != nil {
		pt := d.sampleRect(resolved.Rect)
		vpX, vpY = pt.X, pt.Y
		hasTarget = true
	} else if args.Point != nil {
		vpX, vpY = args.Point.X, args.Point.Y
		hasTarget = true
	} else if args.Op == protocol.InteractOpScroll {
		vpX = metrics.InnerWidth / 2.0
		vpY = metrics.InnerHeight / 2.0
		hasTarget = true
	}

	var physX, physY int
	if hasTarget {
		if metrics.OuterWidth <= 0 || metrics.OuterHeight <= 0 || metrics.InnerWidth <= 0 || metrics.InnerHeight <= 0 {
			return domainErrorResult(protocol.ErrInternal, fmt.Sprintf("target window appears minimized or hidden (outer=%vx%v inner=%vx%v); restore window before stealth OS input", metrics.OuterWidth, metrics.OuterHeight, metrics.InnerWidth, metrics.InnerHeight)), nil
		}
		physX, physY, err = engine.ViewportToPhysical(metrics, vpX, vpY)
		if err != nil {
			return osInputErrorResult(fmt.Sprintf("coordinate conversion failed: %v", err)), nil
		}
	}

	switch args.Op {
	case protocol.InteractOpClick:
		if !hasTarget {
			return domainErrorResult(protocol.ErrInvalidParams, "click requires elementId or point"), nil
		}
		if err := engine.MoveAndClick(ctx, physX, physY, osinput.MouseLeft); err != nil {
			return osInputErrorResult(err.Error()), nil
		}

	case protocol.InteractOpDoubleClick:
		if !hasTarget {
			return domainErrorResult(protocol.ErrInvalidParams, "double_click requires elementId or point"), nil
		}
		if err := engine.MoveAndClick(ctx, physX, physY, osinput.MouseLeft); err != nil {
			return osInputErrorResult(err.Error()), nil
		}
		if err := engine.MoveAndClick(ctx, physX, physY, osinput.MouseLeft); err != nil {
			return osInputErrorResult(err.Error()), nil
		}

	case protocol.InteractOpRightClick:
		if !hasTarget {
			return domainErrorResult(protocol.ErrInvalidParams, "right_click requires elementId or point"), nil
		}
		if err := engine.MoveAndClick(ctx, physX, physY, osinput.MouseRight); err != nil {
			return osInputErrorResult(err.Error()), nil
		}

	case protocol.InteractOpHover:
		if !hasTarget {
			return domainErrorResult(protocol.ErrInvalidParams, "hover requires elementId or point"), nil
		}
		if err := engine.Move(ctx, physX, physY); err != nil {
			return osInputErrorResult(err.Error()), nil
		}

	case protocol.InteractOpType:
		if hasTarget {
			if err := engine.MoveAndClick(ctx, physX, physY, osinput.MouseLeft); err != nil {
				return osInputErrorResult(err.Error()), nil
			}
		}
		if err := engine.TypeText(ctx, args.Text); err != nil {
			return osInputErrorResult(err.Error()), nil
		}

	case protocol.InteractOpClearAndType:
		if hasTarget {
			if err := engine.MoveAndClick(ctx, physX, physY, osinput.MouseLeft); err != nil {
				return osInputErrorResult(err.Error()), nil
			}
		}
		if err := engine.PressKey(ctx, "a", []string{"Control"}); err != nil {
			return osInputErrorResult(err.Error()), nil
		}
		if err := engine.PressKey(ctx, "Backspace", nil); err != nil {
			return osInputErrorResult(err.Error()), nil
		}
		if err := engine.TypeText(ctx, args.Text); err != nil {
			return osInputErrorResult(err.Error()), nil
		}

	case protocol.InteractOpScroll:
		dx, dy := 0.0, 0.0
		if args.DeltaX != nil {
			dx = *args.DeltaX
		}
		if args.DeltaY != nil {
			dy = *args.DeltaY
		}
		if args.DeltaX == nil && args.DeltaY == nil {
			dy = 300.0
		}
		if err := engine.Scroll(ctx, physX, physY, dx, dy); err != nil {
			return osInputErrorResult(err.Error()), nil
		}

	case protocol.InteractOpDrag:
		if !hasTarget {
			return domainErrorResult(protocol.ErrInvalidParams, "drag requires source elementId or point"), nil
		}
		var toVpX, toVpY float64
		if resolved.TargetRect != nil {
			pt := d.sampleRect(resolved.TargetRect)
			toVpX, toVpY = pt.X, pt.Y
		} else if args.TargetPoint != nil {
			toVpX, toVpY = args.TargetPoint.X, args.TargetPoint.Y
		} else {
			return domainErrorResult(protocol.ErrInvalidParams, "drag requires targetElementId or targetPoint"), nil
		}
		toPhysX, toPhysY, err := engine.ViewportToPhysical(metrics, toVpX, toVpY)
		if err != nil {
			return osInputErrorResult(fmt.Sprintf("drag target coordinate conversion failed: %v", err)), nil
		}
		if err := engine.Drag(ctx, physX, physY, toPhysX, toPhysY); err != nil {
			return osInputErrorResult(err.Error()), nil
		}

	case protocol.InteractOpPressKey:
		if args.Key == "" {
			return domainErrorResult(protocol.ErrInvalidParams, "press_key requires key"), nil
		}
		if hasTarget {
			if err := engine.MoveAndClick(ctx, physX, physY, osinput.MouseLeft); err != nil {
				return osInputErrorResult(err.Error()), nil
			}
		}
		if err := engine.PressKey(ctx, args.Key, args.Modifiers); err != nil {
			return osInputErrorResult(err.Error()), nil
		}

	default:
		return domainErrorResult(protocol.ErrInvalidParams, fmt.Sprintf("unsupported op in stealth mode: %s", args.Op)), nil
	}

	// Collect lightweight DOM MutationObserver diff from extension (zero CDP).
	diffArgs := protocol.StealthDiffArgs{
		TabID:     tabID,
		DiffID:    resolved.DiffID,
		URLBefore: resolved.URL,
		QuietMs:   protocol.DOMStabilizeQuietMs,
		MaxMs:     protocol.DOMStabilizeMaxMs,
	}
	diffResp, err := d.sendToExtension(ctx, protocol.ActionStealthDiff, &tabID, diffArgs, timeoutMs)
	if err != nil {
		return nil, err
	}
	if !diffResp.OK {
		return resultFromResp(diffResp)
	}

	var diff protocol.ActionDiff
	if len(diffResp.Payload) > 0 {
		if err := json.Unmarshal(diffResp.Payload, &diff); err != nil {
			return nil, fmt.Errorf("stealth_diff: unmarshal diff: %w", err)
		}
	}
	if diff.URLAfter != "" {
		d.SetTabURL(tabID, diff.URLAfter)
	}
	if diff.Effect == "" {
		if diff.DOM.Mutated || diff.URLChanged || len(diff.Network) > 0 || diff.FocusChanged {
			diff.Effect = "changed"
		} else {
			diff.Effect = "no_observable_change"
		}
	}

	out := protocol.InteractResult{
		OK:   true,
		Op:   args.Op,
		Mode: protocol.ModeStealth,
		Diff: diff,
	}
	b, err := json.Marshal(out)
	if err != nil {
		return nil, fmt.Errorf("stealth_interact: marshal result: %w", err)
	}
	return &protocol.CallToolResult{
		Content: []protocol.TextContent{{Type: "text", Text: string(b)}},
	}, nil
}

func (d *Dispatcher) browserEvalJS(ctx context.Context, rawArgs json.RawMessage) (*protocol.CallToolResult, error) {
	var args protocol.EvalJSArgs
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return nil, fmt.Errorf("browser_eval_js: bad args: %w", err)
	}
	tabURL := d.getCachedTabURL(args.TabID)
	if g := d.Guard(); g != nil {
		if cerr := g.CheckCircuit(tabURL, args.TabID); cerr != nil {
			return domainErrObjResult(cerr), nil
		}
		if berr := g.CheckAndConsumeBudget(tabURL, 1); berr != nil {
			return domainErrObjResult(berr), nil
		}
	}
	tabID := args.TabID
	resp, err := d.sendToExtension(ctx, protocol.ActionEvalJS, &tabID, args, protocol.DefaultTimeoutMs)
	if err != nil {
		return nil, err
	}
	return resultFromResp(resp)
}

func (d *Dispatcher) browserNetwork(ctx context.Context, rawArgs json.RawMessage) (*protocol.CallToolResult, error) {
	var args protocol.NetworkArgs
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return nil, fmt.Errorf("browser_network: bad args: %w", err)
	}
	tabID := args.TabID
	resp, err := d.sendToExtension(ctx, protocol.ActionNetwork, &tabID, args, protocol.DefaultTimeoutMs)
	if err != nil {
		return nil, err
	}
	if resp.OK && args.Action == protocol.NetworkActionList && len(resp.Payload) > 0 {
		var list protocol.NetworkListResult
		if err := json.Unmarshal(resp.Payload, &list); err == nil {
			if g := d.Guard(); g != nil && len(list.Requests) > 0 {
				g.ObserveNetworkEntries(tabID, list.Requests)
			}
		}
	}
	return resultFromResp(resp)
}

func (d *Dispatcher) browserUpload(ctx context.Context, rawArgs json.RawMessage) (*protocol.CallToolResult, error) {
	var args protocol.UploadArgs
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return nil, fmt.Errorf("browser_upload: bad args: %w", err)
	}

	tabURL := d.getCachedTabURL(args.TabID)
	if g := d.Guard(); g != nil {
		if cerr := g.CheckCircuit(tabURL, args.TabID); cerr != nil {
			return domainErrObjResult(cerr), nil
		}
		if perr := g.ValidateUploadPaths(args.FilePaths); perr != nil {
			return domainErrObjResult(perr), nil
		}
	}

	tabID := args.TabID
	resp, err := d.sendToExtension(ctx, protocol.ActionUpload, &tabID, args, protocol.DefaultTimeoutMs)
	if err != nil {
		return nil, err
	}
	return resultFromResp(resp)
}

func (d *Dispatcher) browserTabs(ctx context.Context, rawArgs json.RawMessage) (*protocol.CallToolResult, error) {
	var args protocol.TabsArgs
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return nil, fmt.Errorf("browser_tabs: bad args: %w", err)
	}

	resp, err := d.sendToExtension(ctx, protocol.ActionTabs, nil, args, protocol.DefaultTimeoutMs)
	if err != nil {
		return nil, err
	}
	if resp.OK && len(resp.Payload) > 0 {
		var tr protocol.TabsResult
		if err := json.Unmarshal(resp.Payload, &tr); err == nil {
			switch args.Action {
			case protocol.TabsActionList, protocol.TabsActionListAuthorized:
				for _, t := range tr.Tabs {
					if t.URL != "" {
						d.SetTabURL(t.TabID, t.URL)
					}
				}
			case protocol.TabsActionOpen, protocol.TabsActionNavigate:
				if tr.Tab != nil {
					u := tr.Tab.URL
					if u == "" {
						u = args.URL
					}
					d.SetTabURL(tr.Tab.TabID, u)
				}
			case protocol.TabsActionClose:
				if args.TabID != nil {
					d.deleteCachedTabURL(*args.TabID)
				}
			}
		}
	}
	return resultFromResp(resp)
}

func (d *Dispatcher) browserHandover(ctx context.Context, rawArgs json.RawMessage) (*protocol.CallToolResult, error) {
	var args protocol.HandoverArgs
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return nil, fmt.Errorf("browser_handover: bad args: %w", err)
	}

	tabID := args.TabID
	dp := d.getDataPlane()
	if dp == nil {
		// Fallback when operating without a DataPlane coordinator.
		resp, err := d.sendToExtension(ctx, protocol.ActionHandover, &tabID, args, 0)
		if err != nil {
			return nil, err
		}
		if resp.OK {
			if g := d.Guard(); g != nil {
				g.ResetCircuit(d.getCachedTabURL(tabID), tabID)
			}
		}
		return resultFromResp(resp)
	}

	handoverID := nextHandoverID()
	dp.RegisterHandover(handoverID)

	cmdPayload := protocol.HandoverCommandPayload{
		HandoverID: handoverID,
		TabID:      args.TabID,
		Reason:     args.Reason,
	}
	resp, err := d.sendToExtension(ctx, protocol.ActionHandover, &tabID, cmdPayload, 0)
	if err != nil {
		dp.UnregisterHandover(handoverID)
		return nil, err
	}
	if !resp.OK {
		dp.UnregisterHandover(handoverID)
		return resultFromResp(resp)
	}

	hc, waitErr := dp.WaitHandover(ctx, handoverID)
	if waitErr != nil {
		return nil, waitErr
	}
	if !hc.Resumed {
		return &protocol.CallToolResult{
			Content: []protocol.TextContent{{
				Type: "text",
				Text: fmt.Sprintf("%s: handover %s canceled", protocol.ErrHandoverCanceled, handoverID),
			}},
			IsError: true,
		}, nil
	}

	// User successfully resolved the challenge / approved action -> reset risk circuit breaker.
	if g := d.Guard(); g != nil {
		g.ResetCircuit(d.getCachedTabURL(tabID), tabID)
	}

	res := protocol.HandoverResult{
		Status:     protocol.HandoverStatusCompleted,
		HandoverID: handoverID,
		TabID:      args.TabID,
		Note:       hc.Note,
	}
	b, merr := json.Marshal(res)
	if merr != nil {
		return nil, fmt.Errorf("browser_handover: marshal result: %w", merr)
	}
	return &protocol.CallToolResult{
		Content: []protocol.TextContent{{Type: "text", Text: string(b)}},
	}, nil
}

func (d *Dispatcher) browserScanVirtualList(ctx context.Context, rawArgs json.RawMessage) (*protocol.CallToolResult, error) {
	var args protocol.ScanVirtualListArgs
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return nil, fmt.Errorf("browser_scan_virtual_list: bad args: %w", err)
	}
	if args.MaxScreens <= 0 {
		args.MaxScreens = 5
	}
	if args.MaxScreens > 20 {
		args.MaxScreens = 20
	}
	if args.StepRatio <= 0 {
		args.StepRatio = 0.75
	}

	effectiveMode, tabURL := d.resolveModeAndURL(ctx, args.Mode, args.TabID, false)
	if g := d.Guard(); g != nil {
		if cerr := g.CheckCircuit(tabURL, args.TabID); cerr != nil {
			return domainErrObjResult(cerr), nil
		}
		if berr := g.CheckAndConsumeBudget(tabURL, args.MaxScreens); berr != nil {
			return domainErrObjResult(berr), nil
		}
	}
	args.Mode = effectiveMode

	mcp.ReportProgress(ctx, 0, float64(args.MaxScreens), "scanning virtual list")
	tabID := args.TabID
	timeoutMs := protocol.DefaultTimeoutMs + args.MaxScreens*2500
	resp, err := d.sendToExtension(ctx, protocol.ActionScanVirtualList, &tabID, args, timeoutMs)
	if err != nil {
		return nil, err
	}
	if resp.OK {
		mcp.ReportProgress(ctx, float64(args.MaxScreens), float64(args.MaxScreens), "virtual list scan complete")
	}
	return resultFromResp(resp)
}

func (d *Dispatcher) browserExtractContent(ctx context.Context, rawArgs json.RawMessage) (*protocol.CallToolResult, error) {
	var args protocol.ExtractContentArgs
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return nil, fmt.Errorf("browser_extract_content: bad args: %w", err)
	}
	tabURL := d.getCachedTabURL(args.TabID)
	if g := d.Guard(); g != nil {
		if cerr := g.CheckCircuit(tabURL, args.TabID); cerr != nil {
			return domainErrObjResult(cerr), nil
		}
	}
	tabID := args.TabID
	resp, err := d.sendToExtension(ctx, protocol.ActionExtractContent, &tabID, args, protocol.DefaultTimeoutMs)
	if err != nil {
		return nil, err
	}
	return resultFromResp(resp)
}

// --- helpers ---

func (d *Dispatcher) sendToExtension(ctx context.Context, action string, tabID *int, payload any, timeoutMs int) (*protocol.NativeResponse, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("marshal payload for %s: %w", action, err)
	}

	req := &protocol.NativeRequest{
		Type:      protocol.FrameTypeReq,
		ReqID:     nextReqID(),
		Action:    action,
		TabID:     tabID,
		Payload:   raw,
		TimeoutMs: timeoutMs,
	}

	return d.host.SendRequest(ctx, req)
}

func resultFromResp(resp *protocol.NativeResponse) (*protocol.CallToolResult, error) {
	if !resp.OK {
		msg := "extension returned error"
		if resp.Error != nil {
			msg = resp.Error.FormatForLLM()
		}
		return &protocol.CallToolResult{
			Content: []protocol.TextContent{{Type: "text", Text: msg}},
			IsError: true,
		}, nil
	}

	text := string(resp.Payload)
	if text == "" || text == "null" {
		text = "{}"
	}
	return &protocol.CallToolResult{
		Content: []protocol.TextContent{{Type: "text", Text: text}},
	}, nil
}

func domainErrObjResult(err *protocol.DomainError) *protocol.CallToolResult {
	return &protocol.CallToolResult{
		Content: []protocol.TextContent{{Type: "text", Text: err.FormatForLLM()}},
		IsError: true,
	}
}

func domainErrorResult(code, message string) *protocol.CallToolResult {
	return domainErrObjResult(protocol.NewDomainError(code, message))
}

func osInputErrorResult(message string) *protocol.CallToolResult {
	return domainErrorResult(protocol.ErrOSInputFailed, message)
}
