// Package native implements Chrome Native Messaging framing, dual-mode local IPC,
// session management with reqId correlation, and the Native Host stdio<->IPC relay.
package native

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"sync"
	"time"

	"github.com/workbuddy/wb-bridge/internal/protocol"
)

type nativeSession struct {
	conn      io.ReadWriteCloser
	writeMu   sync.Mutex
	mu        sync.Mutex
	pending   map[string]chan *protocol.NativeResponse
	closed    chan struct{}
	isClosed  bool
	closeOnce sync.Once
}

func newNativeSession(conn io.ReadWriteCloser) *nativeSession {
	return &nativeSession{
		conn:    conn,
		pending: make(map[string]chan *protocol.NativeResponse),
		closed:  make(chan struct{}),
	}
}

func (s *nativeSession) writeFrame(payload []byte, maxBytes int) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return WriteFrame(s.conn, payload, maxBytes)
}

func (s *nativeSession) registerPending(reqID string) (chan *protocol.NativeResponse, bool) {
	ch := make(chan *protocol.NativeResponse, 1)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.isClosed {
		return nil, false
	}
	s.pending[reqID] = ch
	return ch, true
}

func (s *nativeSession) removePending(reqID string) {
	s.mu.Lock()
	delete(s.pending, reqID)
	s.mu.Unlock()
}

func (s *nativeSession) resolvePending(resp *protocol.NativeResponse) bool {
	s.mu.Lock()
	ch, ok := s.pending[resp.ReqID]
	if ok {
		delete(s.pending, resp.ReqID)
	}
	s.mu.Unlock()
	if !ok {
		return false
	}
	select {
	case ch <- resp:
	default:
	}
	return true
}

func (s *nativeSession) close() {
	s.closeOnce.Do(func() {
		s.mu.Lock()
		s.isClosed = true
		for id := range s.pending {
			delete(s.pending, id)
		}
		s.mu.Unlock()
		close(s.closed)
		_ = s.conn.Close()
	})
}

// Host manages the active Native Messaging session (either direct stream via
// AttachConn or IPC-accepted relay sessions via ServeIPC).
type Host struct {
	logger       *slog.Logger
	events       chan *protocol.NativeEvent
	mu           sync.Mutex
	active       *nativeSession
	ln           IPCListener
	shuttingDown bool
	eventHandler func(*protocol.NativeEvent)
	connHandler  func(connected bool)
	wg           sync.WaitGroup
}

// New creates a new Host session manager. If logger is nil, logs are discarded.
func New(logger *slog.Logger) *Host {
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return &Host{
		logger: logger,
		events: make(chan *protocol.NativeEvent, 64),
	}
}

// Events returns a read-only channel delivering async NativeEvent frames from the extension.
func (h *Host) Events() <-chan *protocol.NativeEvent {
	return h.events
}

// SetEventHandler registers an optional non-blocking callback invoked when a NativeEvent arrives.
func (h *Host) SetEventHandler(fn func(*protocol.NativeEvent)) {
	h.mu.Lock()
	h.eventHandler = fn
	h.mu.Unlock()
}

// SetConnectionHandler registers an optional callback invoked when the Chrome extension connects or disconnects.
func (h *Host) SetConnectionHandler(fn func(connected bool)) {
	h.mu.Lock()
	h.connHandler = fn
	h.mu.Unlock()
}

// IsConnected reports whether a Chrome extension Native Messaging session is currently active.
func (h *Host) IsConnected() bool {
	return h.currentSession() != nil
}

// AttachConn installs conn as the active native session and starts its read loop.
// Any previously active session is closed and superseded.
func (h *Host) AttachConn(conn io.ReadWriteCloser) error {
	if conn == nil {
		return fmt.Errorf("native: nil connection")
	}
	sess, err := h.installSession(conn)
	if err != nil {
		_ = conn.Close()
		return err
	}
	go h.runSession(sess)
	return nil
}

