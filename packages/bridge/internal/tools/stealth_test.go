package tools_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workbuddy/wb-bridge/internal/native"
	"github.com/workbuddy/wb-bridge/internal/osinput"
	"github.com/workbuddy/wb-bridge/internal/policy"
	"github.com/workbuddy/wb-bridge/internal/protocol"
	"github.com/workbuddy/wb-bridge/internal/tools"
)

type mockOSInput struct {
	mu      sync.Mutex
	calls   []string
	failErr error
}

func (m *mockOSInput) record(c string) {
	m.mu.Lock()
	m.calls = append(m.calls, c)
	m.mu.Unlock()
}

func (m *mockOSInput) MoveAndClick(_ context.Context, x, y int, _ osinput.MouseButton) error {
	m.record("click")
	return m.failErr
}

func (m *mockOSInput) Move(_ context.Context, x, y int) error {
	m.record("move")
	return m.failErr
}

func (m *mockOSInput) Drag(_ context.Context, fromX, fromY, toX, toY int) error {
	m.record("drag")
	return m.failErr
}

func (m *mockOSInput) Scroll(_ context.Context, x, y int, deltaX, deltaY float64) error {
	m.record("scroll")
	return m.failErr
}

func (m *mockOSInput) TypeText(_ context.Context, text string) error {
	m.record("type:" + text)
	return m.failErr
}

func (m *mockOSInput) PressKey(_ context.Context, key string, modifiers []string) error {
	m.record("key:" + key)
	return m.failErr
}

func (m *mockOSInput) ViewportToPhysical(metrics osinput.ScreenMetrics, vpX, vpY float64) (int, int, error) {
	lx, ly := osinput.ViewportToLogicalScreen(metrics, vpX, vpY)
	dpr := metrics.DevicePixelRatio
	if dpr <= 0 {
		dpr = 1.0
	}
	return int(lx * dpr), int(ly * dpr), nil
}

func (m *mockOSInput) CurrentCursorPos() (int, int, error) { return 0, 0, nil }

