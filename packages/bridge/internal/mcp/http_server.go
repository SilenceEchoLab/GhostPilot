package mcp

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/workbuddy/wb-bridge/internal/protocol"
)

const (
	DefaultHTTPAddr     = "127.0.0.1:19222"
	HeaderMCPSessionID  = "Mcp-Session-Id"
	maxMCPHTTPBodyBytes = 16 << 20 // 16 MiB
)

// HTTPServerOptions configures the MCP Streamable HTTP + legacy SSE transport server.
type HTTPServerOptions struct {
	Addr             string
	Token            string // Optional Bearer token; empty allows local loopback without auth
	StatusProvider   func() map[string]any
	Logger           *slog.Logger
}

type sseClient struct {
	id     string
	events chan string
	done   chan struct{}
	once   sync.Once
}

func (c *sseClient) close() {
	c.once.Do(func() {
		close(c.done)
	})
}

func (c *sseClient) push(frame string) {
	select {
	case <-c.done:
	case c.events <- frame:
	default:
		// drop if slow consumer buffer is full
	}
}

// HTTPServer exposes an MCP server simultaneously over:
//   - Streamable HTTP: POST/GET/DELETE /mcp
//   - Legacy HTTP+SSE: GET /sse + POST /messages?sessionId=<id>
//   - Health & live status: GET /health
type HTTPServer struct {
	core           *Server
	token          string
	statusProvider func() map[string]any
	logger         *slog.Logger
	srv            *http.Server
	ln             net.Listener
	addr           string

	mu       sync.RWMutex
	sessions map[string]*sseClient
}

// StartHTTPServer binds addr (default 127.0.0.1:19222) and begins serving MCP over HTTP/SSE.
func StartHTTPServer(core *Server, opts HTTPServerOptions) (*HTTPServer, error) {
	addr := strings.TrimSpace(opts.Addr)
	if addr == "" {
		addr = DefaultHTTPAddr
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}

	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, fmt.Errorf("mcp http: listen %s: %w", addr, err)
	}

	h := &HTTPServer{
		core:           core,
		token:          strings.TrimSpace(opts.Token),
		statusProvider: opts.StatusProvider,
		logger:         logger,
		ln:             ln,
		addr:           ln.Addr().String(),
		sessions:       make(map[string]*sseClient),
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/health", h.handleHealth)
	mux.HandleFunc("/mcp", h.wrapSecurity(h.handleStreamableMCP))
	mux.HandleFunc("/sse", h.wrapSecurity(h.handleLegacySSE))
	mux.HandleFunc("/messages", h.wrapSecurity(h.handleLegacyMessages))

	h.srv = &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 15 * time.Second,
	}

	go func() {
		if err := h.srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			h.logger.Error("mcp http: serve error", "err", err)
		}
	}()

	return h, nil
}

// Addr returns the actual bound host:port (useful when Addr was "127.0.0.1:0").
func (h *HTTPServer) Addr() string { return h.addr }

// BroadcastNotification pushes an MCP JSON-RPC 2.0 notification to all connected SSE clients.
func (h *HTTPServer) BroadcastNotification(method string, params any) {
	if strings.TrimSpace(method) == "" {
		return
	}
	msg := map[string]any{
		"jsonrpc": protocol.JSONRPCVersion,
		"method":  method,
	}
	if params != nil {
		msg["params"] = params
	}
	raw, err := json.Marshal(msg)
	if err != nil {
		return
	}
	frame := formatSSEMessage(raw)

	h.mu.RLock()
	for _, c := range h.sessions {
		c.push(frame)
	}
	h.mu.RUnlock()
}

// Shutdown closes active SSE sessions and gracefully shuts down the HTTP server.
func (h *HTTPServer) Shutdown(ctx context.Context) error {
	h.mu.Lock()
	for id, c := range h.sessions {
		c.close()
		delete(h.sessions, id)
	}
	h.mu.Unlock()
	return h.srv.Shutdown(ctx)
}

func (h *HTTPServer) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	payload := map[string]any{
		"ok":          true,
		"server":      protocol.MCPServerName,
		"version":     protocol.MCPServerVersion,
		"mcpEndpoint": "/mcp",
		"sseEndpoint": "/sse",
	}
	if h.core != nil && h.core.dispatcher != nil {
		payload["tools"] = len(h.core.dispatcher.Definitions())
	}
	if h.statusProvider != nil {
		for k, v := range h.statusProvider() {
			payload[k] = v
		}
	}
	writeHTTPJSON(w, http.StatusOK, payload)
}