// ServeIPC accepts relay connections from ln, pushes dataplane_config on each
// new connection, and dispatches incoming frames until ctx is canceled or Shutdown is called.
func (h *Host) ServeIPC(ctx context.Context, ln IPCListener, dpPort int, dpToken string) error {
	if ln == nil {
		return fmt.Errorf("native: nil IPC listener")
	}

	h.mu.Lock()
	if h.shuttingDown {
		h.mu.Unlock()
		_ = ln.Close()
		return fmt.Errorf("native: host is shutting down")
	}
	h.ln = ln
	h.mu.Unlock()

	stopWatch := make(chan struct{})
	defer close(stopWatch)
	go func() {
		select {
		case <-ctx.Done():
			_ = ln.Close()
			if sess := h.detachActiveIfNotShuttingDown(); sess != nil {
				if raw, err := protocol.MarshalNativeMessage(&protocol.NativeControl{Action: protocol.ControlDetachAll}); err == nil {
					_ = sess.writeFrame(raw, protocol.MaxNativeHostToExtBytes)
				}
				sess.close()
			}
		case <-stopWatch:
		}
	}()

	for {
		conn, err := ln.Accept()
		if err != nil {
			h.mu.Lock()
			shuttingDown := h.shuttingDown
			h.mu.Unlock()

			if shuttingDown || errors.Is(err, net.ErrClosed) || ctx.Err() != nil {
				if !shuttingDown && ctx.Err() != nil {
					if sess := h.detachActiveIfNotShuttingDown(); sess != nil {
						if raw, merr := protocol.MarshalNativeMessage(&protocol.NativeControl{Action: protocol.ControlDetachAll}); merr == nil {
							_ = sess.writeFrame(raw, protocol.MaxNativeHostToExtBytes)
						}
						sess.close()
					}
				}
				h.wg.Wait()
				if ctx.Err() != nil && !shuttingDown {
					return ctx.Err()
				}
				return nil
			}
			h.logger.Warn("native: ipc accept error", "err", err)
			continue
		}

		if ctx.Err() != nil {
			_ = conn.Close()
			if sess := h.detachActiveIfNotShuttingDown(); sess != nil {
				if raw, merr := protocol.MarshalNativeMessage(&protocol.NativeControl{Action: protocol.ControlDetachAll}); merr == nil {
					_ = sess.writeFrame(raw, protocol.MaxNativeHostToExtBytes)
				}
				sess.close()
			}
			h.wg.Wait()
			return ctx.Err()
		}

		sess, err := h.installSession(conn)
		if err != nil {
			_ = conn.Close()
			h.wg.Wait()
			return nil
		}

		if dpPort > 0 && dpToken != "" {
			cfgBytes, merr := protocol.MarshalNativeMessage(&protocol.NativeDataPlaneConfig{
				Port:  dpPort,
				Token: dpToken,
			})
			if merr != nil {
				h.logger.Error("native: marshal dataplane_config", "err", merr)
				h.clearSession(sess)
				h.wg.Done()
				continue
			}
			if werr := sess.writeFrame(cfgBytes, protocol.MaxNativeHostToExtBytes); werr != nil {
				h.logger.Warn("native: push dataplane_config failed", "err", werr)
				h.clearSession(sess)
				h.wg.Done()
				continue
			}
		}

		go h.runSession(sess)
	}
}

