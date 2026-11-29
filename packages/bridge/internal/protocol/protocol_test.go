package protocol

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func intPtr(v int) *int       { return &v }
func floatPtr(v float64) *float64 { return &v }
func boolPtr(v bool) *bool    { return &v }

func TestProtocolConstants(t *testing.T) {
	if NativeHostName != "com.ghostpilot.bridge" {
		t.Fatalf("unexpected NativeHostName: %q", NativeHostName)
	}
	if NativeFrameHeaderSize != 4 {
		t.Fatalf("unexpected NativeFrameHeaderSize: %d", NativeFrameHeaderSize)
	}
	if MaxNativeHostToExtBytes != 1048576 {
		t.Fatalf("unexpected MaxNativeHostToExtBytes: %d", MaxNativeHostToExtBytes)
	}
	if DataPlaneOffloadThresholdBytes != 524288 {
		t.Fatalf("unexpected DataPlaneOffloadThresholdBytes: %d", DataPlaneOffloadThresholdBytes)
	}
	if DataPlaneOffloadThresholdBytes >= MaxNativeHostToExtBytes {
		t.Fatalf("offload threshold (%d) must be < max frame (%d)", DataPlaneOffloadThresholdBytes, MaxNativeHostToExtBytes)
	}
	if KeepaliveIntervalMs != 15000 {
		t.Fatalf("unexpected KeepaliveIntervalMs: %d", KeepaliveIntervalMs)
	}
	if KeepaliveAlarmPeriodMinutes != 1 {
		t.Fatalf("unexpected KeepaliveAlarmPeriodMinutes: %d", KeepaliveAlarmPeriodMinutes)
	}
	if DefaultTimeoutMs != 15000 {
		t.Fatalf("unexpected DefaultTimeoutMs: %d", DefaultTimeoutMs)
	}
	if DOMStabilizeQuietMs != 300 || DOMStabilizeMaxMs != 1200 {
		t.Fatalf("unexpected DOM stabilization bounds: quiet=%d max=%d", DOMStabilizeQuietMs, DOMStabilizeMaxMs)
	}
	if DOMStabilizeQuietMs >= DOMStabilizeMaxMs {
		t.Fatalf("DOMStabilizeQuietMs (%d) must be < DOMStabilizeMaxMs (%d)", DOMStabilizeQuietMs, DOMStabilizeMaxMs)
	}
	if DataPlaneUploadTTLSeconds != 60 {
		t.Fatalf("unexpected DataPlaneUploadTTLSeconds: %d", DataPlaneUploadTTLSeconds)
	}
	if NetworkBufferCap != 50 {
		t.Fatalf("unexpected NetworkBufferCap: %d", NetworkBufferCap)
	}
	if DataPlaneHost != "127.0.0.1" {
		t.Fatalf("unexpected DataPlaneHost: %q", DataPlaneHost)
	}
	if DataPlaneRouteUpload != "/upload" || DataPlaneRouteHandoverComplete != "/ipc/handover_complete" || DataPlaneRouteHealth != "/health" {
		t.Fatalf("unexpected data plane routes")
	}
	if HeaderToken != "X-WB-Token" || HeaderReqID != "X-WB-ReqId" {
		t.Fatalf("unexpected headers: %q %q", HeaderToken, HeaderReqID)
	}
	if MCPProtocolVersion != "2024-11-05" || ProtocolVersion != "1.0.0" || JSONRPCVersion != "2.0" {
		t.Fatalf("unexpected protocol metadata")
	}

	rpcCodes := map[int]bool{
		JSONRPCParseError:     true,
		JSONRPCInvalidRequest: true,
		JSONRPCMethodNotFound: true,
		JSONRPCInvalidParams:  true,
		JSONRPCInternalError:  true,
	}
	if len(rpcCodes) != 5 {
		t.Fatalf("expected 5 unique JSON-RPC error codes, got %d", len(rpcCodes))
	}

	domainCodes := []string{
		ErrStaleElement,
		ErrInvalidParams,
		ErrTimeout,
		ErrRestrictedURL,
		ErrCDPDetached,
		ErrNotFound,
		ErrNativeDisconnected,
		ErrEvalFailed,
		ErrUploadFailed,
		ErrHandoverCanceled,
		ErrOSInputFailed,
		ErrInternal,
		ErrRiskCircuitOpen,
		ErrTabNotAuthorized,
		ErrElementObscured,
		ErrHITLRejected,
		ErrUploadPathDenied,
		ErrBudgetExceeded,
		ErrCanceled,
	}
	seen := make(map[string]bool, len(domainCodes))
	for _, c := range domainCodes {
		if c == "" || !strings.HasPrefix(c, "ERR_") {
			t.Fatalf("invalid domain error code: %q", c)
		}
		if seen[c] {
			t.Fatalf("duplicate domain error code: %q", c)
		}
		seen[c] = true
	}
	if len(seen) != 19 {
		t.Fatalf("expected 19 unique domain error codes, got %d", len(seen))
	}
	if DefaultLLMHint(ErrRiskCircuitOpen) == "" || DefaultLLMHint(ErrStaleElement) == "" {
		t.Fatalf("expected non-empty default LLM hints for core errors")
	}
	if !strings.Contains(NewDomainError(ErrStaleElement, "gone").FormatForLLM(), "hint:") {
		t.Fatalf("expected DomainError.FormatForLLM() to include llmHint")
	}
}