// handleStreamableMCP implements the MCP Streamable HTTP transport (/mcp).
func (h *HTTPServer) handleStreamableMCP(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodOptions:
		w.Header().Set("Allow", "GET, POST, DELETE, OPTIONS")
		w.WriteHeader(http.StatusNoContent)
		return

	case http.MethodDelete:
		sid := strings.TrimSpace(r.Header.Get(HeaderMCPSessionID))
		if sid != "" {
			h.removeSession(sid)
		}
		w.WriteHeader(http.StatusOK)
		return

	case http.MethodGet:
		h.serveSSEStream(w, r, strings.TrimSpace(r.Header.Get(HeaderMCPSessionID)), false)
		return

	case http.MethodPost:
		r.Body = http.MaxBytesReader(w, r.Body, maxMCPHTTPBodyBytes)
		body, err := io.ReadAll(r.Body)
		if err != nil {
			writeHTTPJSON(w, http.StatusBadRequest, makeErrorResponse(json.RawMessage("null"), protocol.JSONRPCParseError, "failed to read request body"))
			return
		}
		trimmed := bytes.TrimSpace(body)
		if len(trimmed) == 0 {
			writeHTTPJSON(w, http.StatusBadRequest, makeErrorResponse(json.RawMessage("null"), protocol.JSONRPCParseError, "empty body"))
			return
		}

		sid := strings.TrimSpace(r.Header.Get(HeaderMCPSessionID))

		// Support JSON-RPC batch arrays as well as single objects.
		if trimmed[0] == '[' {
			var reqs []protocol.Request
			if err := json.Unmarshal(trimmed, &reqs); err != nil {
				writeHTTPJSON(w, http.StatusBadRequest, makeErrorResponse(json.RawMessage("null"), protocol.JSONRPCParseError, "parse error"))
				return
			}
			var resps []*protocol.Response
			for i := range reqs {
				if reqs[i].Method == "initialize" && sid == "" {
					sid = newSessionID()
				}
				if resp := h.core.ProcessRequest(r.Context(), &reqs[i], h.notifySessionOrAll(sid)); resp != nil {
					resps = append(resps, resp)
				}
			}
			if sid != "" {
				w.Header().Set(HeaderMCPSessionID, sid)
			}
			if len(resps) == 0 {
				w.WriteHeader(http.StatusAccepted)
				return
			}
			writeHTTPJSON(w, http.StatusOK, resps)
			return
		}

		var req protocol.Request
		if err := json.Unmarshal(trimmed, &req); err != nil {
			writeHTTPJSON(w, http.StatusBadRequest, makeErrorResponse(json.RawMessage("null"), protocol.JSONRPCParseError, "parse error"))
			return
		}

		if req.Method == "initialize" && sid == "" {
			sid = newSessionID()
			w.Header().Set(HeaderMCPSessionID, sid)
		} else if sid != "" {
			w.Header().Set(HeaderMCPSessionID, sid)
		}

		resp := h.core.ProcessRequest(r.Context(), &req, h.notifySessionOrAll(sid))
		if resp == nil {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		writeHTTPJSON(w, http.StatusOK, resp)

	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

// handleLegacySSE implements GET /sse (MCP 2024-11-05 HTTP+SSE transport).
func (h *HTTPServer) handleLegacySSE(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	sid := newSessionID()
	h.serveSSEStream(w, r, sid, true)
}

// handleLegacyMessages implements POST /messages?sessionId=<id>.
func (h *HTTPServer) handleLegacyMessages(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	sid := strings.TrimSpace(r.URL.Query().Get("sessionId"))
	if sid == "" {
		http.Error(w, "missing sessionId", http.StatusBadRequest)
		return
	}
	client := h.getSession(sid)
	if client == nil {
		http.Error(w, "unknown or closed sessionId", http.StatusNotFound)
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxMCPHTTPBodyBytes)
	body, err := io.ReadAll(r.Body)
	if err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	var req protocol.Request
	if err := json.Unmarshal(bytes.TrimSpace(body), &req); err != nil {
		errRaw, _ := json.Marshal(makeErrorResponse(json.RawMessage("null"), protocol.JSONRPCParseError, "parse error"))
		client.push(formatSSEMessage(errRaw))
		w.WriteHeader(http.StatusAccepted)
		return
	}

	// Process asynchronously so POST /messages responds 202 immediately per MCP SSE spec.
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
		defer cancel()
		resp := h.core.ProcessRequest(ctx, &req, h.notifySessionOrAll(sid))
		if resp != nil {
			if raw, merr := json.Marshal(resp); merr == nil {
				client.push(formatSSEMessage(raw))
			}
		}
	}()

	w.WriteHeader(http.StatusAccepted)
}

func (h *HTTPServer) serveSSEStream(w http.ResponseWriter, r *http.Request, sid string, emitEndpoint bool) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	if sid == "" {
		sid = newSessionID()
	}

	client := &sseClient{
		id:     sid,
		events: make(chan string, 64),
		done:   make(chan struct{}),
	}
	h.addSession(client)
	defer h.removeSession(sid)

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set(HeaderMCPSessionID, sid)
	w.WriteHeader(http.StatusOK)

	if emitEndpoint {
		_, _ = fmt.Fprintf(w, "event: endpoint\ndata: /messages?sessionId=%s\n\n", url.QueryEscape(sid))
	} else {
		_, _ = fmt.Fprint(w, ": connected\n\n")
	}
	flusher.Flush()

	heartbeat := time.NewTicker(25 * time.Second)
	defer heartbeat.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-client.done:
			return
		case frame := <-client.events:
			_, _ = io.WriteString(w, frame)
			flusher.Flush()
		case <-heartbeat.C:
			_, _ = io.WriteString(w, ": ping\n\n")
			flusher.Flush()
		}
	}
}