// SendRequest sends req to the active extension session and waits for the matching
// reqId response, honoring req.TimeoutMs and failing fast with ErrNativeDisconnected
// if no session is connected or the session disconnects while waiting.
func (h *Host) SendRequest(ctx context.Context, req *protocol.NativeRequest) (*protocol.NativeResponse, error) {
	if req == nil {
		return nil, fmt.Errorf("native: nil request")
	}
	if req.ReqID == "" {
		return nil, fmt.Errorf("native: request missing reqId")
	}
	if req.TimeoutMs < 0 {
		return nil, fmt.Errorf("native: negative timeoutMs %d", req.TimeoutMs)
	}

	sess := h.currentSession()
	if sess == nil {
		return nil, protocol.NewDomainError(protocol.ErrNativeDisconnected, "native extension is not connected")
	}

	reqCtx := ctx
	var cancel context.CancelFunc
	if req.TimeoutMs > 0 {
		reqCtx, cancel = context.WithTimeout(ctx, time.Duration(req.TimeoutMs)*time.Millisecond)
		defer cancel()
	}

	ch, ok := sess.registerPending(req.ReqID)
	if !ok {
		return nil, protocol.NewDomainError(protocol.ErrNativeDisconnected, "native session closed")
	}
	defer sess.removePending(req.ReqID)

	payload, err := protocol.MarshalNativeMessage(req)
	if err != nil {
		return nil, fmt.Errorf("native: marshal request %s: %w", req.ReqID, err)
	}

	if err := sess.writeFrame(payload, protocol.MaxNativeHostToExtBytes); err != nil {
		sess.close()
		return nil, protocol.NewDomainError(protocol.ErrNativeDisconnected, fmt.Sprintf("send request %s: %v", req.ReqID, err))
	}

	select {
	case resp := <-ch:
		if resp == nil {
			return nil, protocol.NewDomainError(protocol.ErrNativeDisconnected, "native session disconnected")
		}
		return resp, nil
	case <-sess.closed:
		select {
		case resp := <-ch:
			if resp != nil {
				return resp, nil
			}
		default:
		}
		return nil, protocol.NewDomainError(protocol.ErrNativeDisconnected, "native session disconnected")
	case <-reqCtx.Done():
		if errors.Is(reqCtx.Err(), context.DeadlineExceeded) {
			return nil, protocol.NewDomainError(protocol.ErrTimeout, fmt.Sprintf("request %s timed out", req.ReqID))
		}
		reqID := req.ReqID
		go func() {
			_ = h.SendCancelRequest(reqID)
		}()
		return nil, protocol.NewDomainError(protocol.ErrCanceled, fmt.Sprintf("request %s canceled: %v", req.ReqID, reqCtx.Err()))
	}
}

// SendCancelRequest sends a cancel_request control frame so the extension can abort
// an in-flight batch interaction or long wait immediately.
func (h *Host) SendCancelRequest(reqID string) error {
	if reqID == "" {
		return nil
	}
	sess := h.currentSession()
	if sess == nil {
		return nil
	}
	raw, err := protocol.MarshalNativeMessage(&protocol.NativeControl{
		Action: protocol.ControlCancelRequest,
		ReqID:  reqID,
	})
	if err != nil {
		return err
	}
	return sess.writeFrame(raw, protocol.MaxNativeHostToExtBytes)
}

// SendDataPlaneConfig pushes a dataplane_config frame on the active session.
func (h *Host) SendDataPlaneConfig(port int, token string) error {
	sess := h.currentSession()
	if sess == nil {
		return protocol.NewDomainError(protocol.ErrNativeDisconnected, "native extension is not connected")
	}
	raw, err := protocol.MarshalNativeMessage(&protocol.NativeDataPlaneConfig{
		Port:  port,
		Token: token,
	})
	if err != nil {
		return err
	}
	return sess.writeFrame(raw, protocol.MaxNativeHostToExtBytes)
}

// SendControl sends a control frame (e.g. detach_all) on the active session.
func (h *Host) SendControl(action string) error {
	sess := h.currentSession()
	if sess == nil {
		return protocol.NewDomainError(protocol.ErrNativeDisconnected, "native extension is not connected")
	}
	raw, err := protocol.MarshalNativeMessage(&protocol.NativeControl{Action: action})
	if err != nil {
		return err
	}
	return sess.writeFrame(raw, protocol.MaxNativeHostToExtBytes)
}

