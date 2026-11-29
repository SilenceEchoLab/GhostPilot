package tools_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/workbuddy/wb-bridge/internal/guard"
	"github.com/workbuddy/wb-bridge/internal/native"
	"github.com/workbuddy/wb-bridge/internal/protocol"
	"github.com/workbuddy/wb-bridge/internal/tools"
)

func TestDispatcherGuardCircuitBreakerAndResources(t *testing.T) {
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
	disp.SetGuard(guard.New(guard.Config{
		MaxActionsPerMinute: 5,
		BlockHighRisk:       true,
		PaymentDomains:      guard.DefaultPaymentDomains,
	}))
	disp.SetTabURL(1, "https://www.zhipin.com/web/geek/job")
	disp.SetTabURL(2, "https://cashier.alipay.com/pay")

	// 1. Risk event trips circuit breaker -> blocks automated interact immediately
	tabID := 1
	changed := disp.HandleNativeEvent(&protocol.NativeEvent{
		Event:   protocol.EventRiskDetected,
		TabID:   &tabID,
		Payload: json.RawMessage(`{"reason":"zhipin_verify_slider","url":"https://www.zhipin.com/web/user/safe/verify-slider"}`),
	})
	if !changed {
		t.Fatal("expected HandleNativeEvent(risk_detected) to report resource change")
	}

	res, err := disp.Call(context.Background(), protocol.ToolBrowserInteract, json.RawMessage(`{"tabId":1,"op":"click","point":{"x":10,"y":10}}`))
	if err != nil {
		t.Fatalf("unexpected rpc error: %v", err)
	}
	if !res.IsError || !strings.Contains(res.Content[0].Text, protocol.ErrRiskCircuitOpen) {
		t.Fatalf("expected ERR_RISK_CIRCUIT_OPEN, got %+v", res)
	}

	// 2. Read browser://risk/status resource
	riskRes, err := disp.ReadResource(context.Background(), protocol.ResourceURIRiskStatus)
	if err != nil {
		t.Fatalf("ReadResource(risk/status): %v", err)
	}
	if len(riskRes.Contents) != 1 || !strings.Contains(riskRes.Contents[0].Text, "zhipin_verify_slider") {
		t.Fatalf("unexpected risk status resource: %+v", riskRes)
	}

	// 3. High-risk payment domain blocked unless confirmHighRisk=true
	payRes, err := disp.Call(context.Background(), protocol.ToolBrowserInteract, json.RawMessage(`{"tabId":2,"op":"click","point":{"x":10,"y":10}}`))
	if err != nil {
		t.Fatalf("unexpected rpc error: %v", err)
	}
	if !payRes.IsError || !strings.Contains(payRes.Content[0].Text, protocol.ErrHITLRejected) {
		t.Fatalf("expected ERR_HITL_REJECTED on payment domain, got %+v", payRes)
	}

	// 4. Sensitive upload path blocked by UploadPathGuard
	upRes, err := disp.Call(context.Background(), protocol.ToolBrowserUpload, json.RawMessage(`{"tabId":2,"elementId":1,"filePaths":["/home/user/.ssh/id_rsa"]}`))
	if err != nil {
		t.Fatalf("unexpected rpc error: %v", err)
	}
	if !upRes.IsError || !strings.Contains(upRes.Content[0].Text, protocol.ErrUploadPathDenied) {
		t.Fatalf("expected ERR_UPLOAD_PATH_DENIED, got %+v", upRes)
	}

	// 5. Shared context & download resources updated via native events
	disp.HandleNativeEvent(&protocol.NativeEvent{
		Event:   protocol.EventContextShared,
		TabID:   &tabID,
		Payload: json.RawMessage(`{"tabId":1,"url":"https://example.com","title":"Ex","selection":"hello world"}`),
	})
	ctxRes, err := disp.ReadResource(context.Background(), protocol.ResourceURISharedContext)
	if err != nil || !strings.Contains(ctxRes.Contents[0].Text, "hello world") {
		t.Fatalf("unexpected shared context resource: %+v err=%v", ctxRes, err)
	}

	disp.HandleNativeEvent(&protocol.NativeEvent{
		Event:   protocol.EventDownloadUpdated,
		Payload: json.RawMessage(`{"id":42,"filename":"C:\\Downloads\\report.csv","state":"complete","bytes":1024}`),
	})
	dlRes, err := disp.ReadResource(context.Background(), protocol.ResourceURIRecentDownload)
	if err != nil || !strings.Contains(dlRes.Contents[0].Text, "report.csv") {
		t.Fatalf("unexpected downloads resource: %+v err=%v", dlRes, err)
	}

	// 6. Reset circuit via event
	disp.HandleNativeEvent(&protocol.NativeEvent{
		Event:   protocol.EventRiskCircuitReset,
		TabID:   &tabID,
		Payload: json.RawMessage(`{"url":"https://www.zhipin.com/"}`),
	})
	if err := disp.Guard().CheckCircuit("https://www.zhipin.com/", 1); err != nil {
		t.Fatalf("expected circuit closed after reset event, got %v", err)
	}
}