func (h *HTTPServer) notifySessionOrAll(sid string) func(method string, params any) {
	return func(method string, params any) {
		msg := map[string]any{
			"jsonrpc": protocol.JSONRPCVersion,
			"method":  method,
		}
		if params != nil {
			msg["params"] = params
		}
		raw, err := json.Marshal(msg)
		if err != nil {
			return
		}
		frame := formatSSEMessage(raw)
		if sid != "" {
			if c := h.getSession(sid); c != nil {
				c.push(frame)
				return
			}
		}
		h.BroadcastNotification(method, params)
	}
}

func (h *HTTPServer) wrapSecurity(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		// Reject cross-origin requests from remote web pages (DNS rebinding / CSRF guard).
		if origin := strings.TrimSpace(r.Header.Get("Origin")); origin != "" {
			if !isLocalOrigin(origin) {
				http.Error(w, "forbidden origin", http.StatusForbidden)
				return
			}
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
			w.Header().Set("Access-Control-Expose-Headers", "Mcp-Session-Id")
		}

		if r.Method != http.MethodOptions && h.token != "" {
			auth := strings.TrimSpace(r.Header.Get("Authorization"))
			var provided string
			if len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
				provided = strings.TrimSpace(auth[7:])
			}
			if provided == "" || subtle.ConstantTimeCompare([]byte(provided), []byte(h.token)) != 1 {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
		}

		next(w, r)
	}
}

func (h *HTTPServer) addSession(c *sseClient) {
	h.mu.Lock()
	if prev, ok := h.sessions[c.id]; ok {
		prev.close()
	}
	h.sessions[c.id] = c
	h.mu.Unlock()
}

func (h *HTTPServer) getSession(sid string) *sseClient {
	h.mu.RLock()
	c := h.sessions[sid]
	h.mu.RUnlock()
	return c
}

func (h *HTTPServer) removeSession(sid string) {
	h.mu.Lock()
	if c, ok := h.sessions[sid]; ok {
		c.close()
		delete(h.sessions, sid)
	}
	h.mu.Unlock()
}

func isLocalOrigin(origin string) bool {
	u, err := url.Parse(origin)
	if err != nil {
		return false
	}
	if u.Scheme == "chrome-extension" {
		return true
	}
	host := strings.ToLower(u.Hostname())
	return host == "localhost" || host == "127.0.0.1" || host == "::1"
}

func formatSSEMessage(jsonBytes []byte) string {
	return "event: message\ndata: " + string(jsonBytes) + "\n\n"
}

func newSessionID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return "mcp_" + hex.EncodeToString(b)
}

func writeHTTPJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
}
