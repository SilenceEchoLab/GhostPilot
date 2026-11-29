package dataplane_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/workbuddy/wb-bridge/internal/dataplane"
	"github.com/workbuddy/wb-bridge/internal/protocol"
)

func baseURL(srv *dataplane.Server) string {
	return fmt.Sprintf("http://127.0.0.1:%d", srv.Port())
}

func TestServerTokenAndHealth(t *testing.T) {
	srv, err := dataplane.New(nil)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer srv.Shutdown(context.Background())

	if srv.Port() <= 0 || srv.Port() > 65535 {
		t.Fatalf("invalid port: %d", srv.Port())
	}

	tok := srv.Token()
	if len(tok) != 64 {
		t.Fatalf("token length = %d, want 64 hex chars", len(tok))
	}
	if tok != strings.ToLower(tok) {
		t.Fatalf("token not lowercase hex: %q", tok)
	}
	raw, err := hex.DecodeString(tok)
	if err != nil || len(raw) != 32 {
		t.Fatalf("token decode failed (len=%d, err=%v)", len(raw), err)
	}

	// Unauthenticated GET /health -> 200 {"ok":true}
	resp, err := http.Get(baseURL(srv) + protocol.DataPlaneRouteHealth)
	if err != nil {
		t.Fatalf("GET /health: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /health status = %d, want 200", resp.StatusCode)
	}
	var health protocol.HealthResponse
	if err := json.NewDecoder(resp.Body).Decode(&health); err != nil || !health.OK {
		t.Fatalf("GET /health body invalid: %+v, err=%v", health, err)
	}

	// POST /health -> 405
	postResp, err := http.Post(baseURL(srv)+protocol.DataPlaneRouteHealth, "application/json", nil)
	if err != nil {
		t.Fatalf("POST /health: %v", err)
	}
	postResp.Body.Close()
	if postResp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("POST /health status = %d, want 405", postResp.StatusCode)
	}
}

