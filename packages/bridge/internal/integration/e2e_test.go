// End-to-end integration tests: simulates a Harness process communicating with
// wb-bridge over MCP stdio, dispatching across local IPC + Native Host relay
// to a mock extension, and using the local HTTP Data Plane.
package integration_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workbuddy/wb-bridge/internal/dataplane"
	"github.com/workbuddy/wb-bridge/internal/mcp"
	"github.com/workbuddy/wb-bridge/internal/native"
	"github.com/workbuddy/wb-bridge/internal/protocol"
	"github.com/workbuddy/wb-bridge/internal/tools"
)

type pipeRWC struct {
	r         *io.PipeReader
	w         *io.PipeWriter
	closeOnce sync.Once
}

func newPipeRWC(r *io.PipeReader, w *io.PipeWriter) *pipeRWC {
	return &pipeRWC{r: r, w: w}
}

func (p *pipeRWC) Read(b []byte) (int, error)  { return p.r.Read(b) }
func (p *pipeRWC) Write(b []byte) (int, error) { return p.w.Write(b) }
func (p *pipeRWC) Close() error {
	p.closeOnce.Do(func() {
		_ = p.r.Close()
		_ = p.w.Close()
	})
	return nil
}

// extensionStub simulates the Chrome extension's Native Messaging side.
type extensionStub struct {
	in          io.Reader
	out         io.Writer
	outMu       sync.Mutex
	dp          *dataplane.Server
	dpCfgCh     chan protocol.NativeDataPlaneConfig
	detachCh    chan struct{}
	offloadSnap bool
}

func newExtensionStub(r io.Reader, w io.Writer, dp *dataplane.Server) *extensionStub {
	return &extensionStub{
		in:       r,
		out:      w,
		dp:       dp,
		dpCfgCh:  make(chan protocol.NativeDataPlaneConfig, 1),
		detachCh: make(chan struct{}, 1),
	}
}

func (e *extensionStub) run(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		default:
		}

		raw, err := native.ReadFrame(e.in, protocol.MaxNativeHostToExtBytes)
		if err != nil {
			return
		}

		msg, err := protocol.UnmarshalNativeMessage(raw)
		if err != nil {
			continue
		}

		switch m := msg.(type) {
		case *protocol.NativePing:
			pongRaw, _ := protocol.MarshalNativeMessage(&protocol.NativePong{})
			_ = e.writeRaw(pongRaw)
		case *protocol.NativeDataPlaneConfig:
			select {
			case e.dpCfgCh <- *m:
			default:
			}
		case *protocol.NativeControl:
			if m.Action == protocol.ControlDetachAll {
				select {
				case e.detachCh <- struct{}{}:
				default:
				}
			}
		case *protocol.NativeRequest:
			e.handleReq(m)
		}
	}
}

func (e *extensionStub) handleReq(req *protocol.NativeRequest) {
	var ok = true
	var payload any
	var domErr *protocol.DomainError

	switch req.Action {
	case protocol.ActionSnapshot:
		if e.offloadSnap && e.dp != nil {
			largePNG := bytes.Repeat([]byte{0x89, 0x50, 0x4E, 0x47}, 140000) // ~560KB > 512KB
			upID := e.uploadToDataPlane(req.ReqID, largePNG)
			payload = protocol.SnapshotResult{
				URL:      "https://example.com",
				Title:    "Example Domain",
				Elements: "[Tab 1] Example Domain (https://example.com)\n[1] button \"Click me\"",
				Network:  []protocol.NetworkEntry{},
				UploadID: upID,
			}
		} else {
			payload = protocol.SnapshotResult{
				URL:      "https://example.com",
				Title:    "Example Domain",
				Elements: "[Tab 1] Example Domain (https://example.com)\n[1] button \"Click me\"",
				Network:  []protocol.NetworkEntry{},
			}
		}
	case protocol.ActionInteract:
		payload = protocol.InteractResult{
			OK: true,
			Op: "click",
			Diff: protocol.ActionDiff{
				DOM:        protocol.DOMDiff{Summary: "stable"},
				Network:    []protocol.NetworkEntry{},
				URLBefore:  "https://example.com",
				URLAfter:   "https://example.com",
				Stabilized: true,
			},
		}
	case protocol.ActionEvalJS:
		payload = protocol.EvalJSResult{Result: "hello", Type: "string"}
	case protocol.ActionNetwork:
		payload = protocol.NewNetworkListResult(nil)
	case protocol.ActionUpload:
		payload = protocol.UploadResult{OK: true, Count: 1}
	case protocol.ActionTabs:
		payload = protocol.TabsResult{Tabs: []protocol.TabInfo{}}
	case protocol.ActionHandover:
		if e.dp != nil {
			var cmd protocol.HandoverCommandPayload
			_ = json.Unmarshal(req.Payload, &cmd)
			payload = map[string]any{"accepted": true}
			go e.completeHandoverHTTP(cmd.HandoverID)
		} else {
			payload = protocol.HandoverResult{
				Status:     protocol.HandoverStatusCompleted,
				HandoverID: "ho-direct",
				TabID:      1,
			}
		}
	default:
		ok = false
		domErr = protocol.NewDomainError(protocol.ErrNotFound, "unknown action")
	}

	var rawPayload json.RawMessage
	if payload != nil {
		rawPayload, _ = json.Marshal(payload)
	}
	respBytes, _ := protocol.MarshalNativeMessage(&protocol.NativeResponse{
		ReqID:   req.ReqID,
		OK:      ok,
		Payload: rawPayload,
		Error:   domErr,
	})
	_ = e.writeRaw(respBytes)
}