func TestMCPWireRoundTrip(t *testing.T) {
	reqNumeric := Request{
		JSONRPC: JSONRPCVersion,
		ID:      json.RawMessage(`1`),
		Method:  "tools/list",
	}
	if reqNumeric.IsNotification() {
		t.Fatal("numeric ID request must not be notification")
	}
	raw, err := json.Marshal(reqNumeric)
	if err != nil {
		t.Fatalf("marshal numeric request: %v", err)
	}
	var decodedReq Request
	if err := json.Unmarshal(raw, &decodedReq); err != nil {
		t.Fatalf("unmarshal numeric request: %v", err)
	}
	if string(decodedReq.ID) != "1" || decodedReq.Method != "tools/list" {
		t.Fatalf("unexpected decoded numeric request: %+v", decodedReq)
	}

	reqString := Request{
		JSONRPC: JSONRPCVersion,
		ID:      json.RawMessage(`"req-42"`),
		Method:  "tools/call",
		Params:  json.RawMessage(`{"name":"browser_tabs","arguments":{"action":"list"}}`),
	}
	raw, err = json.Marshal(reqString)
	if err != nil {
		t.Fatalf("marshal string request: %v", err)
	}
	decodedReq = Request{}
	if err := json.Unmarshal(raw, &decodedReq); err != nil {
		t.Fatalf("unmarshal string request: %v", err)
	}
	if string(decodedReq.ID) != `"req-42"` || decodedReq.IsNotification() {
		t.Fatalf("unexpected decoded string request: %+v", decodedReq)
	}

	notif := Request{
		JSONRPC: JSONRPCVersion,
		Method:  "notifications/initialized",
	}
	if !notif.IsNotification() {
		t.Fatal("omitted ID request must be notification")
	}

	respSuccess := Response{
		JSONRPC: JSONRPCVersion,
		ID:      json.RawMessage(`1`),
		Result: InitializeResult{
			ProtocolVersion: MCPProtocolVersion,
			Capabilities: ServerCapabilities{
				Tools: &ToolsCapability{ListChanged: false},
			},
			ServerInfo: ServerInfo{
				Name:    MCPServerName,
				Version: MCPServerVersion,
			},
		},
	}
	raw, err = json.Marshal(respSuccess)
	if err != nil {
		t.Fatalf("marshal success response: %v", err)
	}
	if strings.Contains(string(raw), `"error"`) {
		t.Fatalf("success response should omit error: %s", raw)
	}

	respErr := Response{
		JSONRPC: JSONRPCVersion,
		ID:      json.RawMessage(`null`),
		Error:   NewRPCError(JSONRPCParseError, "parse error", map[string]string{"detail": "bad json"}),
	}
	raw, err = json.Marshal(respErr)
	if err != nil {
		t.Fatalf("marshal error response: %v", err)
	}
	var decodedResp Response
	if err := json.Unmarshal(raw, &decodedResp); err != nil {
		t.Fatalf("unmarshal error response: %v", err)
	}
	if decodedResp.Error == nil || decodedResp.Error.Code != JSONRPCParseError || string(decodedResp.ID) != "null" {
		t.Fatalf("unexpected decoded error response: %+v", decodedResp)
	}

	initParams := InitializeParams{
		ProtocolVersion: MCPProtocolVersion,
		Capabilities:    map[string]any{"roots": map[string]any{}},
		ClientInfo:      &ClientInfo{Name: "workbuddy-harness", Version: "0.1.0"},
	}
	raw, err = json.Marshal(initParams)
	if err != nil {
		t.Fatalf("marshal initialize params: %v", err)
	}
	var decodedInit InitializeParams
	if err := json.Unmarshal(raw, &decodedInit); err != nil {
		t.Fatalf("unmarshal initialize params: %v", err)
	}
	if decodedInit.ClientInfo == nil || decodedInit.ClientInfo.Name != "workbuddy-harness" {
		t.Fatalf("unexpected decoded initialize params: %+v", decodedInit)
	}

	toolsList := ToolsListResult{
		Tools: []ToolDefinition{
			{Name: ToolBrowserSnapshot, Description: "snap", InputSchema: map[string]any{"type": "object"}},
			{Name: ToolBrowserInteract, Description: "interact", InputSchema: map[string]any{"type": "object"}},
			{Name: ToolBrowserEvalJS, Description: "eval", InputSchema: map[string]any{"type": "object"}},
			{Name: ToolBrowserNetwork, Description: "net", InputSchema: map[string]any{"type": "object"}},
			{Name: ToolBrowserUpload, Description: "upload", InputSchema: map[string]any{"type": "object"}},
			{Name: ToolBrowserTabs, Description: "tabs", InputSchema: map[string]any{"type": "object"}},
			{Name: ToolBrowserHandover, Description: "handover", InputSchema: map[string]any{"type": "object"}},
		},
	}
	raw, err = json.Marshal(toolsList)
	if err != nil {
		t.Fatalf("marshal tools list: %v", err)
	}
	var decodedTools ToolsListResult
	if err := json.Unmarshal(raw, &decodedTools); err != nil {
		t.Fatalf("unmarshal tools list: %v", err)
	}
	if len(decodedTools.Tools) != 7 {
		t.Fatalf("expected 7 tools, got %d", len(decodedTools.Tools))
	}

	callParams := CallToolParams{
		Name:      ToolBrowserEvalJS,
		Arguments: json.RawMessage(`{"tabId":1,"expression":"1+1"}`),
	}
	raw, err = json.Marshal(callParams)
	if err != nil {
		t.Fatalf("marshal call params: %v", err)
	}
	var decodedCall CallToolParams
	if err := json.Unmarshal(raw, &decodedCall); err != nil {
		t.Fatalf("unmarshal call params: %v", err)
	}
	if decodedCall.Name != ToolBrowserEvalJS {
		t.Fatalf("unexpected call params: %+v", decodedCall)
	}

	callOK := CallToolResult{
		Content: []TextContent{{Type: "text", Text: `{"ok":true}`}},
		IsError: false,
	}
	rawOK, err := json.Marshal(callOK)
	if err != nil {
		t.Fatalf("marshal CallToolResult ok: %v", err)
	}
	if strings.Contains(string(rawOK), `"isError"`) {
		t.Fatalf("CallToolResult with IsError=false should omit isError: %s", rawOK)
	}

	callErr := CallToolResult{
		Content: []TextContent{{Type: "text", Text: "ERR_TIMEOUT: timed out"}},
		IsError: true,
	}
	rawErr, err := json.Marshal(callErr)
	if err != nil {
		t.Fatalf("marshal CallToolResult err: %v", err)
	}
	if !strings.Contains(string(rawErr), `"isError":true`) {
		t.Fatalf("CallToolResult with IsError=true must include isError:true: %s", rawErr)
	}
}