func TestAuthMatrixAndUploadModes(t *testing.T) {
	srv, err := dataplane.New(nil)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer srv.Shutdown(context.Background())

	client := &http.Client{Timeout: 5 * time.Second}
	uploadURL := baseURL(srv) + protocol.DataPlaneRouteUpload

	// 1. Missing auth -> 401 {"ok":false,"error":"unauthorized"}
	reqNoAuth, _ := http.NewRequest(http.MethodPost, uploadURL, strings.NewReader(`{"reqId":"r1","data":"AQID"}`))
	reqNoAuth.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(reqNoAuth)
	if err != nil {
		t.Fatalf("no-auth request: %v", err)
	}
	bodyBytes, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("missing auth status = %d, want 401", resp.StatusCode)
	}
	var errPayload map[string]any
	if err := json.Unmarshal(bodyBytes, &errPayload); err != nil || errPayload["ok"] != false || errPayload["error"] != "unauthorized" {
		t.Fatalf("unexpected 401 body: %s", string(bodyBytes))
	}

	// 2. Wrong token -> 401
	reqBadTok, _ := http.NewRequest(http.MethodPost, uploadURL, strings.NewReader(`{"reqId":"r1","data":"AQID"}`))
	reqBadTok.Header.Set("Authorization", "Bearer deadbeef")
	respBad, _ := client.Do(reqBadTok)
	respBad.Body.Close()
	if respBad.StatusCode != http.StatusUnauthorized {
		t.Fatalf("bad token status = %d, want 401", respBad.StatusCode)
	}

	// 3. JSON upload with Authorization: Bearer (including data:image/png;base64, prefix)
	payloadBytes := []byte("hello-png-binary-payload")
	dataURL := "data:image/png;base64," + base64.StdEncoding.EncodeToString(payloadBytes)
	jsonBody, _ := json.Marshal(protocol.UploadRequest{ReqID: "req-json-1", Data: dataURL})
	reqBearer, _ := http.NewRequest(http.MethodPost, uploadURL, bytes.NewReader(jsonBody))
	reqBearer.Header.Set("Content-Type", "application/json")
	reqBearer.Header.Set("Authorization", "bearer "+srv.Token()) // case-insensitive scheme
	respOK1, err := client.Do(reqBearer)
	if err != nil {
		t.Fatalf("bearer upload: %v", err)
	}
	var upResp1 protocol.UploadResponse
	_ = json.NewDecoder(respOK1.Body).Decode(&upResp1)
	respOK1.Body.Close()
	if respOK1.StatusCode != http.StatusOK || !upResp1.OK || upResp1.UploadID == "" {
		t.Fatalf("bearer upload failed: status=%d resp=%+v", respOK1.StatusCode, upResp1)
	}

	got1, ok := srv.ConsumeUpload(upResp1.UploadID)
	if !ok || got1.ReqID != "req-json-1" || !bytes.Equal(got1.Data, payloadBytes) {
		t.Fatalf("ConsumeUpload mismatch: ok=%v got=%+v", ok, got1)
	}
	if _, ok2 := srv.ConsumeUpload(upResp1.UploadID); ok2 {
		t.Fatal("expected second ConsumeUpload to return false")
	}

	// 4. Raw upload with X-WB-Token + X-WB-ReqId
	rawBytes := []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a}
	reqRaw, _ := http.NewRequest(http.MethodPost, uploadURL, bytes.NewReader(rawBytes))
	reqRaw.Header.Set("Content-Type", "application/octet-stream")
	reqRaw.Header.Set(protocol.HeaderToken, srv.Token())
	reqRaw.Header.Set(protocol.HeaderReqID, "req-raw-2")
	respOK2, err := client.Do(reqRaw)
	if err != nil {
		t.Fatalf("raw upload: %v", err)
	}
	var upResp2 protocol.UploadResponse
	_ = json.NewDecoder(respOK2.Body).Decode(&upResp2)
	respOK2.Body.Close()
	if respOK2.StatusCode != http.StatusOK || !upResp2.OK || upResp2.UploadID == "" {
		t.Fatalf("raw upload failed: status=%d resp=%+v", respOK2.StatusCode, upResp2)
	}

	got2 := srv.PopUpload(upResp2.UploadID)
	if got2 == nil || got2.ReqID != "req-raw-2" || !bytes.Equal(got2.Data, rawBytes) {
		t.Fatalf("PopUpload mismatch: got=%+v", got2)
	}
	if srv.PopUpload(upResp2.UploadID) != nil {
		t.Fatal("expected second PopUpload to return nil")
	}

	// 5. Invalid payloads -> 400
	for _, tc := range []struct {
		name string
		body string
		ct   string
		req  string
	}{
		{"missing reqId", `{"reqId":"","data":"AQID"}`, "application/json", ""},
		{"invalid base64", `{"reqId":"r1","data":"!!!not-b64!!!"}`, "application/json", ""},
		{"empty raw body", ``, "application/octet-stream", "r-empty"},
	} {
		r, _ := http.NewRequest(http.MethodPost, uploadURL, strings.NewReader(tc.body))
		r.Header.Set("Content-Type", tc.ct)
		r.Header.Set(protocol.HeaderToken, srv.Token())
		if tc.req != "" {
			r.Header.Set(protocol.HeaderReqID, tc.req)
		}
		res, err := client.Do(r)
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusBadRequest {
			t.Errorf("%s: status = %d, want 400", tc.name, res.StatusCode)
		}
	}
}

func TestUploadSizeLimitAndTTLEviction(t *testing.T) {
	srv, err := dataplane.New(nil, dataplane.WithMaxUploadBytes(128), dataplane.WithUploadTTL(40*time.Millisecond))
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer srv.Shutdown(context.Background())

	client := &http.Client{Timeout: 5 * time.Second}
	uploadURL := baseURL(srv) + protocol.DataPlaneRouteUpload

	// Oversized -> 413
	bigBody := bytes.Repeat([]byte("A"), 256)
	reqBig, _ := http.NewRequest(http.MethodPost, uploadURL, bytes.NewReader(bigBody))
	reqBig.Header.Set(protocol.HeaderToken, srv.Token())
	reqBig.Header.Set(protocol.HeaderReqID, "req-big")
	respBig, err := client.Do(reqBig)
	if err != nil {
		t.Fatalf("oversized upload: %v", err)
	}
	respBig.Body.Close()
	if respBig.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized status = %d, want 413", respBig.StatusCode)
	}

	// Valid small upload -> available immediately, evicted after TTL
	reqSmall, _ := http.NewRequest(http.MethodPost, uploadURL, strings.NewReader("small-bytes"))
	reqSmall.Header.Set(protocol.HeaderToken, srv.Token())
	reqSmall.Header.Set(protocol.HeaderReqID, "req-ttl")
	respSmall, err := client.Do(reqSmall)
	if err != nil {
		t.Fatalf("small upload: %v", err)
	}
	var upResp protocol.UploadResponse
	_ = json.NewDecoder(respSmall.Body).Decode(&upResp)
	respSmall.Body.Close()
	if respSmall.StatusCode != http.StatusOK {
		t.Fatalf("small upload status = %d, want 200", respSmall.StatusCode)
	}

	time.Sleep(120 * time.Millisecond)
	if _, ok := srv.ConsumeUpload(upResp.UploadID); ok {
		t.Fatalf("expected upload %s to be evicted after TTL", upResp.UploadID)
	}
}