func (e *extensionStub) uploadToDataPlane(reqID string, data []byte) string {
	body, _ := json.Marshal(protocol.UploadRequest{
		ReqID: reqID,
		Data:  base64.StdEncoding.EncodeToString(data),
	})
	endpoint := fmt.Sprintf("http://127.0.0.1:%d%s", e.dp.Port(), protocol.DataPlaneRouteUpload)
	httpReq, _ := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(body))
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+e.dp.Token())
	resp, err := http.DefaultClient.Do(httpReq)
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	var upResp protocol.UploadResponse
	_ = json.NewDecoder(resp.Body).Decode(&upResp)
	return upResp.UploadID
}

func (e *extensionStub) completeHandoverHTTP(handoverID string) {
	body, _ := json.Marshal(protocol.HandoverCompleteRequest{
		HandoverID: handoverID,
		Resumed:    true,
		Note:       "done via ipc",
	})
	endpoint := fmt.Sprintf("http://127.0.0.1:%d%s", e.dp.Port(), protocol.DataPlaneRouteHandoverComplete)
	httpReq, _ := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(body))
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+e.dp.Token())
	resp, err := http.DefaultClient.Do(httpReq)
	if err == nil {
		resp.Body.Close()
	}
}

func (e *extensionStub) writeRaw(raw []byte) error {
	e.outMu.Lock()
	defer e.outMu.Unlock()
	return native.WriteFrame(e.out, raw, native.MaxNativeExtToHostBytes)
}

// --- helpers ---

func mcpRequest(id any, method string, params any) []byte {
	req := map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  method,
	}
	if params != nil {
		req["params"] = params
	}
	b, _ := json.Marshal(req)
	return append(b, '\n')
}

func readMCPResponse(t *testing.T, scanner *bufio.Scanner) map[string]any {
	t.Helper()
	if !scanner.Scan() {
		t.Fatalf("expected MCP response, got EOF (err=%v)", scanner.Err())
	}
	var resp map[string]any
	if err := json.Unmarshal(scanner.Bytes(), &resp); err != nil {
		t.Fatalf("parse MCP response: %v\nraw: %s", err, scanner.Text())
	}
	return resp
}

// --- tests ---

