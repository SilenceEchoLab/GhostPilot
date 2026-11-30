package mcp_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/workbuddy/wb-bridge/internal/mcp"
	"github.com/workbuddy/wb-bridge/internal/protocol"
)

func TestHTTPServerStreamableMCPAndHealth(t *testing.T) {
	disp := &stubResourceDispatcher{
		stubDispatcher: stubDispatcher{
			defs: []protocol.ToolDefinition{
				{Name: protocol.ToolBrowserTabs, Description: "tabs", InputSchema: map[string]any{"type": "object"}},
			},
			fn: func(ctx context.Context, name string, rawArgs json.RawMessage) (*protocol.CallToolResult, error) {
				return &protocol.CallToolResult{
					Content: []protocol.TextContent{{Type: "text", Text: `{"tabs":[{"tabId":1,"url":"https://example.com"}]}`}},
				}, nil
			},
		},
		resources: []protocol.ResourceDefinition{
			{URI: protocol.ResourceURICapabilities, Name: "Capabilities", MimeType: "application/json"},
		},
		readFn: func(ctx context.Context, uri string) (*protocol.ReadResourceResult, error) {
			return &protocol.ReadResourceResult{
				Contents: []protocol.ResourceContent{{URI: uri, MimeType: "application/json", Text: `{"incognitoAllowed":false}`}},
			}, nil
		},
	}

	core := mcp.NewWithIO(strings.NewReader(""), &bytes.Buffer{}, disp, nil)
	httpSrv, err := mcp.StartHTTPServer(core, mcp.HTTPServerOptions{
		Addr: "127.0.0.1:0",
		StatusProvider: func() map[string]any {
			return map[string]any{"extensionConnected": true}
		},
	})
	if err != nil {
		t.Fatalf("StartHTTPServer: %v", err)
	}
	defer httpSrv.Shutdown(context.Background())

	base := "http://" + httpSrv.Addr()

	// 1. GET /health
	hResp, err := http.Get(base + "/health")
	if err != nil {
		t.Fatalf("GET /health: %v", err)
	}
	var health map[string]any
	_ = json.NewDecoder(hResp.Body).Decode(&health)
	hResp.Body.Close()
	if health["ok"] != true || health["extensionConnected"] != true {
		t.Fatalf("unexpected /health: %+v", health)
	}

	// 2. POST /mcp initialize -> returns Mcp-Session-Id
	resp, err := http.Post(base+"/mcp", "application/json", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}`))
	if err != nil {
		t.Fatalf("POST /mcp initialize: %v", err)
	}
	sid := resp.Header.Get(mcp.HeaderMCPSessionID)
	var initBody map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&initBody)
	resp.Body.Close()
	if sid == "" || initBody["result"] == nil {
		t.Fatalf("expected Mcp-Session-Id and result, got sid=%q body=%+v", sid, initBody)
	}

	// 3. POST /mcp notification -> 202 Accepted
	nReq, _ := http.NewRequest(http.MethodPost, base+"/mcp", strings.NewReader(`{"jsonrpc":"2.0","method":"notifications/initialized"}`))
	nReq.Header.Set("Content-Type", "application/json")
	nReq.Header.Set(mcp.HeaderMCPSessionID, sid)
	nResp, err := http.DefaultClient.Do(nReq)
	if err != nil {
		t.Fatalf("POST notification: %v", err)
	}
	nResp.Body.Close()
	if nResp.StatusCode != http.StatusAccepted {
		t.Fatalf("notification status = %d, want 202", nResp.StatusCode)
	}

	// 4. POST /mcp tools/call -> returns tool result
	cReq, _ := http.NewRequest(http.MethodPost, base+"/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"browser_tabs","arguments":{"action":"list"}}}`))
	cReq.Header.Set("Content-Type", "application/json")
	cReq.Header.Set(mcp.HeaderMCPSessionID, sid)
	cResp, err := http.DefaultClient.Do(cReq)
	if err != nil {
		t.Fatalf("POST tools/call: %v", err)
	}
	var callBody map[string]any
	_ = json.NewDecoder(cResp.Body).Decode(&callBody)
	cResp.Body.Close()
	rawCall, _ := json.Marshal(callBody)
	if !strings.Contains(string(rawCall), "https://example.com") {
		t.Fatalf("unexpected tools/call body: %s", rawCall)
	}

	// 5. Reject foreign Origin header (CSRF/DNS rebinding protection)
	badReq, _ := http.NewRequest(http.MethodPost, base+"/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":3,"method":"ping"}`))
	badReq.Header.Set("Origin", "https://evil.example.com")
	badResp, err := http.DefaultClient.Do(badReq)
	if err != nil {
		t.Fatalf("bad origin request: %v", err)
	}
	badResp.Body.Close()
	if badResp.StatusCode != http.StatusForbidden {
		t.Fatalf("foreign origin status = %d, want 403", badResp.StatusCode)
	}
}

func TestHTTPServerLegacySSETransport(t *testing.T) {
	disp := &stubDispatcher{
		fn: func(ctx context.Context, name string, rawArgs json.RawMessage) (*protocol.CallToolResult, error) {
			return &protocol.CallToolResult{
				Content: []protocol.TextContent{{Type: "text", Text: `{"pong":true}`}},
			}, nil
		},
	}
	core := mcp.NewWithIO(strings.NewReader(""), &bytes.Buffer{}, disp, nil)
	httpSrv, err := mcp.StartHTTPServer(core, mcp.HTTPServerOptions{Addr: "127.0.0.1:0"})
	if err != nil {
		t.Fatalf("StartHTTPServer: %v", err)
	}
	defer httpSrv.Shutdown(context.Background())

	base := "http://" + httpSrv.Addr()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	sseReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, base+"/sse", nil)
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatalf("GET /sse: %v", err)
	}
	defer sseResp.Body.Close()

	scanner := bufio.NewScanner(sseResp.Body)
	var endpoint string
	for scanner.Scan() {
		line := scanner.Text()
		if strings.HasPrefix(line, "data: /messages?sessionId=") {
			endpoint = strings.TrimPrefix(line, "data: ")
			break
		}
	}
	if endpoint == "" {
		t.Fatal("did not receive endpoint event on /sse")
	}

	postResp, err := http.Post(base+endpoint, "application/json", strings.NewReader(`{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"test","arguments":{}}}`))
	if err != nil {
		t.Fatalf("POST %s: %v", endpoint, err)
	}
	postResp.Body.Close()
	if postResp.StatusCode != http.StatusAccepted {
		t.Fatalf("POST /messages status = %d, want 202", postResp.StatusCode)
	}

	var gotMessage string
	for scanner.Scan() {
		line := scanner.Text()
		if strings.HasPrefix(line, "data: {") {
			gotMessage = strings.TrimPrefix(line, "data: ")
			break
		}
	}
	var parsed protocol.Response
	if err := json.Unmarshal([]byte(gotMessage), &parsed); err != nil {
		t.Fatalf("unmarshal SSE response %q: %v", gotMessage, err)
	}
	rawResult, _ := json.Marshal(parsed.Result)
	if !strings.Contains(string(rawResult), `pong`) || !strings.Contains(string(rawResult), `true`) {
		t.Fatalf("expected tool response over SSE, got %q", gotMessage)
	}
}