func TestNativeFrameRoundTripAll7Types(t *testing.T) {
	cases := []struct {
		name           string
		msg            NativeMessage
		wantFrameType  string
		mustContain    []string
		mustNotContain []string
		mustOmitKeys   []string
	}{
		{
			name: "req with tabId 0",
			msg: &NativeRequest{
				ReqID:     "r1",
				Action:    ActionSnapshot,
				TabID:     intPtr(0),
				Payload:   json.RawMessage(`{"tabId":0}`),
				TimeoutMs: DefaultTimeoutMs,
			},
			wantFrameType: FrameTypeReq,
			mustContain:   []string{`"type":"req"`, `"reqId":"r1"`, `"action":"snapshot"`, `"tabId":0`, `"timeoutMs":15000`},
		},
		{
			name: "req with nil tabId omits tabId",
			msg: &NativeRequest{
				ReqID:   "r2",
				Action:  ActionTabs,
				TabID:   nil,
				Payload: json.RawMessage(`{"action":"list"}`),
			},
			wantFrameType:  FrameTypeReq,
			mustContain:    []string{`"type":"req"`, `"reqId":"r2"`, `"action":"tabs"`},
			mustNotContain: []string{`"tabId"`},
		},
		{
			name: "resp ok true",
			msg: &NativeResponse{
				ReqID:   "r1",
				OK:      true,
				Payload: json.RawMessage(`{"url":"https://example.com"}`),
			},
			wantFrameType:  FrameTypeResp,
			mustContain:    []string{`"type":"resp"`, `"reqId":"r1"`, `"ok":true`},
			mustNotContain: []string{`"error"`},
		},
		{
			name: "resp ok false must serialize ok:false",
			msg: &NativeResponse{
				ReqID: "r1",
				OK:    false,
				Error: NewDomainError(ErrTimeout, "stabilization timed out"),
			},
			wantFrameType: FrameTypeResp,
			mustContain:   []string{`"type":"resp"`, `"reqId":"r1"`, `"ok":false`, `"code":"ERR_TIMEOUT"`},
		},
		{
			name: "event risk_detected with tabId",
			msg: &NativeEvent{
				Event:   EventRiskDetected,
				TabID:   intPtr(42),
				Payload: json.RawMessage(`{"reason":"captcha","url":"https://example.com/login"}`),
			},
			wantFrameType: FrameTypeEvent,
			mustContain:   []string{`"type":"event"`, `"event":"risk_detected"`, `"tabId":42`},
		},
		{
			name: "event handover_requested without tabId",
			msg: &NativeEvent{
				Event:   EventHandoverRequested,
				Payload: json.RawMessage(`{"handoverId":"h1","tabId":7,"reason":"2fa"}`),
			},
			wantFrameType: FrameTypeEvent,
			mustContain:   []string{`"type":"event"`, `"event":"handover_requested"`},
			mustOmitKeys:  []string{"tabId"},
		},
		{
			name:           "ping",
			msg:            &NativePing{},
			wantFrameType:  FrameTypePing,
			mustContain:    []string{`{"type":"ping"}`},
			mustNotContain: []string{`"ok"`, `"reqId"`},
		},
		{
			name:           "pong",
			msg:            &NativePong{},
			wantFrameType:  FrameTypePong,
			mustContain:    []string{`{"type":"pong"}`},
			mustNotContain: []string{`"ok"`, `"reqId"`},
		},
		{
			name: "dataplane_config",
			msg: &NativeDataPlaneConfig{
				Port:  54321,
				Token: "deadbeef01234567",
			},
			wantFrameType: FrameTypeDataPlaneConfig,
			mustContain:   []string{`"type":"dataplane_config"`, `"port":54321`, `"token":"deadbeef01234567"`},
		},
		{
			name: "control detach_all",
			msg: &NativeControl{
				Action: ControlDetachAll,
			},
			wantFrameType: FrameTypeControl,
			mustContain:   []string{`"type":"control"`, `"action":"detach_all"`},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.msg.FrameType() != tc.wantFrameType {
				t.Fatalf("FrameType() = %q, want %q", tc.msg.FrameType(), tc.wantFrameType)
			}
			raw, err := MarshalNativeMessage(tc.msg)
			if err != nil {
				t.Fatalf("MarshalNativeMessage: %v", err)
			}
			s := string(raw)
			for _, sub := range tc.mustContain {
				if !strings.Contains(s, sub) {
					t.Fatalf("marshaled JSON %s missing %s", s, sub)
				}
			}
			for _, sub := range tc.mustNotContain {
				if strings.Contains(s, sub) {
					t.Fatalf("marshaled JSON %s must not contain %s", s, sub)
				}
			}
			if len(tc.mustOmitKeys) > 0 {
				var top map[string]any
				if err := json.Unmarshal(raw, &top); err != nil {
					t.Fatalf("unmarshal top-level map: %v", err)
				}
				for _, k := range tc.mustOmitKeys {
					if _, exists := top[k]; exists {
						t.Fatalf("top-level JSON %s must omit key %q", s, k)
					}
				}
			}

			decoded, err := UnmarshalNativeMessage(raw)
			if err != nil {
				t.Fatalf("UnmarshalNativeMessage: %v", err)
			}
			if decoded.FrameType() != tc.wantFrameType {
				t.Fatalf("decoded FrameType() = %q, want %q", decoded.FrameType(), tc.wantFrameType)
			}

			reEncoded, err := MarshalNativeMessage(decoded)
			if err != nil {
				t.Fatalf("re-marshal decoded: %v", err)
			}
			if string(reEncoded) != s {
				t.Fatalf("round-trip mismatch:\n got: %s\nwant: %s", reEncoded, s)
			}
		})
	}
}