func TestHandoverCompleteAndWaitCoordinator(t *testing.T) {
	srv, err := dataplane.New(nil)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer srv.Shutdown(context.Background())

	client := &http.Client{Timeout: 5 * time.Second}
	hoURL := baseURL(srv) + protocol.DataPlaneRouteHandoverComplete

	// Unauthenticated -> 401
	reqUnauth, _ := http.NewRequest(http.MethodPost, hoURL, strings.NewReader(`{"handoverId":"h1","resumed":true}`))
	respUnauth, _ := client.Do(reqUnauth)
	respUnauth.Body.Close()
	if respUnauth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauth handover_complete status = %d, want 401", respUnauth.StatusCode)
	}

	// Missing resumed boolean -> 400
	reqBad, _ := http.NewRequest(http.MethodPost, hoURL, strings.NewReader(`{"handoverId":"h1"}`))
	reqBad.Header.Set("Authorization", "Bearer "+srv.Token())
	respBad, _ := client.Do(reqBad)
	respBad.Body.Close()
	if respBad.StatusCode != http.StatusBadRequest {
		t.Fatalf("missing resumed status = %d, want 400", respBad.StatusCode)
	}

	// Concurrent WaitHandover unblocked by POST /ipc/handover_complete
	srv.RegisterHandover("ho-123")
	waitCh := make(chan protocol.HandoverCompleteRequest, 1)
	waitErr := make(chan error, 1)
	go func() {
		res, werr := srv.WaitHandover(context.Background(), "ho-123")
		if werr != nil {
			waitErr <- werr
			return
		}
		waitCh <- res
	}()

	reqOK, _ := http.NewRequest(http.MethodPost, hoURL, strings.NewReader(`{"handoverId":"ho-123","resumed":true,"note":"captcha solved"}`))
	reqOK.Header.Set("Content-Type", "application/json")
	reqOK.Header.Set("Authorization", "Bearer "+srv.Token())
	respOK, err := client.Do(reqOK)
	if err != nil {
		t.Fatalf("handover_complete POST: %v", err)
	}
	respOK.Body.Close()
	if respOK.StatusCode != http.StatusOK {
		t.Fatalf("handover_complete status = %d, want 200", respOK.StatusCode)
	}

	select {
	case err := <-waitErr:
		t.Fatalf("WaitHandover failed: %v", err)
	case res := <-waitCh:
		if !res.Resumed || res.HandoverID != "ho-123" || res.Note != "captcha solved" {
			t.Fatalf("unexpected WaitHandover result: %+v", res)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for WaitHandover")
	}

	// Context cancellation cleans up waiter
	cancelCtx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	if _, err := srv.WaitHandover(cancelCtx, "ho-cancel"); err == nil {
		t.Fatal("expected WaitHandover to fail on context timeout")
	}

	// Custom RegisterHandoverHandler override
	called := make(chan bool, 1)
	srv.RegisterHandoverHandler(func(w http.ResponseWriter, r *http.Request) {
		called <- true
		w.WriteHeader(http.StatusAccepted)
	})
	reqCustom, _ := http.NewRequest(http.MethodPost, hoURL, strings.NewReader(`{}`))
	reqCustom.Header.Set(protocol.HeaderToken, srv.Token())
	respCustom, err := client.Do(reqCustom)
	if err != nil {
		t.Fatalf("custom handler POST: %v", err)
	}
	respCustom.Body.Close()
	if respCustom.StatusCode != http.StatusAccepted {
		t.Fatalf("custom handler status = %d, want 202", respCustom.StatusCode)
	}
	select {
	case <-called:
	default:
		t.Fatal("custom handover handler was not invoked")
	}
}
