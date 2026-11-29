// Package dataplane implements the local loopback HTTP server used to transfer
// payloads larger than 512 KiB (e.g. screenshots) and handover completion IPC
// notifications between the extension/CLI and wb-bridge.
package dataplane

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/workbuddy/wb-bridge/internal/protocol"
)

const defaultMaxUploadBytes int64 = 16 << 20 // 16 MiB

// Upload holds a single pending payload uploaded by the extension.
type Upload struct {
	UploadID  string
	ReqID     string
	Data      []byte
	CreatedAt time.Time
}

type uploadEntry struct {
	upload *Upload
	timer  *time.Timer
}

// Option configures a dataplane Server.
type Option func(*Server)

// WithUploadTTL overrides the upload retention duration (default 60s).
func WithUploadTTL(d time.Duration) Option {
	return func(s *Server) {
		if d > 0 {
			s.uploadTTL = d
		}
	}
}

// WithMaxUploadBytes overrides the maximum accepted HTTP body size (default 16 MiB).
func WithMaxUploadBytes(n int64) Option {
	return func(s *Server) {
		if n > 0 {
			s.maxUploadBytes = n
		}
	}
}

// Server is the loopback HTTP data-plane service.
type Server struct {
	token          string
	port           int
	logger         *slog.Logger
	mux            *http.ServeMux
	srv            *http.Server
	uploadTTL      time.Duration
	maxUploadBytes int64

	uploadSeq atomic.Uint64

	mu              sync.Mutex
	closed          bool
	uploads         map[string]*uploadEntry
	handovers       map[string]chan protocol.HandoverCompleteRequest
	handoverHandler http.HandlerFunc
	shutdownCh      chan struct{}
	shutdownOnce    sync.Once
}

// New creates and starts the data-plane server on 127.0.0.1:0.
// If logger is nil, logs are discarded.
func New(logger *slog.Logger, opts ...Option) (*Server, error) {
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}

	token, err := randomToken()
	if err != nil {
		return nil, fmt.Errorf("dataplane: generate token: %w", err)
	}

	ln, err := net.Listen("tcp", protocol.DataPlaneHost+":0")
	if err != nil {
		return nil, fmt.Errorf("dataplane: listen: %w", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port

	s := &Server{
		token:          token,
		port:           port,
		logger:         logger,
		uploadTTL:      protocol.DataPlaneUploadTTLSeconds * time.Second,
		maxUploadBytes: defaultMaxUploadBytes,
		uploads:        make(map[string]*uploadEntry),
		handovers:      make(map[string]chan protocol.HandoverCompleteRequest),
		shutdownCh:     make(chan struct{}),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(s)
		}
	}

	mux := http.NewServeMux()
	mux.HandleFunc(protocol.DataPlaneRouteHealth, s.handleHealth)
	mux.Handle(protocol.DataPlaneRouteUpload, s.authMiddleware(http.HandlerFunc(s.handleUpload)))
	mux.Handle(protocol.DataPlaneRouteHandoverComplete, s.authMiddleware(http.HandlerFunc(s.handleHandoverComplete)))

	s.mux = mux
	s.srv = &http.Server{Handler: mux}
	go func() {
		if err := s.srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			s.logger.Error("dataplane: serve error", "err", err)
		}
	}()
	return s, nil
}

// Port returns the listening port.
func (s *Server) Port() int { return s.port }

// Token returns the 256-bit hex bearer token the extension must present.
func (s *Server) Token() string { return s.token }

// RegisterHandoverHandler registers an optional custom handler for /ipc/handover_complete.
func (s *Server) RegisterHandoverHandler(h http.HandlerFunc) {
	s.mu.Lock()
	s.handoverHandler = h
	s.mu.Unlock()
}

// ServeMux returns the underlying HTTP ServeMux.
func (s *Server) ServeMux() *http.ServeMux {
	return s.mux
}