func TestMarshalNativeMessageValueAndNilSafety(t *testing.T) {
	// Value variants also implement NativeMessage and populate "type".
	raw, err := MarshalNativeMessage(NativePing{})
	if err != nil || string(raw) != `{"type":"ping"}` {
		t.Fatalf("value NativePing marshal failed: raw=%s err=%v", raw, err)
	}
	raw, err = MarshalNativeMessage(NativeControl{Action: ControlDetachAll})
	if err != nil || !strings.Contains(string(raw), `"type":"control"`) {
		t.Fatalf("value NativeControl marshal failed: raw=%s err=%v", raw, err)
	}

	var nilReq *NativeRequest
	if _, err := MarshalNativeMessage(nilReq); err == nil {
		t.Fatal("expected error for typed nil *NativeRequest")
	}
	if _, err := MarshalNativeMessage(nil); err == nil {
		t.Fatal("expected error for nil NativeMessage")
	}
}

func TestUnmarshalNativeMessageRejectsInvalid(t *testing.T) {
	invalidInputs := []string{
		``,
		`{bad json`,
		`null`,
		`[]`,
		`{}`,
		`{"type":""}`,
		`{"type":"unknown_frame"}`,
		`{"type":123}`,
		// req validation
		`{"type":"req","action":"snapshot"}`,
		`{"type":"req","reqId":"","action":"snapshot"}`,
		`{"type":"req","reqId":"r1"}`,
		`{"type":"req","reqId":"r1","action":"eval"}`,
		`{"type":"req","reqId":"r1","action":"snapshot","tabId":-1}`,
		`{"type":"req","reqId":"r1","action":"snapshot","tabId":"1"}`,
		`{"type":"req","reqId":"r1","action":"snapshot","tabId":1.5}`,
		`{"type":"req","reqId":"r1","action":"snapshot","timeoutMs":-10}`,
		`{"type":"req","reqId":"r1","action":"snapshot","timeoutMs":"15000"}`,
		// resp validation
		`{"type":"resp","ok":true}`,
		`{"type":"resp","reqId":"","ok":true}`,
		`{"type":"resp","reqId":"r1"}`,
		`{"type":"resp","reqId":"r1","ok":null}`,
		`{"type":"resp","reqId":"r1","ok":"true"}`,
		`{"type":"resp","reqId":"r1","ok":false}`,
		`{"type":"resp","reqId":"r1","ok":false,"error":null}`,
		`{"type":"resp","reqId":"r1","ok":false,"error":"oops"}`,
		`{"type":"resp","reqId":"r1","ok":false,"error":{"code":""}}`,
		`{"type":"resp","reqId":"r1","ok":false,"error":{"code":"","message":"m"}}`,
		`{"type":"resp","reqId":"r1","ok":false,"error":{"code":"ERR_TIMEOUT","message":""}}`,
		`{"type":"resp","reqId":"r1","ok":true,"error":{"code":"","message":"m"}}`,
		`{"type":"resp","reqId":"r1","ok":true,"error":{"code":"ERR_TIMEOUT","message":""}}`,
		// event validation
		`{"type":"event"}`,
		`{"type":"event","event":""}`,
		`{"type":"event","event":"risk_detected","tabId":-1}`,
		`{"type":"event","event":"risk_detected","tabId":"1"}`,
		// dataplane_config validation
		`{"type":"dataplane_config","token":"abc"}`,
		`{"type":"dataplane_config","port":0,"token":"abc"}`,
		`{"type":"dataplane_config","port":-1,"token":"abc"}`,
		`{"type":"dataplane_config","port":65536,"token":"abc"}`,
		`{"type":"dataplane_config","port":70000,"token":"abc"}`,
		`{"type":"dataplane_config","port":8080}`,
		`{"type":"dataplane_config","port":8080,"token":""}`,
		// control validation
		`{"type":"control"}`,
		`{"type":"control","action":"shutdown"}`,
	}
	for _, input := range invalidInputs {
		if msg, err := UnmarshalNativeMessage([]byte(input)); err == nil {
			t.Fatalf("expected error for %q, got %#v", input, msg)
		}
	}
}

