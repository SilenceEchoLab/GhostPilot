package mcp_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/workbuddy/wb-bridge/internal/mcp"
	"github.com/workbuddy/wb-bridge/internal/protocol"
)

type stubDispatcher struct {
	defs []protocol.ToolDefinition
	fn   func(ctx context.Context, name string, rawArgs json.RawMessage) (*protocol.CallToolResult, error)
}

func (s *stubDispatcher) Definitions() []protocol.ToolDefinition {
	return s.defs
}

func (s *stubDispatcher) Call(ctx context.Context, name string, rawArgs json.RawMessage) (*protocol.CallToolResult, error) {
	if s.fn == nil {
		return nil, protocol.NewRPCError(protocol.JSONRPCInvalidParams, "unknown tool: "+name)
	}
	return s.fn(ctx, name, rawArgs)
}

func runSingleExchange(t *testing.T, disp mcp.ToolDispatcher, lines ...string) []map[string]any {
	t.Helper()
	input := strings.Join(lines, "\n") + "\n"
	var out bytes.Buffer
	srv := mcp.NewWithIO(strings.NewReader(input), &out, disp, nil)
	if err := srv.Run(context.Background()); err != nil {
		t.Fatalf("Run failed: %v", err)
	}

	var resps []map[string]any
	scanner := bufio.NewScanner(&out)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(line), &m); err != nil {
			t.Fatalf("invalid json response line %q: %v", line, err)
		}
		resps = append(resps, m)
	}
	if err := scanner.Err(); err != nil {
		t.Fatalf("scan stdout: %v", err)
	}
	return resps
}

func TestInitializeAndNotifications(t *testing.T) {
	disp := &stubDispatcher{}
	resps := runSingleExchange(
		t,
		disp,
		``,
		`   `,
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","method":"initialized"}`,
		`{"jsonrpc":"2.0","method":"ping"}`,
		`{"jsonrpc":"2.0","id":2,"method":"ping"}`,
		`{"jsonrpc":"2.0","method":"unknown/notification"}`,
	)

	if len(resps) != 2 {
		t.Fatalf("expected 2 responses (initialize + id:2 ping), got %d: %#v", len(resps), resps)
	}

	// Responses may arrive concurrently; index by id.
	byID := map[int]map[string]any{}
	for _, r := range resps {
		idFloat, ok := r["id"].(float64)
		if !ok {
			t.Fatalf("expected numeric id, got %T (%v)", r["id"], r["id"])
		}
		byID[int(idFloat)] = r
	}

	initResp := byID[1]
	result, ok := initResp["result"].(map[string]any)
	if !ok {
		t.Fatalf("expected initialize result object, got %#v", initResp)
	}
	if result["protocolVersion"] != protocol.MCPProtocolVersion {
		t.Errorf("protocolVersion = %v, want %s", result["protocolVersion"], protocol.MCPProtocolVersion)
	}
	info := result["serverInfo"].(map[string]any)
	if info["name"] != protocol.MCPServerName {
		t.Errorf("serverInfo.name = %v, want %s", info["name"], protocol.MCPServerName)
	}
	caps := result["capabilities"].(map[string]any)
	if _, hasTools := caps["tools"]; !hasTools {
		t.Errorf("capabilities missing tools: %#v", caps)
	}

	pingResp := byID[2]
	if pingResp["error"] != nil {
		t.Errorf("unexpected ping error: %v", pingResp["error"])
	}
}

func TestInitializedWithIDRejected(t *testing.T) {
	disp := &stubDispatcher{}
	resps := runSingleExchange(t, disp, `{"jsonrpc":"2.0","id":9,"method":"notifications/initialized"}`)
	if len(resps) != 1 {
		t.Fatalf("expected 1 response, got %d", len(resps))
	}
	errObj := resps[0]["error"].(map[string]any)
	if int(errObj["code"].(float64)) != protocol.JSONRPCInvalidRequest {
		t.Fatalf("expected code %d, got %v", protocol.JSONRPCInvalidRequest, errObj["code"])
	}
}

func TestToolsListNonNilEmptySlice(t *testing.T) {
	disp := &stubDispatcher{defs: nil}
	input := `{"jsonrpc":"2.0","id":1,"method":"tools/list"}` + "\n"
	var out bytes.Buffer
	srv := mcp.NewWithIO(strings.NewReader(input), &out, disp, nil)
	if err := srv.Run(context.Background()); err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	raw := out.String()
	if !strings.Contains(raw, `"tools":[]`) {
		t.Fatalf("expected empty tools slice [], got: %s", raw)
	}
}