// ConsumeUpload atomically removes and returns a pending upload by uploadId,
// stopping its TTL eviction timer. Returns (nil, false) if not found or expired.
func (s *Server) ConsumeUpload(uploadID string) (*Upload, bool) {
	s.mu.Lock()
	entry, ok := s.uploads[uploadID]
	if ok {
		delete(s.uploads, uploadID)
	}
	s.mu.Unlock()
	if !ok {
		return nil, false
	}
	if entry.timer != nil {
		entry.timer.Stop()
	}
	return entry.upload, true
}

// PopUpload removes and returns a pending upload payload by uploadId.
// Returns nil if no upload is pending.
func (s *Server) PopUpload(uploadID string) *Upload {
	up, ok := s.ConsumeUpload(uploadID)
	if !ok {
		return nil
	}
	return up
}

// RegisterHandover registers a buffered channel for a pending handoverId.
// If already registered, the existing channel is returned.
func (s *Server) RegisterHandover(handoverID string) <-chan protocol.HandoverCompleteRequest {
	s.mu.Lock()
	defer s.mu.Unlock()
	if ch, ok := s.handovers[handoverID]; ok {
		return ch
	}
	ch := make(chan protocol.HandoverCompleteRequest, 1)
	if s.closed {
		close(ch)
		return ch
	}
	s.handovers[handoverID] = ch
	return ch
}

// UnregisterHandover removes a pending handover waiter without closing its channel.
func (s *Server) UnregisterHandover(handoverID string) {
	s.mu.Lock()
	delete(s.handovers, handoverID)
	s.mu.Unlock()
}

// CompleteHandover delivers a handover completion signal to the waiting caller.
// Returns true if a registered waiter was found and notified.
func (s *Server) CompleteHandover(req protocol.HandoverCompleteRequest) bool {
	s.mu.Lock()
	ch, ok := s.handovers[req.HandoverID]
	if ok {
		delete(s.handovers, req.HandoverID)
		select {
		case ch <- req:
		default:
		}
	}
	s.mu.Unlock()
	return ok
}

// WaitHandover waits for handoverID to complete via CompleteHandover or until
// ctx is canceled or the server shuts down.
func (s *Server) WaitHandover(ctx context.Context, handoverID string) (protocol.HandoverCompleteRequest, error) {
	ch := s.RegisterHandover(handoverID)
	defer s.UnregisterHandover(handoverID)

	select {
	case req, ok := <-ch:
		if !ok {
			return protocol.HandoverCompleteRequest{}, fmt.Errorf("dataplane: server shut down")
		}
		return req, nil
	case <-s.shutdownCh:
		return protocol.HandoverCompleteRequest{}, fmt.Errorf("dataplane: server shut down")
	case <-ctx.Done():
		return protocol.HandoverCompleteRequest{}, ctx.Err()
	}
}

// Shutdown cancels all upload TTL timers, unblocks pending handover waiters,
// and gracefully shuts down the HTTP server.
func (s *Server) Shutdown(ctx context.Context) error {
	s.mu.Lock()
	s.closed = true
	for id, entry := range s.uploads {
		if entry.timer != nil {
			entry.timer.Stop()
		}
		delete(s.uploads, id)
	}
	for id := range s.handovers {
		delete(s.handovers, id)
	}
	s.mu.Unlock()

	s.shutdownOnce.Do(func() {
		close(s.shutdownCh)
	})
	return s.srv.Shutdown(ctx)
}

func (s *Server) evictUpload(uploadID string, target *uploadEntry) {
	s.mu.Lock()
	if cur, ok := s.uploads[uploadID]; ok && cur == target {
		delete(s.uploads, uploadID)
	}
	s.mu.Unlock()
}

// --- handlers ---

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	writeJSON(w, http.StatusOK, protocol.HealthResponse{OK: true})
}