func TestUnmarshalNativeMessageValidBoundaries(t *testing.T) {
	validInputs := []string{
		`{"type":"req","reqId":"r1","action":"snapshot","tabId":0,"timeoutMs":0}`,
		`{"type":"req","reqId":"r2","action":"interact"}`,
		`{"type":"req","reqId":"r3","action":"eval_js"}`,
		`{"type":"req","reqId":"r4","action":"network"}`,
		`{"type":"req","reqId":"r5","action":"upload"}`,
		`{"type":"req","reqId":"r6","action":"tabs"}`,
		`{"type":"req","reqId":"r7","action":"handover"}`,
		`{"type":"req","reqId":"r8","action":"stealth_resolve","tabId":1}`,
		`{"type":"req","reqId":"r9","action":"stealth_diff","tabId":1}`,
		`{"type":"resp","reqId":"r1","ok":true}`,
		`{"type":"resp","reqId":"r1","ok":false,"error":{"code":"ERR_TIMEOUT","message":"timed out"}}`,
		`{"type":"event","event":"risk_detected","tabId":0}`,
		`{"type":"dataplane_config","port":1,"token":"t"}`,
		`{"type":"dataplane_config","port":65535,"token":"t"}`,
		`{"type":"control","action":"detach_all"}`,
	}
	for _, input := range validInputs {
		if _, err := UnmarshalNativeMessage([]byte(input)); err != nil {
			t.Fatalf("expected valid frame %q to succeed, got error: %v", input, err)
		}
	}
}