func TestToolsCallErrorDiscrimination(t *testing.T) {
	disp := &stubDispatcher{
		fn: func(ctx context.Context, name string, rawArgs json.RawMessage) (*protocol.CallToolResult, error) {
			switch name {
			case "ok_tool":
				return &protocol.CallToolResult{
					Content: []protocol.TextContent{{Type: "text", Text: `{"ok":true,"html":"<a>"}`}},
				}, nil
			case "fail_tool":
				return nil, errors.New("ERR_TIMEOUT: timed out")
			default:
				return nil, protocol.NewRPCError(protocol.JSONRPCInvalidParams, "unknown tool: "+name)
			}
		},
	}

	resps := runSingleExchange(
		t,
		disp,
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"ok_tool","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"fail_tool","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"nope","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"arguments":{}}}`,
		`{"jsonrpc":"2.0","id":5,"method":"tools/call","params":null}`,
		`{"jsonrpc":"2.0","id":6,"method":"tools/call"}`,
	)

	if len(resps) != 6 {
		t.Fatalf("expected 6 responses, got %d", len(resps))
	}

	byID := map[int]map[string]any{}
	for _, r := range resps {
		byID[int(r["id"].(float64))] = r
	}

	// id 1: success
	r1 := byID[1]["result"].(map[string]any)
	if r1["isError"] != nil && r1["isError"].(bool) {
		t.Errorf("id 1 expected isError false/omitted, got %#v", r1)
	}

	// id 2: tool execution error -> CallToolResult{IsError: true}
	r2 := byID[2]["result"].(map[string]any)
	if isErr, _ := r2["isError"].(bool); !isErr {
		t.Errorf("id 2 expected isError=true, got %#v", byID[2])
	}

	// id 3, 4, 5, 6: JSON-RPC -32602
	for _, id := range []int{3, 4, 5, 6} {
		errObj, ok := byID[id]["error"].(map[string]any)
		if !ok {
			t.Fatalf("id %d expected error object, got %#v", id, byID[id])
		}
		if int(errObj["code"].(float64)) != protocol.JSONRPCInvalidParams {
			t.Errorf("id %d code = %v, want %d", id, errObj["code"], protocol.JSONRPCInvalidParams)
		}
	}
}

func TestParseAndValidationErrors(t *testing.T) {
	disp := &stubDispatcher{}
	resps := runSingleExchange(
		t,
		disp,
		`{bad json`,
		`{"jsonrpc":"1.0","id":10,"method":"ping"}`,
		`{"jsonrpc":"2.0","id":11,"method":""}`,
		`{"jsonrpc":"2.0","id":{"bad":true},"method":"ping"}`,
		`{"jsonrpc":"2.0","id":12,"method":"nonexistent/method"}`,
	)

	if len(resps) != 5 {
		t.Fatalf("expected 5 error responses, got %d: %#v", len(resps), resps)
	}

	// Parse error has id: null and -32700
	var sawParseErr, sawInvalidObjID bool
	byID := map[int]int{}
	for _, r := range resps {
		errObj := r["error"].(map[string]any)
		code := int(errObj["code"].(float64))
		if r["id"] == nil {
			if code == protocol.JSONRPCParseError {
				sawParseErr = true
			} else if code == protocol.JSONRPCInvalidRequest {
				sawInvalidObjID = true
			}
			continue
		}
		byID[int(r["id"].(float64))] = code
	}

	if !sawParseErr {
		t.Errorf("missing parse error (-32700) with id=null")
	}
	if !sawInvalidObjID {
		t.Errorf("missing invalid request (-32600) with id=null for object id")
	}
	if byID[10] != protocol.JSONRPCInvalidRequest {
		t.Errorf("id 10 code = %d, want %d", byID[10], protocol.JSONRPCInvalidRequest)
	}
	if byID[11] != protocol.JSONRPCInvalidRequest {
		t.Errorf("id 11 code = %d, want %d", byID[11], protocol.JSONRPCInvalidRequest)
	}
	if byID[12] != protocol.JSONRPCMethodNotFound {
		t.Errorf("id 12 code = %d, want %d", byID[12], protocol.JSONRPCMethodNotFound)
	}
}

func TestConcurrentRequestStormAndEOFDrain(t *testing.T) {
	const total = 30
	disp := &stubDispatcher{
		fn: func(ctx context.Context, name string, rawArgs json.RawMessage) (*protocol.CallToolResult, error) {
			var args struct {
				Index int `json:"index"`
			}
			_ = json.Unmarshal(rawArgs, &args)
			// Stagger delays so fast and slow requests interleave heavily.
			if args.Index%3 == 0 {
				time.Sleep(25 * time.Millisecond)
			} else {
				time.Sleep(2 * time.Millisecond)
			}
			return &protocol.CallToolResult{
				Content: []protocol.TextContent{{Type: "text", Text: fmt.Sprintf("done-%d", args.Index)}},
			}, nil
		},
	}

	inR, inW := io.Pipe()
	var outBuf bytes.Buffer
	srv := mcp.NewWithIO(inR, &outBuf, disp, nil)

	runDone := make(chan error, 1)
	go func() {
		runDone <- srv.Run(context.Background())
	}()

	for i := 0; i < total; i++ {
		line := fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":"tools/call","params":{"name":"storm","arguments":{"index":%d}}}`+"\n", i+1, i)
		if _, err := io.WriteString(inW, line); err != nil {
			t.Fatalf("write request %d: %v", i, err)
		}
	}
	// Close stdin immediately before slow handlers finish; Run must drain all 30.
	_ = inW.Close()

	select {
	case err := <-runDone:
		if err != nil {
			t.Fatalf("Run returned error: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Run timed out waiting to drain handlers")
	}

	scanner := bufio.NewScanner(&outBuf)
	seen := make(map[int]string)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var resp struct {
			ID     int                      `json:"id"`
			Result *protocol.CallToolResult `json:"result"`
			Error  *protocol.RPCError       `json:"error"`
		}
		if err := json.Unmarshal([]byte(line), &resp); err != nil {
			t.Fatalf("corrupted/interleaved JSON line %q: %v", line, err)
		}
		if resp.Error != nil {
			t.Fatalf("unexpected error for id %d: %v", resp.ID, resp.Error)
		}
		seen[resp.ID] = resp.Result.Content[0].Text
	}
	if len(seen) != total {
		t.Fatalf("expected %d drained responses after EOF, got %d", total, len(seen))
	}
	for i := 0; i < total; i++ {
		want := fmt.Sprintf("done-%d", i)
		if seen[i+1] != want {
			t.Errorf("id %d text = %q, want %q", i+1, seen[i+1], want)
		}
	}
}
