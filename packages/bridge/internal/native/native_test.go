package native_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/workbuddy/wb-bridge/internal/native"
	"github.com/workbuddy/wb-bridge/internal/protocol"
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

func testIPCPath(t *testing.T, prefix string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		return fmt.Sprintf(`\\.\pipe\%s-%d`, prefix, time.Now().UnixNano())
	}
	return filepath.Join(t.TempDir(), prefix+".sock")
}

func TestCodecReadWriteFrame(t *testing.T) {
	// Valid 4-byte LE roundtrip
	var buf bytes.Buffer
	payload := []byte(`{"type":"ping"}`)
	if err := native.WriteFrame(&buf, payload, protocol.MaxNativeHostToExtBytes); err != nil {
		t.Fatalf("WriteFrame: %v", err)
	}
	rawBytes := buf.Bytes()
	if gotLen := binary.LittleEndian.Uint32(rawBytes[:4]); int(gotLen) != len(payload) {
		t.Fatalf("LE header = %d, want %d", gotLen, len(payload))
	}

	got, err := native.ReadFrame(&buf, protocol.MaxNativeHostToExtBytes)
	if err != nil {
		t.Fatalf("ReadFrame: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("ReadFrame payload = %q, want %q", got, payload)
	}

	// Reject zero-length WriteFrame & ReadFrame
	if err := native.WriteFrame(&buf, nil, 1024); err == nil {
		t.Fatal("expected WriteFrame to reject empty payload")
	}
	var zeroHdr [4]byte
	if _, err := native.ReadFrame(bytes.NewReader(zeroHdr[:]), 1024); err == nil {
		t.Fatal("expected ReadFrame to reject zero-length frame")
	}

	// Reject > maxBytes
	tooBig := bytes.Repeat([]byte("x"), 65)
	if err := native.WriteFrame(&buf, tooBig, 64); err == nil {
		t.Fatal("expected WriteFrame to reject oversized frame")
	}
	var hdr [4]byte
	binary.LittleEndian.PutUint32(hdr[:], 1025)
	if _, err := native.ReadFrame(bytes.NewReader(append(hdr[:], bytes.Repeat([]byte("a"), 1025)...)), 1024); err == nil {
		t.Fatal("expected ReadFrame to reject oversized frame")
	}

	// Truncated header & body EOF
	if _, err := native.ReadFrame(bytes.NewReader([]byte{1, 0}), 1024); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("truncated header err = %v, want ErrUnexpectedEOF", err)
	}
	binary.LittleEndian.PutUint32(hdr[:], 10)
	if _, err := native.ReadFrame(bytes.NewReader(append(hdr[:], []byte("abc")...)), 1024); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("truncated body err = %v, want ErrUnexpectedEOF", err)
	}
}