func TestTabsResultMarshalJSON(t *testing.T) {
	// Empty non-nil Tabs must serialize as {"tabs":[]}.
	emptyTabs := TabsResult{Tabs: []TabInfo{}}
	raw, err := json.Marshal(emptyTabs)
	if err != nil {
		t.Fatalf("marshal empty TabsResult: %v", err)
	}
	if string(raw) != `{"tabs":[]}` {
		t.Fatalf("TabsResult{Tabs: []TabInfo{}} = %s, want {\"tabs\":[]}", raw)
	}

	// Nil Tabs with Tab must omit "tabs".
	singleTab := TabsResult{
		Tab: &TabInfo{TabID: 7, URL: "https://example.com", Title: "Example", Active: true},
	}
	raw, err = json.Marshal(singleTab)
	if err != nil {
		t.Fatalf("marshal single-tab TabsResult: %v", err)
	}
	if strings.Contains(string(raw), `"tabs"`) {
		t.Fatalf("TabsResult with nil Tabs must omit \"tabs\": %s", raw)
	}

	// Nil Tabs with OK must omit "tabs".
	okOnly := TabsResult{OK: boolPtr(true)}
	raw, err = json.Marshal(okOnly)
	if err != nil {
		t.Fatalf("marshal ok-only TabsResult: %v", err)
	}
	if string(raw) != `{"ok":true}` {
		t.Fatalf("TabsResult{OK: true} = %s, want {\"ok\":true}", raw)
	}

	// Round-trip TS {"tabs":[]} through Go unmarshal + marshal.
	var roundTripped TabsResult
	if err := json.Unmarshal([]byte(`{"tabs":[]}`), &roundTripped); err != nil {
		t.Fatalf("unmarshal TS {\"tabs\":[]}: %v", err)
	}
	if roundTripped.Tabs == nil || len(roundTripped.Tabs) != 0 {
		t.Fatalf("expected non-nil empty Tabs slice, got %#v", roundTripped.Tabs)
	}
	reMarshaled, err := json.Marshal(roundTripped)
	if err != nil {
		t.Fatalf("re-marshal round-tripped TabsResult: %v", err)
	}
	if string(reMarshaled) != `{"tabs":[]}` {
		t.Fatalf("round-tripped TabsResult = %s, want {\"tabs\":[]}", reMarshaled)
	}
}

