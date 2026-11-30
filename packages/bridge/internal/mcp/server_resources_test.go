package mcp_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/workbuddy/wb-bridge/internal/mcp"
	"github.com/workbuddy/wb-bridge/internal/protocol"
)

type stubResourceDispatcher struct {
	stubDispatcher
	resources []protocol.ResourceDefinition
	readFn    func(ctx context.Context, uri string) (*protocol.ReadResourceResult, error)
}

func (s *stubResourceDispatcher) ListResources() []protocol.ResourceDefinition {
	return s.resources
}

func (s *stubResourceDispatcher) ReadResource(ctx context.Context, uri string) (*protocol.ReadResourceResult, error) {
	return s.readFn(ctx, uri)
}

func TestResourcesListReadAndProgress(t *testing.T) {
	disp := &stubResourceDispatcher{
		stubDispatcher: stubDispatcher{
			fn: func(ctx context.Context, name string, rawArgs json.RawMessage) (*protocol.CallToolResult, error) {
				mcp.ReportProgress(ctx, 1, 2, "halfway")
				mcp.ReportProgress(ctx, 2, 2, "done")
				return &protocol.CallToolResult{
					Content: []protocol.TextContent{{Type: "text", Text: `{"ok":true}`}},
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

	resps := runSingleExchange(
		t,
		disp,
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}`,
		`{"jsonrpc":"2.0","id":2,"method":"resources/list"}`,
		`{"jsonrpc":"2.0","id":3,"method":"resources/read","params":{"uri":"browser://capabilities"}}`,
		`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"slow_tool","arguments":{},"_meta":{"progressToken":"pt-1"}}}`,
	)

	var sawResourcesCap, sawList, sawRead bool
	progressCount := 0
	for _, m := range resps {
		if m["method"] == "notifications/progress" {
			progressCount++
			continue
		}
		id, ok := m["id"].(float64)
		if !ok {
			continue
		}
		switch int(id) {
		case 1:
			caps := m["result"].(map[string]any)["capabilities"].(map[string]any)
			if caps["resources"] != nil {
				sawResourcesCap = true
			}
		case 2:
			list := m["result"].(map[string]any)["resources"].([]any)
			if len(list) == 1 {
				sawList = true
			}
		case 3:
			contents := m["result"].(map[string]any)["contents"].([]any)
			if len(contents) == 1 && strings.Contains(contents[0].(map[string]any)["text"].(string), "incognitoAllowed") {
				sawRead = true
			}
		}
	}

	if !sawResourcesCap || !sawList || !sawRead || progressCount != 2 {
		t.Fatalf("unexpected results: cap=%v list=%v read=%v progress=%d resps=%#v", sawResourcesCap, sawList, sawRead, progressCount, resps)
	}
}

func TestCancelledNotificationAbortsInFlightTool(t *testing.T) {
	started := make(chan struct{})
	canceled := make(chan struct{})

	disp := &stubDispatcher{
		fn: func(ctx context.Context, name string, rawArgs json.RawMessage) (*protocol.CallToolResult, error) {
			close(started)
			<-ctx.Done()
			close(canceled)
			return nil, protocol.NewDomainError(protocol.ErrCanceled, "aborted")
		},
	}

	inR, inW := io.Pipe()
	var outBuf bytes.Buffer
	srv := mcp.NewWithIO(inR, &outBuf, disp, nil)

	done := make(chan error, 1)
	go func() {
		done <- srv.Run(context.Background())
	}()

	_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","id":77,"method":"tools/call","params":{"name":"long_op","arguments":{}}}`+"\n")
	<-started
	_, _ = io.WriteString(inW, `{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":77,"reason":"user stopped"}}`+"\n")

	select {
	case <-canceled:
	case <-time.After(2 * time.Second):
		t.Fatal("in-flight tool call was not canceled by notifications/cancelled")
	}
	_ = inW.Close()
	<-done

	scanner := bufio.NewScanner(&outBuf)
	if !scanner.Scan() || !strings.Contains(scanner.Text(), protocol.ErrCanceled) {
		t.Fatalf("expected ERR_CANCELED response, got %q", scanner.Text())
	}
}