func (s *Server) handleUpload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, s.maxUploadBytes)

	contentType := strings.ToLower(r.Header.Get("Content-Type"))
	headerReqID := strings.TrimSpace(r.Header.Get(protocol.HeaderReqID))

	var reqID string
	var raw []byte

	if strings.Contains(contentType, "application/json") || headerReqID == "" {
		var req protocol.UploadRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			var maxErr *http.MaxBytesError
			if errors.As(err, &maxErr) {
				writeJSONError(w, http.StatusRequestEntityTooLarge, "payload too large")
				return
			}
			writeJSONError(w, http.StatusBadRequest, "bad request")
			return
		}
		reqID = strings.TrimSpace(req.ReqID)
		if reqID == "" || req.Data == "" {
			writeJSONError(w, http.StatusBadRequest, "missing reqId or data")
			return
		}
		b64Data := req.Data
		if strings.HasPrefix(b64Data, "data:") {
			idx := strings.Index(b64Data, ";base64,")
			if idx < 0 {
				writeJSONError(w, http.StatusBadRequest, "invalid data url")
				return
			}
			b64Data = b64Data[idx+len(";base64,"):]
		}
		decoded, err := base64.StdEncoding.DecodeString(b64Data)
		if err != nil || len(decoded) == 0 {
			writeJSONError(w, http.StatusBadRequest, "invalid base64")
			return
		}
		raw = decoded
	} else {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			var maxErr *http.MaxBytesError
			if errors.As(err, &maxErr) {
				writeJSONError(w, http.StatusRequestEntityTooLarge, "payload too large")
				return
			}
			writeJSONError(w, http.StatusBadRequest, "bad request")
			return
		}
		if len(body) == 0 {
			writeJSONError(w, http.StatusBadRequest, "empty upload body")
			return
		}
		reqID = headerReqID
		raw = body
	}

	uploadID := fmt.Sprintf("upl_%d", s.uploadSeq.Add(1))
	entry := &uploadEntry{
		upload: &Upload{
			UploadID:  uploadID,
			ReqID:     reqID,
			Data:      raw,
			CreatedAt: time.Now(),
		},
	}

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		writeJSONError(w, http.StatusServiceUnavailable, "server closed")
		return
	}
	entry.timer = time.AfterFunc(s.uploadTTL, func() {
		s.evictUpload(uploadID, entry)
	})
	s.uploads[uploadID] = entry
	s.mu.Unlock()

	writeJSON(w, http.StatusOK, protocol.UploadResponse{OK: true, UploadID: uploadID})
}

func (s *Server) handleHandoverComplete(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	custom := s.handoverHandler
	s.mu.Unlock()
	if custom != nil {
		custom(w, r)
		return
	}

	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, s.maxUploadBytes)

	var wire struct {
		HandoverID string `json:"handoverId"`
		Resumed    *bool  `json:"resumed"`
		Note       string `json:"note,omitempty"`
	}
	if err := json.NewDecoder(r.Body).Decode(&wire); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeJSONError(w, http.StatusRequestEntityTooLarge, "payload too large")
			return
		}
		writeJSONError(w, http.StatusBadRequest, "bad request")
		return
	}

	handoverID := strings.TrimSpace(wire.HandoverID)
	if handoverID == "" || wire.Resumed == nil {
		writeJSONError(w, http.StatusBadRequest, "missing handoverId or resumed")
		return
	}

	s.CompleteHandover(protocol.HandoverCompleteRequest{
		HandoverID: handoverID,
		Resumed:    *wire.Resumed,
		Note:       wire.Note,
	})
	writeJSON(w, http.StatusOK, protocol.HandoverCompleteResponse{OK: true})
}

func (s *Server) authMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.isAuthorized(r) {
			writeJSONError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) isAuthorized(r *http.Request) bool {
	if tok := r.Header.Get(protocol.HeaderToken); tok != "" {
		if subtle.ConstantTimeCompare([]byte(tok), []byte(s.token)) == 1 {
			return true
		}
	}
	if auth := r.Header.Get("Authorization"); len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
		bearer := strings.TrimSpace(auth[7:])
		if bearer != "" && subtle.ConstantTimeCompare([]byte(bearer), []byte(s.token)) == 1 {
			return true
		}
	}
	return false
}

// --- helpers ---

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeJSONError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]any{"ok": false, "error": msg})
}

func randomToken() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}
