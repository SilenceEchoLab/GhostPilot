package tools_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/workbuddy/wb-bridge/internal/dataplane"
	"github.com/workbuddy/wb-bridge/internal/native"
	"github.com/workbuddy/wb-bridge/internal/protocol"
	"github.com/workbuddy/wb-bridge/internal/tools"
)

type pipeRWC struct {
	r         *io.PipeReader
	w         *io.PipeWriter
	closeOnce sync.Once
}

func newPipePair() (*pipeRWC, *pipeRWC) {
	r1, w1 := io.Pipe()
	r2, w2 := io.Pipe()
	return &pipeRWC{r: r1, w: w2}, &pipeRWC{r: r2, w: w1}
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

func TestDefinitionsAndUnknownToolRPCError(t *testing.T) {
	disp := tools.New(native.New(nil))
	defs := disp.Definitions()
	if len(defs) != 19 {
		t.Fatalf("len(Definitions) = %d, want 19", len(defs))
	}

	// Verify browser_interact schema includes all protocol.InteractArgs fields including batch & snapshotId
	for _, d := range defs {
		if d.Name == protocol.ToolBrowserInteract {
			props := d.InputSchema["properties"].(map[string]any)
			for _, field := range []string{"modifiers", "deltaX", "deltaY", "targetElementId", "targetPoint", "actions", "snapshotId", "returnSnapshot"} {
				if _, ok := props[field]; !ok {
					t.Errorf("browser_interact schema missing %q", field)
				}
			}
		}
	}

	_, err := disp.Call(context.Background(), "nonexistent_tool", json.RawMessage(`{}`))
	var rpcErr *protocol.RPCError
	if !errors.As(err, &rpcErr) || rpcErr.Code != protocol.JSONRPCInvalidParams {
		t.Fatalf("expected *protocol.RPCError(%d), got %v", protocol.JSONRPCInvalidParams, err)
	}
}

func TestSnapshotUploadResolutionAndMissingUpload(t *testing.T) {
	dp, err := dataplane.New(nil)
	if err != nil {
		t.Fatalf("dataplane.New: %v", err)
	}
	defer dp.Shutdown(context.Background())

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

	disp := tools.NewWithDataPlane(host, dp)

	// Upload payload via HTTP
	imgBytes := bytes.Repeat([]byte{0x89, 0x50, 0x4E, 0x47}, 160000)
	upReq, _ := http.NewRequest(
		http.MethodPost,
		fmt.Sprintf("http://127.0.0.1:%d%s", dp.Port(), protocol.DataPlaneRouteUpload),
		bytes.NewReader(imgBytes),
	)
	upReq.Header.Set("Authorization", "Bearer "+dp.Token())
	upReq.Header.Set(protocol.HeaderReqID, "ext-req-1")
	upResp, err := http.DefaultClient.Do(upReq)
	if err != nil {
		t.Fatalf("upload: %v", err)
	}
	var parsedUp protocol.UploadResponse
	_ = json.NewDecoder(upResp.Body).Decode(&parsedUp)
	upResp.Body.Close()

	// Mock extension responds to tabs(list) probes and then snapshot requests with valid/missing uploadId
	go func() {
		snapIdx := 0
		uids := []string{parsedUp.UploadID, "upl_missing"}
		for snapIdx < len(uids) {
			raw, rerr := native.ReadFrame(extConn, protocol.MaxNativeHostToExtBytes)
			if rerr != nil {
				return
			}
			msg, _ := protocol.UnmarshalNativeMessage(raw)
			req := msg.(*protocol.NativeRequest)
			var payload []byte
			if req.Action == protocol.ActionTabs {
				payload, _ = json.Marshal(protocol.TabsResult{
					Tabs: []protocol.TabInfo{{TabID: 1, URL: "https://example.com", Title: "Example", Active: true}},
				})
			} else {
				payload, _ = json.Marshal(protocol.SnapshotResult{
					URL:      "https://example.com",
					Title:    fmt.Sprintf("Test-%d", snapIdx),
					Elements: "[1] button",
					Network:  []protocol.NetworkEntry{},
					UploadID: uids[snapIdx],
				})
				snapIdx++
			}
			respRaw, _ := protocol.MarshalNativeMessage(&protocol.NativeResponse{
				ReqID:   req.ReqID,
				OK:      true,
				Payload: payload,
			})
			_ = native.WriteFrame(extConn, respRaw, native.MaxNativeExtToHostBytes)
		}
	}()

	// Call 1: resolves uploadId into screenshot and clears uploadId
	res1, err := disp.Call(context.Background(), protocol.ToolBrowserSnapshot, json.RawMessage(`{"tabId":1,"includeScreenshot":true}`))
	if err != nil || res1.IsError {
		t.Fatalf("snapshot 1 failed: res=%+v err=%v", res1, err)
	}
	var snap protocol.SnapshotResult
	if err := json.Unmarshal([]byte(res1.Content[0].Text), &snap); err != nil {
		t.Fatalf("unmarshal merged snapshot: %v", err)
	}
	if snap.UploadID != "" {
		t.Errorf("expected UploadID cleared, got %q", snap.UploadID)
	}
	decoded, err := base64.StdEncoding.DecodeString(snap.Screenshot)
	if err != nil || !bytes.Equal(decoded, imgBytes) {
		t.Fatalf("merged screenshot mismatch (err=%v, len=%d vs %d)", err, len(decoded), len(imgBytes))
	}

	// Call 2: missing uploadId -> IsError: true
	res2, err := disp.Call(context.Background(), protocol.ToolBrowserSnapshot, json.RawMessage(`{"tabId":1,"includeScreenshot":true}`))
	if err != nil {
		t.Fatalf("snapshot 2 unexpected error: %v", err)
	}
	if !res2.IsError {
		t.Fatalf("expected IsError=true for missing uploadId, got %+v", res2)
	}
}

func TestHandoverWithDataPlaneResumedAndCanceled(t *testing.T) {
	dp, err := dataplane.New(nil)
	if err != nil {
		t.Fatalf("dataplane.New: %v", err)
	}
	defer dp.Shutdown(context.Background())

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
	disp.SetDataPlane(dp)

	// Extension handles two handover commands: first resumed=true, second resumed=false
	go func() {
		for i, resumed := range []bool{true, false} {
			raw, rerr := native.ReadFrame(extConn, protocol.MaxNativeHostToExtBytes)
			if rerr != nil {
				return
			}
			msg, _ := protocol.UnmarshalNativeMessage(raw)
			req := msg.(*protocol.NativeRequest)
			var cmd protocol.HandoverCommandPayload
			_ = json.Unmarshal(req.Payload, &cmd)

			respRaw, _ := protocol.MarshalNativeMessage(&protocol.NativeResponse{
				ReqID:   req.ReqID,
				OK:      true,
				Payload: json.RawMessage(`{"accepted":true}`),
			})
			_ = native.WriteFrame(extConn, respRaw, native.MaxNativeExtToHostBytes)

			// Trigger completion via HTTP /ipc/handover_complete
			body, _ := json.Marshal(protocol.HandoverCompleteRequest{
				HandoverID: cmd.HandoverID,
				Resumed:    resumed,
				Note:       fmt.Sprintf("step-%d", i),
			})
			hcReq, _ := http.NewRequest(
				http.MethodPost,
				fmt.Sprintf("http://127.0.0.1:%d%s", dp.Port(), protocol.DataPlaneRouteHandoverComplete),
				bytes.NewReader(body),
			)
			hcReq.Header.Set("Authorization", "Bearer "+dp.Token())
			hcResp, herr := http.DefaultClient.Do(hcReq)
			if herr == nil {
				hcResp.Body.Close()
			}
		}
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	// 1. Resumed = true -> status: "completed"
	res1, err := disp.Call(ctx, protocol.ToolBrowserHandover, json.RawMessage(`{"tabId":5,"reason":"2FA"}`))
	if err != nil || res1.IsError {
		t.Fatalf("handover 1 failed: res=%+v err=%v", res1, err)
	}
	var hoRes protocol.HandoverResult
	if err := json.Unmarshal([]byte(res1.Content[0].Text), &hoRes); err != nil {
		t.Fatalf("unmarshal HandoverResult: %v", err)
	}
	if hoRes.Status != protocol.HandoverStatusCompleted || hoRes.TabID != 5 || hoRes.Note != "step-0" || hoRes.HandoverID == "" {
		t.Fatalf("unexpected HandoverResult: %+v", hoRes)
	}

	// 2. Resumed = false -> IsError: true
	res2, err := disp.Call(ctx, protocol.ToolBrowserHandover, json.RawMessage(`{"tabId":5,"reason":"canceled"}`))
	if err != nil {
		t.Fatalf("handover 2 unexpected err: %v", err)
	}
	if !res2.IsError {
		t.Fatalf("expected IsError=true when resumed=false, got %+v", res2)
	}
}