func TestMCPIntegration(t *testing.T) {
	harnessToMCP_r, harnessToMCP_w := io.Pipe()
	mcpToHarness_r, mcpToHarness_w := io.Pipe()

	bridgeToExt_r, bridgeToExt_w := io.Pipe()
	extToBridge_r, extToBridge_w := io.Pipe()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	host := native.New(nil)
	if err := host.AttachConn(newPipeRWC(extToBridge_r, bridgeToExt_w)); err != nil {
		t.Fatalf("AttachConn: %v", err)
	}
	defer host.Shutdown(context.Background())

	extStub := newExtensionStub(bridgeToExt_r, extToBridge_w, nil)
	go extStub.run(ctx)

	dispatcher := tools.New(host)
	server := mcp.NewWithIO(harnessToMCP_r, mcpToHarness_w, dispatcher, nil)
	go func() {
		_ = server.Run(ctx)
	}()

	scanner := bufio.NewScanner(mcpToHarness_r)
	scanner.Buffer(make([]byte, 2<<20), 4<<20)

	write := func(data []byte) {
		t.Helper()
		if _, err := harnessToMCP_w.Write(data); err != nil {
			t.Fatalf("write to MCP: %v", err)
		}
	}

	// 1. initialize
	write(mcpRequest(1, "initialize", map[string]any{
		"protocolVersion": "2024-11-05",
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]any{"name": "test-harness", "version": "0.1.0"},
	}))
	initResp := readMCPResponse(t, scanner)
	if _, ok := initResp["result"]; !ok {
		t.Fatalf("expected result in initialize response, got: %v", initResp)
	}

	// 2. tools/list (all 19)
	write(mcpRequest(2, "tools/list", nil))
	listResp := readMCPResponse(t, scanner)
	result := listResp["result"].(map[string]any)
	toolsList := result["tools"].([]any)
	if len(toolsList) != 19 {
		t.Fatalf("expected 19 tools, got %d", len(toolsList))
	}

	// 3..9: call all 7 tools
	toolCalls := []struct {
		id   int
		name string
		args map[string]any
	}{
		{3, protocol.ToolBrowserSnapshot, map[string]any{"tabId": 1}},
		{4, protocol.ToolBrowserInteract, map[string]any{"tabId": 1, "op": "click", "elementId": 1}},
		{5, protocol.ToolBrowserEvalJS, map[string]any{"tabId": 1, "expression": "document.title"}},
		{6, protocol.ToolBrowserNetwork, map[string]any{"tabId": 1, "action": "list"}},
		{7, protocol.ToolBrowserUpload, map[string]any{"tabId": 1, "elementId": 1, "filePaths": []string{"/tmp/test.txt"}}},
		{8, protocol.ToolBrowserTabs, map[string]any{"action": "list"}},
		{9, protocol.ToolBrowserHandover, map[string]any{"tabId": 1, "reason": "manual check"}},
	}

	for _, tc := range toolCalls {
		write(mcpRequest(tc.id, "tools/call", map[string]any{
			"name":      tc.name,
			"arguments": tc.args,
		}))
		resp := readMCPResponse(t, scanner)
		if resp["error"] != nil {
			t.Fatalf("%s error: %v", tc.name, resp["error"])
		}
		resMap := resp["result"].(map[string]any)
		if isErr, _ := resMap["isError"].(bool); isErr {
			t.Fatalf("%s returned isError=true: %v", tc.name, resMap)
		}
	}

	_ = harnessToMCP_w.Close()
	_ = mcpToHarness_r.Close()
}