func TestPhase2DualModeRoutingAndStealthInteract(t *testing.T) {
	host := native.New(nil)
	bridgeConn, extConn := newPipePair()
	if err := host.AttachConn(bridgeConn); err != nil {
		_ = extConn.Close()
		t.Fatalf("AttachConn: %v", err)
	}
	defer func() {
		_ = extConn.Close()
		shutCtx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = host.Shutdown(shutCtx)
	}()

	disp := tools.New(host)
	disp.SetRouter(policy.New(policy.Config{DisableThrottle: true}))
	mockOS := &mockOSInput{}
	disp.SetOSInput(mockOS)

	var seenMu sync.Mutex
	var seenActions []string
	var snapModes []string

	// Mock extension handling tabs, snapshot, stealth_resolve, stealth_diff
	go func() {
		for {
			raw, rerr := native.ReadFrame(extConn, protocol.MaxNativeHostToExtBytes)
			if rerr != nil {
				return
			}
			msg, _ := protocol.UnmarshalNativeMessage(raw)
			req := msg.(*protocol.NativeRequest)

			seenMu.Lock()
			seenActions = append(seenActions, req.Action)
			seenMu.Unlock()

			var payload []byte
			switch req.Action {
			case protocol.ActionTabs:
				var tArgs protocol.TabsArgs
				_ = json.Unmarshal(req.Payload, &tArgs)
				if tArgs.Action == protocol.TabsActionOpen {
					// Simulate Chrome returning empty URL before navigation commits.
					payload, _ = json.Marshal(protocol.TabsResult{
						Tab: &protocol.TabInfo{TabID: 10, URL: "", Title: "", Active: true},
					})
				} else {
					payload, _ = json.Marshal(protocol.TabsResult{
						Tabs: []protocol.TabInfo{
							{TabID: 10, URL: "", Title: "", Active: true},
							{TabID: 20, URL: "https://example.com", Title: "Example", Active: false},
						},
					})
				}
			case protocol.ActionSnapshot:
				var sArgs protocol.SnapshotArgs
				_ = json.Unmarshal(req.Payload, &sArgs)
				seenMu.Lock()
				snapModes = append(snapModes, sArgs.Mode)
				seenMu.Unlock()
				url := "https://www.zhipin.com/web/geek/job"
				if sArgs.TabID == 20 {
					url = "https://example.com"
				}
				payload, _ = json.Marshal(protocol.SnapshotResult{
					URL:      url,
					Title:    "Page",
					Elements: "[1] input \"搜索\"",
					Network:  []protocol.NetworkEntry{},
					Mode:     sArgs.Mode,
				})
			case protocol.ActionStealthResolve:
				payload, _ = json.Marshal(protocol.StealthResolveResult{
					Rect:       &protocol.TargetRect{X: 100, Y: 200, Width: 200, Height: 40},
					TargetRect: &protocol.TargetRect{X: 400, Y: 200, Width: 50, Height: 40},
					Metrics: protocol.ScreenMetrics{
						ScreenX: 0, ScreenY: 0,
						OuterWidth: 1280, OuterHeight: 800,
						InnerWidth: 1280, InnerHeight: 720,
						DevicePixelRatio: 1.5,
					},
					URL:    "https://www.zhipin.com/web/geek/job",
					DiffID: "d1",
				})
			case protocol.ActionStealthDiff:
				payload, _ = json.Marshal(protocol.ActionDiff{
					DOM:        protocol.DOMDiff{Mutated: true, Added: 1, Summary: "+1 node"},
					Network:    []protocol.NetworkEntry{},
					URLBefore:  "https://www.zhipin.com/web/geek/job",
					URLAfter:   "https://www.zhipin.com/web/geek/job",
					Stabilized: true,
				})
			}

			respRaw, _ := protocol.MarshalNativeMessage(&protocol.NativeResponse{
				ReqID:   req.ReqID,
				OK:      true,
				Payload: payload,
			})
			_ = native.WriteFrame(extConn, respRaw, native.MaxNativeExtToHostBytes)
		}
	}()

	ctx := context.Background()

	// 1. Open zhipin.com tab (returns empty URL initially, cached from args.URL)
	res, err := disp.Call(ctx, protocol.ToolBrowserTabs, json.RawMessage(`{"action":"open","url":"https://www.zhipin.com/web/geek/job"}`))
	if err != nil || res.IsError {
		t.Fatalf("tabs open failed: res=%+v err=%v", res, err)
	}

	// 2. Snapshot tab 10 (auto) -> must route to stealth!
	res, err = disp.Call(ctx, protocol.ToolBrowserSnapshot, json.RawMessage(`{"tabId":10}`))
	if err != nil || res.IsError {
		t.Fatalf("stealth snapshot failed: res=%+v err=%v", res, err)
	}

	// 3. Snapshot tab 20 (example.com, auto) -> must route to turbo!
	res, err = disp.Call(ctx, protocol.ToolBrowserSnapshot, json.RawMessage(`{"tabId":20}`))
	if err != nil || res.IsError {
		t.Fatalf("turbo snapshot failed: res=%+v err=%v", res, err)
	}

	seenMu.Lock()
	if len(snapModes) != 2 || snapModes[0] != protocol.ModeStealth || snapModes[1] != protocol.ModeTurbo {
		t.Fatalf("unexpected snapshot modes: %v", snapModes)
	}
	seenMu.Unlock()

	// 4. Stealth interact: type CJK on tab 10 -> must use stealth_resolve + osinput(click+type) + stealth_diff, NEVER ActionInteract
	res, err = disp.Call(ctx, protocol.ToolBrowserInteract, json.RawMessage(`{"tabId":10,"op":"type","elementId":1,"text":"前端架构师"}`))
	if err != nil || res.IsError {
		t.Fatalf("stealth type failed: res=%+v err=%v", res, err)
	}
	var iRes protocol.InteractResult
	if err := json.Unmarshal([]byte(res.Content[0].Text), &iRes); err != nil {
		t.Fatalf("unmarshal InteractResult: %v", err)
	}
	if !iRes.OK || iRes.Mode != protocol.ModeStealth || !iRes.Diff.DOM.Mutated {
		t.Fatalf("unexpected stealth InteractResult: %+v", iRes)
	}

	// Verify mockOS received click + type:前端架构师
	mockOS.mu.Lock()
	calls := append([]string(nil), mockOS.calls...)
	mockOS.mu.Unlock()
	if len(calls) != 2 || calls[0] != "click" || calls[1] != "type:前端架构师" {
		t.Fatalf("unexpected OS input calls: %v", calls)
	}

	// Verify ActionInteract was NEVER sent to extension for tab 10
	seenMu.Lock()
	for _, a := range seenActions {
		if a == protocol.ActionInteract {
			t.Fatalf("ActionInteract must not be sent in stealth mode; seen=%v", seenActions)
		}
	}
	seenMu.Unlock()

	// 5. OS input failure returns ERR_OS_INPUT_FAILED
	mockOS.failErr = errors.New("SendInput blocked")
	res, err = disp.Call(ctx, protocol.ToolBrowserInteract, json.RawMessage(`{"tabId":10,"op":"click","elementId":1}`))
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !res.IsError || !strings.Contains(res.Content[0].Text, protocol.ErrOSInputFailed) {
		t.Fatalf("expected ERR_OS_INPUT_FAILED, got %+v", res)
	}
}