// Shutdown sends detach_all on the active session (if any), closes the active
// session and IPC listener, and waits for active session goroutines to exit.
func (h *Host) Shutdown(ctx context.Context) error {
	h.mu.Lock()
	h.shuttingDown = true
	sess := h.active
	h.active = nil
	ln := h.ln
	h.ln = nil
	h.mu.Unlock()

	if sess != nil {
		writeDone := make(chan struct{})
		go func() {
			defer close(writeDone)
			if raw, err := protocol.MarshalNativeMessage(&protocol.NativeControl{Action: protocol.ControlDetachAll}); err == nil {
				_ = sess.writeFrame(raw, protocol.MaxNativeHostToExtBytes)
			}
		}()
		select {
		case <-writeDone:
			// Give Named Pipe / UDS relay Pump B a brief window to read detach_all
			// before closing the server handle on Windows.
			select {
			case <-sess.closed:
			case <-time.After(25 * time.Millisecond):
			case <-ctx.Done():
			}
		case <-ctx.Done():
		case <-time.After(200 * time.Millisecond):
		}
		sess.close()
	}

	if ln != nil {
		_ = ln.Close()
	}

	done := make(chan struct{})
	go func() {
		h.wg.Wait()
		close(done)
	}()

	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (h *Host) installSession(conn io.ReadWriteCloser) (*nativeSession, error) {
	sess := newNativeSession(conn)
	h.mu.Lock()
	if h.shuttingDown {
		h.mu.Unlock()
		return nil, fmt.Errorf("native: host is shutting down")
	}
	h.wg.Add(1)
	prev := h.active
	h.active = sess
	cb := h.connHandler
	h.mu.Unlock()

	if prev != nil {
		prev.close()
	}
	if cb != nil {
		cb(true)
	}
	return sess, nil
}

func (h *Host) detachActiveIfNotShuttingDown() *nativeSession {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.shuttingDown {
		return nil
	}
	sess := h.active
	h.active = nil
	return sess
}

func (h *Host) currentSession() *nativeSession {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.active
}

func (h *Host) clearSession(sess *nativeSession) {
	sess.close()
	h.mu.Lock()
	cleared := false
	if h.active == sess {
		h.active = nil
		cleared = true
	}
	cb := h.connHandler
	h.mu.Unlock()
	if cleared && cb != nil {
		cb(false)
	}
}

func (h *Host) runSession(sess *nativeSession) {
	defer h.wg.Done()
	defer h.clearSession(sess)

	for {
		raw, err := ReadFrame(sess.conn, MaxNativeExtToHostBytes)
		if err != nil {
			if err != io.EOF && !errors.Is(err, net.ErrClosed) {
				h.logger.Debug("native: session read stopped", "err", err)
			}
			return
		}

		msg, err := protocol.UnmarshalNativeMessage(raw)
		if err != nil {
			h.logger.Warn("native: invalid frame", "err", err)
			continue
		}

		switch m := msg.(type) {
		case *protocol.NativeResponse:
			sess.resolvePending(m)

		case *protocol.NativePing:
			pongBytes, err := protocol.MarshalNativeMessage(&protocol.NativePong{})
			if err != nil {
				h.logger.Warn("native: marshal pong", "err", err)
				continue
			}
			if err := sess.writeFrame(pongBytes, protocol.MaxNativeHostToExtBytes); err != nil {
				h.logger.Warn("native: write pong failed", "err", err)
				return
			}

		case *protocol.NativeEvent:
			select {
			case h.events <- m:
			default:
				h.logger.Warn("native: event channel full, dropping", "event", m.Event)
			}
			h.mu.Lock()
			handler := h.eventHandler
			h.mu.Unlock()
			if handler != nil {
				handler(m)
			}

		default:
			h.logger.Debug("native: ignoring frame type", "type", msg.FrameType())
		}
	}
}