func TestDualModeIPCAndRelay(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	dp, err := dataplane.New(nil)
	if err != nil {
		t.Fatalf("dataplane.New: %v", err)
	}
	defer dp.Shutdown(context.Background())

	var ipcPath string
	if runtime.GOOS == "windows" {
		ipcPath = fmt.Sprintf(`\\.\pipe\wb-bridge-it-%d`, time.Now().UnixNano())
	} else {
		ipcPath = filepath.Join(t.TempDir(), "wb-bridge-it.sock")
	}

	ln, err := native.ListenIPC(ipcPath)
	if err != nil {
		t.Fatalf("ListenIPC: %v", err)
	}

	host := native.New(nil)
	serveDone := make(chan error, 1)
	go func() {
		serveDone <- host.ServeIPC(ctx, ln, dp.Port(), dp.Token())
	}()

	// Relay <-> mock extension pipes
	extToRelay_r, extToRelay_w := io.Pipe()
	relayToExt_r, relayToExt_w := io.Pipe()

	relayDone := make(chan error, 1)
	go func() {
		relayDone <- native.RunRelay(ctx, extToRelay_r, relayToExt_w, ipcPath)
	}()

	extStub := newExtensionStub(relayToExt_r, extToRelay_w, dp)
	extStub.offloadSnap = true
	go extStub.run(ctx)

	// 1. Verify dataplane_config arrives at mock extension
	select {
	case cfg := <-extStub.dpCfgCh:
		if cfg.Port != dp.Port() || cfg.Token != dp.Token() {
			t.Fatalf("dataplane_config mismatch: got %+v, want port=%d", cfg, dp.Port())
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for dataplane_config")
	}

	// 2. Verify ping -> pong and async event -> host.Events()
	pingBytes, _ := protocol.MarshalNativeMessage(&protocol.NativePing{})
	if err := extStub.writeRaw(pingBytes); err != nil {
		t.Fatalf("send ping: %v", err)
	}
	evtBytes, _ := protocol.MarshalNativeMessage(&protocol.NativeEvent{
		Event:   protocol.EventTabsChanged,
		Payload: json.RawMessage(`{"scopeMode":"all"}`),
	})
	if err := extStub.writeRaw(evtBytes); err != nil {
		t.Fatalf("send event: %v", err)
	}
	select {
	case evt := <-host.Events():
		if evt.Event != protocol.EventTabsChanged {
			t.Fatalf("unexpected event: %+v", evt)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for async event")
	}

	// 3. Wire MCP server with tools + dataplane
	harnessToMCP_r, harnessToMCP_w := io.Pipe()
	mcpToHarness_r, mcpToHarness_w := io.Pipe()

	dispatcher := tools.NewWithDataPlane(host, dp)
	server := mcp.NewWithIO(harnessToMCP_r, mcpToHarness_w, dispatcher, nil)
	mcpDone := make(chan error, 1)
	go func() {
		mcpDone <- server.Run(ctx)
	}()

	scanner := bufio.NewScanner(mcpToHarness_r)
	scanner.Buffer(make([]byte, 2<<20), 4<<20)

	// 4. browser_snapshot with >512KB HTTP Data Plane offload
	_, _ = harnessToMCP_w.Write(mcpRequest(1, "tools/call", map[string]any{
		"name":      protocol.ToolBrowserSnapshot,
		"arguments": map[string]any{"tabId": 1, "includeScreenshot": true},
	}))
	snapResp := readMCPResponse(t, scanner)
	if snapResp["error"] != nil {
		t.Fatalf("snapshot error: %v", snapResp["error"])
	}
	snapText := snapResp["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"].(string)
	var snapResult protocol.SnapshotResult
	if err := json.Unmarshal([]byte(snapText), &snapResult); err != nil {
		t.Fatalf("unmarshal snapshot: %v", err)
	}
	if snapResult.UploadID != "" || len(snapResult.Screenshot) < 500000 {
		t.Fatalf("expected resolved large screenshot and empty uploadId, got uploadId=%q screenshotLen=%d", snapResult.UploadID, len(snapResult.Screenshot))
	}

	// 5. browser_handover suspended & resumed via HTTP POST /ipc/handover_complete
	_, _ = harnessToMCP_w.Write(mcpRequest(2, "tools/call", map[string]any{
		"name":      protocol.ToolBrowserHandover,
		"arguments": map[string]any{"tabId": 1, "reason": "login"},
	}))
	hoResp := readMCPResponse(t, scanner)
	if hoResp["error"] != nil {
		t.Fatalf("handover error: %v", hoResp["error"])
	}
	hoText := hoResp["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"].(string)
	if !strings.Contains(hoText, `"status":"completed"`) || !strings.Contains(hoText, `"done via ipc"`) {
		t.Fatalf("unexpected handover result: %s", hoText)
	}

	// 6. Close MCP stdin -> server.Run exits -> host.Shutdown -> detach_all received -> RunRelay exits
	_ = harnessToMCP_w.Close()
	select {
	case err := <-mcpDone:
		if err != nil {
			t.Fatalf("server.Run error: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("server.Run did not exit on stdin EOF")
	}

	shutCtx, shutCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer shutCancel()
	if err := host.Shutdown(shutCtx); err != nil {
		t.Fatalf("host.Shutdown: %v", err)
	}

	select {
	case <-extStub.detachCh:
	case <-time.After(3 * time.Second):
		t.Fatal("extension stub did not receive detach_all on shutdown")
	}

	select {
	case rerr := <-relayDone:
		if rerr != nil {
			t.Fatalf("RunRelay error: %v", rerr)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("RunRelay did not exit after IPC close")
	}

	_ = extToRelay_w.Close()
	_ = relayToExt_r.Close()
	_ = mcpToHarness_r.Close()
}

// TestNativeFraming verifies 4-byte LE frame encode/decode roundtrip.
func TestNativeFraming(t *testing.T) {
	msg := map[string]any{
		"type":   "req",
		"reqId":  "test-123",
		"action": "snapshot",
	}

	var buf bytes.Buffer
	payload, _ := json.Marshal(msg)
	if err := native.WriteFrame(&buf, payload, protocol.MaxNativeHostToExtBytes); err != nil {
		t.Fatalf("WriteFrame: %v", err)
	}

	readBuf, err := native.ReadFrame(&buf, protocol.MaxNativeHostToExtBytes)
	if err != nil {
		t.Fatalf("ReadFrame: %v", err)
	}

	var decoded map[string]any
	if err := json.Unmarshal(readBuf, &decoded); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if decoded["reqId"] != "test-123" {
		t.Fatalf("expected reqId test-123, got %v", decoded["reqId"])
	}
}