func TestHostRequestCorrelationTimeoutAndDisconnect(t *testing.T) {
	// No session connected -> ErrNativeDisconnected
	h := native.New(nil)
	_, err := h.SendRequest(context.Background(), &protocol.NativeRequest{
		ReqID:  "no-sess",
		Action: protocol.ActionTabs,
	})
	var domErr *protocol.DomainError
	if !errors.As(err, &domErr) || domErr.Code != protocol.ErrNativeDisconnected {
		t.Fatalf("expected ErrNativeDisconnected, got %v", err)
	}

	// Negative timeoutMs rejected
	if _, err := h.SendRequest(context.Background(), &protocol.NativeRequest{
		ReqID:     "neg",
		Action:    protocol.ActionTabs,
		TimeoutMs: -5,
	}); err == nil {
		t.Fatal("expected negative timeoutMs error")
	}

	bridgeConn, extConn := newPipePair()
	defer extConn.Close()
	if err := h.AttachConn(bridgeConn); err != nil {
		t.Fatalf("AttachConn: %v", err)
	}
	defer h.Shutdown(context.Background())

	// Extension reads 2 requests, replies out-of-order (req-2 before req-1), skips req-timeout
	go func() {
		var reqs []*protocol.NativeRequest
		for i := 0; i < 2; i++ {
			raw, rerr := native.ReadFrame(extConn, protocol.MaxNativeHostToExtBytes)
			if rerr != nil {
				return
			}
			msg, uerr := protocol.UnmarshalNativeMessage(raw)
			if uerr != nil {
				return
			}
			reqs = append(reqs, msg.(*protocol.NativeRequest))
		}
		// Reply in reverse order
		for i := len(reqs) - 1; i >= 0; i-- {
			respBytes, _ := protocol.MarshalNativeMessage(&protocol.NativeResponse{
				ReqID:   reqs[i].ReqID,
				OK:      true,
				Payload: json.RawMessage(fmt.Sprintf(`{"echo":"%s"}`, reqs[i].ReqID)),
			})
			_ = native.WriteFrame(extConn, respBytes, native.MaxNativeExtToHostBytes)
		}
	}()

	var wg sync.WaitGroup
	errs := make(chan error, 2)
	for _, id := range []string{"req-1", "req-2"} {
		wg.Add(1)
		go func(reqID string) {
			defer wg.Done()
			resp, rerr := h.SendRequest(context.Background(), &protocol.NativeRequest{
				ReqID:     reqID,
				Action:    protocol.ActionTabs,
				TimeoutMs: 2000,
			})
			if rerr != nil {
				errs <- rerr
				return
			}
			if resp.ReqID != reqID || !bytes.Contains(resp.Payload, []byte(reqID)) {
				errs <- fmt.Errorf("mismatched resp for %s: %+v", reqID, resp)
			}
		}(id)
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatalf("concurrent correlation error: %v", e)
	}

	// Timeout test
	go func() {
		_, _ = native.ReadFrame(extConn, protocol.MaxNativeHostToExtBytes)
		// intentionally do not reply
	}()
	_, err = h.SendRequest(context.Background(), &protocol.NativeRequest{
		ReqID:     "req-timeout",
		Action:    protocol.ActionTabs,
		TimeoutMs: 40,
	})
	if !errors.As(err, &domErr) || domErr.Code != protocol.ErrTimeout {
		t.Fatalf("expected ErrTimeout, got %v", err)
	}

	// Mid-flight disconnect test
	go func() {
		_, _ = native.ReadFrame(extConn, protocol.MaxNativeHostToExtBytes)
		_ = extConn.Close()
	}()
	_, err = h.SendRequest(context.Background(), &protocol.NativeRequest{
		ReqID:     "req-drop",
		Action:    protocol.ActionTabs,
		TimeoutMs: 2000,
	})
	if !errors.As(err, &domErr) || domErr.Code != protocol.ErrNativeDisconnected {
		t.Fatalf("expected ErrNativeDisconnected on drop, got %v", err)
	}
}

func TestHostPingPongEventsAndShutdownDetachAll(t *testing.T) {
	h := native.New(nil)

	var handlerCount atomic.Int32
	h.SetEventHandler(func(evt *protocol.NativeEvent) {
		if evt.Event == protocol.EventRiskDetected {
			handlerCount.Add(1)
		}
	})

	bridgeConn, extConn := newPipePair()
	if err := h.AttachConn(bridgeConn); err != nil {
		t.Fatalf("AttachConn: %v", err)
	}

	// Send ping -> expect pong
	pingBytes, _ := protocol.MarshalNativeMessage(&protocol.NativePing{})
	if err := native.WriteFrame(extConn, pingBytes, native.MaxNativeExtToHostBytes); err != nil {
		t.Fatalf("write ping: %v", err)
	}
	pongRaw, err := native.ReadFrame(extConn, protocol.MaxNativeHostToExtBytes)
	if err != nil {
		t.Fatalf("read pong: %v", err)
	}
	pongMsg, err := protocol.UnmarshalNativeMessage(pongRaw)
	if err != nil || pongMsg.FrameType() != protocol.FrameTypePong {
		t.Fatalf("expected pong, got %v (err=%v)", pongMsg, err)
	}

	// Send event -> expect both Events() channel and SetEventHandler callback
	tab := 42
	evtBytes, _ := protocol.MarshalNativeMessage(&protocol.NativeEvent{
		Event:   protocol.EventRiskDetected,
		TabID:   &tab,
		Payload: json.RawMessage(`{"reason":"captcha"}`),
	})
	if err := native.WriteFrame(extConn, evtBytes, native.MaxNativeExtToHostBytes); err != nil {
		t.Fatalf("write event: %v", err)
	}

	select {
	case gotEvt := <-h.Events():
		if gotEvt.Event != protocol.EventRiskDetected || gotEvt.TabID == nil || *gotEvt.TabID != 42 {
			t.Fatalf("unexpected event: %+v", gotEvt)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for event on Events()")
	}
	if handlerCount.Load() != 1 {
		t.Fatalf("event handler count = %d, want 1", handlerCount.Load())
	}

	// Shutdown sends detach_all before closing
	detachCh := make(chan string, 1)
	go func() {
		raw, rerr := native.ReadFrame(extConn, protocol.MaxNativeHostToExtBytes)
		if rerr != nil {
			return
		}
		msg, uerr := protocol.UnmarshalNativeMessage(raw)
		if uerr == nil {
			if ctrl, ok := msg.(*protocol.NativeControl); ok {
				detachCh <- ctrl.Action
			}
		}
	}()

	shutCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := h.Shutdown(shutCtx); err != nil {
		t.Fatalf("Shutdown: %v", err)
	}
	select {
	case act := <-detachCh:
		if act != protocol.ControlDetachAll {
			t.Fatalf("control action = %q, want %q", act, protocol.ControlDetachAll)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("did not receive detach_all control frame on Shutdown")
	}
}

func TestHostAttachShutdownStress(t *testing.T) {
	for i := 0; i < 30; i++ {
		h := native.New(nil)
		var wg sync.WaitGroup
		for j := 0; j < 4; j++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				c1, c2 := newPipePair()
				defer c2.Close()
				_ = h.AttachConn(c1)
			}()
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			_ = h.Shutdown(ctx)
		}()
		wg.Wait()
	}
}