func TestToolAndDataPlaneRoundTrip(t *testing.T) {
	// 1. browser_snapshot
	snapArgs := SnapshotArgs{TabID: 7, IncludeScreenshot: true, SoM: true}
	raw, err := json.Marshal(snapArgs)
	if err != nil {
		t.Fatalf("marshal SnapshotArgs: %v", err)
	}
	var decodedSnapArgs SnapshotArgs
	if err := json.Unmarshal(raw, &decodedSnapArgs); err != nil || !reflect.DeepEqual(decodedSnapArgs, snapArgs) {
		t.Fatalf("SnapshotArgs round-trip failed: %+v err=%v", decodedSnapArgs, err)
	}

	// Empty Network in SnapshotResult must marshal as [] not null
	snapResEmpty := SnapshotResult{
		URL:      "https://example.com",
		Title:    "Example",
		Elements: "[1] button \"Go\"",
		ElementMap: []SnapshotElement{
			{
				ID:   1,
				Role: "button",
				Name: "Go",
				Tag:  "BUTTON",
				Box:  &BoundingBox{X: 10, Y: 20, Width: 100, Height: 40},
			},
		},
		UploadID: "up-1",
	}
	raw, err = json.Marshal(snapResEmpty)
	if err != nil {
		t.Fatalf("marshal SnapshotResult: %v", err)
	}
	if !strings.Contains(string(raw), `"network":[]`) {
		t.Fatalf("SnapshotResult nil Network must marshal as []: %s", raw)
	}
	var decodedSnapRes SnapshotResult
	if err := json.Unmarshal(raw, &decodedSnapRes); err != nil {
		t.Fatalf("unmarshal SnapshotResult: %v", err)
	}
	if decodedSnapRes.UploadID != "up-1" || len(decodedSnapRes.ElementMap) != 1 || decodedSnapRes.ElementMap[0].Box.Width != 100 {
		t.Fatalf("unexpected decoded SnapshotResult: %+v", decodedSnapRes)
	}

	// 2. browser_interact + DOMDiff (6 fields) + ActionDiff
	interactArgs := InteractArgs{
		TabID:           7,
		Op:              InteractOpScroll,
		ElementID:       intPtr(0),
		DeltaX:          floatPtr(0),
		DeltaY:          floatPtr(320),
		TargetElementID: intPtr(2),
		TimeoutMs:       DefaultTimeoutMs,
	}
	raw, err = json.Marshal(interactArgs)
	if err != nil {
		t.Fatalf("marshal InteractArgs: %v", err)
	}
	if !strings.Contains(string(raw), `"elementId":0`) || !strings.Contains(string(raw), `"deltaX":0`) {
		t.Fatalf("InteractArgs zero pointers must serialize: %s", raw)
	}

	interactRes := InteractResult{
		OK: true,
		Op: InteractOpClick,
		Diff: ActionDiff{
			DOM: DOMDiff{
				Mutated:           false,
				Added:             0,
				Removed:           0,
				AttributesChanged: 0,
				TextChanged:       0,
				Summary:           "",
			},
			Network:    nil, // must serialize as []
			URLBefore:  "https://example.com",
			URLAfter:   "https://example.com",
			URLChanged: false,
			Stabilized: true,
			TimedOut:   false,
		},
	}
	raw, err = json.Marshal(interactRes)
	if err != nil {
		t.Fatalf("marshal InteractResult: %v", err)
	}
	var rawMap map[string]any
	if err := json.Unmarshal(raw, &rawMap); err != nil {
		t.Fatalf("unmarshal InteractResult map: %v", err)
	}
	diffMap := rawMap["diff"].(map[string]any)
	domMap := diffMap["dom"].(map[string]any)
	for _, key := range []string{"mutated", "added", "removed", "attributesChanged", "textChanged", "summary"} {
		if _, ok := domMap[key]; !ok {
			t.Fatalf("DOMDiff missing required JSON field %q in %s", key, raw)
		}
	}
	if len(domMap) != 6 {
		t.Fatalf("DOMDiff expected exactly 6 fields, got %d: %v", len(domMap), domMap)
	}
	if !strings.Contains(string(raw), `"network":[]`) {
		t.Fatalf("ActionDiff nil Network must marshal as []: %s", raw)
	}

	// 3. browser_eval_js falsy & null preservation
	evalArgs := EvalJSArgs{TabID: 7, Expression: "false", FrameID: "frame-1"}
	raw, err = json.Marshal(evalArgs)
	if err != nil {
		t.Fatalf("marshal EvalJSArgs: %v", err)
	}
	if !strings.Contains(string(raw), `"frameId":"frame-1"`) {
		t.Fatalf("EvalJSArgs missing frameId: %s", raw)
	}
	for _, tc := range []struct {
		name     string
		val      any
		valType  string
		wantJSON string
	}{
		{"null", nil, "object", `"result":null`},
		{"false", false, "boolean", `"result":false`},
		{"zero", 0, "number", `"result":0`},
		{"empty_string", "", "string", `"result":""`},
	} {
		t.Run("eval_"+tc.name, func(t *testing.T) {
			res := EvalJSResult{Result: tc.val, Type: tc.valType}
			b, err := json.Marshal(res)
			if err != nil {
				t.Fatalf("marshal EvalJSResult: %v", err)
			}
			if !strings.Contains(string(b), tc.wantJSON) {
				t.Fatalf("EvalJSResult %s = %s, want substring %s", tc.name, b, tc.wantJSON)
			}
		})
	}

	// 4. browser_network: NetworkListResult {"requests":[]} and populated + get_body
	netEmpty := NetworkListResult{}
	raw, err = json.Marshal(netEmpty)
	if err != nil {
		t.Fatalf("marshal empty NetworkListResult: %v", err)
	}
	if string(raw) != `{"requests":[]}` {
		t.Fatalf("empty NetworkListResult = %s, want {\"requests\":[]}", raw)
	}
	netPopulated := NewNetworkListResult([]NetworkEntry{
		{RequestID: "req-1", Method: "GET", URL: "https://example.com/api", Status: 200, DurationMs: 12.5},
	})
	raw, err = json.Marshal(netPopulated)
	if err != nil {
		t.Fatalf("marshal populated NetworkListResult: %v", err)
	}
	var decodedNet NetworkListResult
	if err := json.Unmarshal(raw, &decodedNet); err != nil || !reflect.DeepEqual(decodedNet, netPopulated) {
		t.Fatalf("NetworkListResult round-trip failed: %+v err=%v", decodedNet, err)
	}

	netBody := NetworkGetBodyResult{Body: "aGVsbG8=", Base64Encoded: true}
	raw, err = json.Marshal(netBody)
	if err != nil {
		t.Fatalf("marshal NetworkGetBodyResult: %v", err)
	}
	var decodedBody NetworkGetBodyResult
	if err := json.Unmarshal(raw, &decodedBody); err != nil || decodedBody != netBody {
		t.Fatalf("NetworkGetBodyResult round-trip failed: %+v err=%v", decodedBody, err)
	}

	// 5. browser_upload
	upArgs := UploadArgs{TabID: 7, ElementID: 3, FilePaths: []string{`C:\tmp\a.txt`}}
	raw, err = json.Marshal(upArgs)
	if err != nil {
		t.Fatalf("marshal UploadArgs: %v", err)
	}
	var decodedUpArgs UploadArgs
	if err := json.Unmarshal(raw, &decodedUpArgs); err != nil || !reflect.DeepEqual(decodedUpArgs, upArgs) {
		t.Fatalf("UploadArgs round-trip failed: %+v err=%v", decodedUpArgs, err)
	}
	upRes := UploadResult{OK: true, Count: 1}
	raw, err = json.Marshal(upRes)
	if err != nil {
		t.Fatalf("marshal UploadResult: %v", err)
	}
	var decodedUpRes UploadResult
	if err := json.Unmarshal(raw, &decodedUpRes); err != nil || decodedUpRes != upRes {
		t.Fatalf("UploadResult round-trip failed: %+v err=%v", decodedUpRes, err)
	}

	// 6. browser_tabs
	tabsArgs := TabsArgs{Action: TabsActionActivate, TabID: intPtr(7)}
	raw, err = json.Marshal(tabsArgs)
	if err != nil {
		t.Fatalf("marshal TabsArgs: %v", err)
	}
	tabsRes := TabsResult{
		Tabs: []TabInfo{{TabID: 7, URL: "https://example.com", Title: "Example", Active: true}},
		OK:   boolPtr(true),
	}
	raw, err = json.Marshal(tabsRes)
	if err != nil {
		t.Fatalf("marshal TabsResult: %v", err)
	}
	var decodedTabsRes TabsResult
	if err := json.Unmarshal(raw, &decodedTabsRes); err != nil || !reflect.DeepEqual(decodedTabsRes, tabsRes) {
		t.Fatalf("TabsResult round-trip failed: %+v err=%v", decodedTabsRes, err)
	}

	// 7. browser_handover + events
	handoverArgs := HandoverArgs{TabID: 7, Reason: "Please solve captcha"}
	handoverCmd := HandoverCommandPayload{HandoverID: "ho-1", TabID: 7, Reason: "Please solve captcha"}
	handoverRes := HandoverResult{Status: HandoverStatusCompleted, HandoverID: "ho-1", TabID: 7, Note: "done"}
	riskPayload := RiskDetectedPayload{Reason: "captcha", URL: "https://example.com"}
	handoverReqPayload := HandoverRequestedPayload{HandoverID: "ho-1", TabID: 7, Reason: "captcha", URL: "https://example.com"}

	for _, item := range []any{handoverArgs, handoverCmd, handoverRes, riskPayload, handoverReqPayload} {
		b, err := json.Marshal(item)
		if err != nil {
			t.Fatalf("marshal handover item %T: %v", item, err)
		}
		if len(b) == 0 {
			t.Fatalf("empty JSON for %T", item)
		}
	}

	// 8. HTTP Data Plane & Handover IPC structs
	dpUploadReq := UploadRequest{ReqID: "r1", Data: "YWJj"}
	dpUploadResp := UploadResponse{OK: true, UploadID: "u1"}
	dpHandoverReq := HandoverCompleteRequest{HandoverID: "ho-1", Resumed: true, Note: "ok"}
	dpHandoverResp := HandoverCompleteResponse{OK: true}
	dpHealth := HealthResponse{OK: true}

	for _, item := range []any{dpUploadReq, dpUploadResp, dpHandoverReq, dpHandoverResp, dpHealth} {
		b, err := json.Marshal(item)
		if err != nil {
			t.Fatalf("marshal dataplane item %T: %v", item, err)
		}
		if len(b) == 0 {
			t.Fatalf("empty JSON for %T", item)
		}
	}
}

func TestErrorFormatting(t *testing.T) {
	rpcErr := NewRPCError(JSONRPCMethodNotFound, "method not found")
	if got := rpcErr.Error(); got != "jsonrpc error -32601: method not found" {
		t.Fatalf("RPCError.Error() = %q", got)
	}

	domErr := NewDomainError(ErrStaleElement, "element 5 no longer exists")
	if got := domErr.Error(); got != "ERR_STALE_ELEMENT: element 5 no longer exists" {
		t.Fatalf("DomainError.Error() = %q", got)
	}
}