func TestIPCPathListenDialReconnectAndServeIPCCancel(t *testing.T) {
	customPath := testIPCPath(t, "wb-test-ipc")
	t.Setenv(protocol.IPCEnvVar, customPath)
	if got := native.ResolveIPCPath(); got != customPath {
		t.Fatalf("ResolveIPCPath = %q, want %q", got, customPath)
	}

	ln, err := native.ListenIPC(customPath)
	if err != nil {
		t.Fatalf("ListenIPC: %v", err)
	}

	h := native.New(nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	serveErr := make(chan error, 1)
	go func() {
		serveErr <- h.ServeIPC(ctx, ln, 45678, "tok-secret")
	}()

	// Connect twice sequentially to verify reconnects work cleanly
	for attempt := 0; attempt < 2; attempt++ {
		conn, derr := native.DialIPC(ctx, customPath)
		if derr != nil {
			t.Fatalf("DialIPC attempt %d: %v", attempt, derr)
		}
		cfgRaw, rerr := native.ReadFrame(conn, protocol.MaxNativeHostToExtBytes)
		if rerr != nil {
			conn.Close()
			t.Fatalf("ReadFrame dataplane_config attempt %d: %v", attempt, rerr)
		}
		msg, uerr := protocol.UnmarshalNativeMessage(cfgRaw)
		if uerr != nil {
			conn.Close()
			t.Fatalf("UnmarshalNativeMessage attempt %d: %v", attempt, uerr)
		}
		cfg, ok := msg.(*protocol.NativeDataPlaneConfig)
		if !ok || cfg.Port != 45678 || cfg.Token != "tok-secret" {
			conn.Close()
			t.Fatalf("unexpected dataplane_config: %#v", msg)
		}
		if attempt == 0 {
			_ = conn.Close()
		} else {
			// Leave second connection open and cancel ctx without calling Shutdown()!
			// ServeIPC must unblock runSession and return cleanly without deadlocking.
			cancel()
			// Drain detach_all and observe EOF
			_, _ = native.ReadFrame(conn, protocol.MaxNativeHostToExtBytes)
			_ = conn.Close()
		}
	}

	select {
	case err := <-serveErr:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("ServeIPC err = %v, want context.Canceled", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("ServeIPC deadlocked on ctx cancellation without Shutdown")
	}
}

func TestRunRelayBidirectionalAndImmediateExitOnDetach(t *testing.T) {
	ipcPath := testIPCPath(t, "wb-test-relay")
	ln, err := native.ListenIPC(ipcPath)
	if err != nil {
		t.Fatalf("ListenIPC: %v", err)
	}

	h := native.New(nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	go func() {
		_ = h.ServeIPC(ctx, ln, 9999, "relay-token")
	}()

	// Simulate Chrome stdio pipes to RunRelay.
	// Intentionally keep extToRelay_w open to prove RunRelay exits immediately when IPC closes!
	extToRelay_r, extToRelay_w := io.Pipe()
	relayToExt_r, relayToExt_w := io.Pipe()
	defer extToRelay_w.Close()
	defer relayToExt_r.Close()

	relayDone := make(chan error, 1)
	go func() {
		relayDone <- native.RunRelay(ctx, extToRelay_r, relayToExt_w, ipcPath)
	}()

	// 1. Extension receives dataplane_config pushed on relay connect
	cfgRaw, err := native.ReadFrame(relayToExt_r, protocol.MaxNativeHostToExtBytes)
	if err != nil {
		t.Fatalf("read dataplane_config via relay: %v", err)
	}
	cfgMsg, err := protocol.UnmarshalNativeMessage(cfgRaw)
	if err != nil {
		t.Fatalf("unmarshal dataplane_config: %v", err)
	}
	if cfg := cfgMsg.(*protocol.NativeDataPlaneConfig); cfg.Port != 9999 || cfg.Token != "relay-token" {
		t.Fatalf("unexpected dataplane_config: %+v", cfg)
	}

	// 2. Extension sends ping -> receives pong through relay
	pingRaw, _ := protocol.MarshalNativeMessage(&protocol.NativePing{})
	if err := native.WriteFrame(extToRelay_w, pingRaw, native.MaxNativeExtToHostBytes); err != nil {
		t.Fatalf("write ping: %v", err)
	}
	pongRaw, err := native.ReadFrame(relayToExt_r, protocol.MaxNativeHostToExtBytes)
	if err != nil {
		t.Fatalf("read pong: %v", err)
	}
	if msg, err := protocol.UnmarshalNativeMessage(pongRaw); err != nil || msg.FrameType() != protocol.FrameTypePong {
		t.Fatalf("expected pong, got %v (err=%v)", msg, err)
	}

	// 3. Host sends request -> Extension replies through relay
	go func() {
		reqRaw, rerr := native.ReadFrame(relayToExt_r, protocol.MaxNativeHostToExtBytes)
		if rerr != nil {
			return
		}
		reqMsg, _ := protocol.UnmarshalNativeMessage(reqRaw)
		req := reqMsg.(*protocol.NativeRequest)
		respRaw, _ := protocol.MarshalNativeMessage(&protocol.NativeResponse{
			ReqID:   req.ReqID,
			OK:      true,
			Payload: json.RawMessage(`{"tabs":[]}`),
		})
		_ = native.WriteFrame(extToRelay_w, respRaw, native.MaxNativeExtToHostBytes)
	}()

	resp, err := h.SendRequest(ctx, &protocol.NativeRequest{
		ReqID:     "relay-req-1",
		Action:    protocol.ActionTabs,
		TimeoutMs: 2000,
	})
	if err != nil || !resp.OK {
		t.Fatalf("SendRequest via relay failed: resp=%+v err=%v", resp, err)
	}

	// 4. Shutdown host -> extension receives detach_all AND RunRelay exits immediately
	// even though extToRelay_w is NOT closed (extToRelay_r.Read is still blocked).
	shutCtx, shutCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer shutCancel()
	if err := h.Shutdown(shutCtx); err != nil {
		t.Fatalf("Host.Shutdown: %v", err)
	}

	ctrlRaw, err := native.ReadFrame(relayToExt_r, protocol.MaxNativeHostToExtBytes)
	if err != nil {
		t.Fatalf("read detach_all via relay: %v", err)
	}
	ctrlMsg, err := protocol.UnmarshalNativeMessage(ctrlRaw)
	if err != nil || ctrlMsg.(*protocol.NativeControl).Action != protocol.ControlDetachAll {
		t.Fatalf("expected detach_all control frame, got %v (err=%v)", ctrlMsg, err)
	}

	select {
	case rerr := <-relayDone:
		if rerr != nil {
			t.Fatalf("RunRelay returned error on clean IPC close: %v", rerr)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("RunRelay blocked on stdin instead of exiting immediately on IPC close")
	}
}
