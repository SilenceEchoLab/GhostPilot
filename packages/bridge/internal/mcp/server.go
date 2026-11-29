// Package mcp implements a JSON-RPC 2.0 MCP server that communicates with the
// Harness over stdio and dispatches tool calls and resource reads to the native bridge.
package mcp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/workbuddy/wb-bridge/internal/protocol"
)

// ToolDispatcher decouples mcp.Server from *tools.Dispatcher for unit testing.
// *tools.Dispatcher satisfies this interface without modification.
type ToolDispatcher interface {
	Definitions() []protocol.ToolDefinition
	Call(ctx context.Context, name string, rawArgs json.RawMessage) (*protocol.CallToolResult, error)
}

// ResourceProvider is an optional interface that a ToolDispatcher may also implement
// to expose MCP Resources (resources/list and resources/read).
type ResourceProvider interface {
	ListResources() []protocol.ResourceDefinition
	ReadResource(ctx context.Context, uri string) (*protocol.ReadResourceResult, error)
}

// ProgressFunc reports incremental progress for a long-running tool call.
type ProgressFunc func(progress, total float64, message string)

type progressCtxKey struct{}

// WithProgress attaches a progress reporter to ctx.
func WithProgress(ctx context.Context, fn ProgressFunc) context.Context {
	if fn == nil {
		return ctx
	}
	return context.WithValue(ctx, progressCtxKey{}, fn)
}

// ReportProgress invokes the progress reporter stored in ctx, if any.
func ReportProgress(ctx context.Context, progress, total float64, message string) {
	if ctx == nil {
		return
	}
	if fn, ok := ctx.Value(progressCtxKey{}).(ProgressFunc); ok && fn != nil {
		fn(progress, total, message)
	}
}

// Server is the MCP stdio JSON-RPC 2.0 server.
type Server struct {
	dispatcher  ToolDispatcher
	logger      *slog.Logger
	in          io.Reader
	out         io.Writer
	outMu       sync.Mutex
	outEnc      *json.Encoder
	initialized atomic.Bool

	inflightMu sync.Mutex
	inflight   map[string]context.CancelFunc
}

// New creates a new MCP server that reads from stdin / writes to stdout.
// If logger is nil, logs are written to stderr.
func New(dispatcher ToolDispatcher, logger *slog.Logger) *Server {
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	}
	return NewWithIO(os.Stdin, os.Stdout, dispatcher, logger)
}

// NewWithIO creates a server with custom reader/writer (for testing).
// If logger is nil, logs are discarded.
func NewWithIO(r io.Reader, w io.Writer, dispatcher ToolDispatcher, logger *slog.Logger) *Server {
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	return &Server{
		dispatcher: dispatcher,
		logger:     logger,
		in:         r,
		out:        w,
		outEnc:     enc,
		inflight:   make(map[string]context.CancelFunc),
	}
}

// Run reads newline-delimited JSON-RPC 2.0 messages from stdin until ctx is
// canceled or EOF, draining all in-flight request handlers before returning.
func (s *Server) Run(ctx context.Context) error {
	scanner := bufio.NewScanner(s.in)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)

	var wg sync.WaitGroup
	defer wg.Wait()

	for scanner.Scan() {
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}

		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}

		var req protocol.Request
		if err := json.Unmarshal(line, &req); err != nil {
			s.sendError(json.RawMessage("null"), protocol.JSONRPCParseError, "parse error")
			continue
		}

		if err := validateRequest(&req); err != nil {
			if !req.IsNotification() {
				id := req.ID
				if !isValidRequestID(id) {
					id = json.RawMessage("null")
				}
				s.sendError(id, protocol.JSONRPCInvalidRequest, err.Error())
			}
			continue
		}

		// Handle notifications/cancelled synchronously so it immediately cancels in-flight calls.
		if req.Method == "notifications/cancelled" && req.IsNotification() {
			s.handleCancelled(&req)
			continue
		}

		reqCopy := req
		wg.Add(1)
		go func() {
			defer wg.Done()
			s.handleRequest(ctx, &reqCopy)
		}()
	}

	if err := scanner.Err(); err != nil && !errors.Is(err, io.EOF) {
		return fmt.Errorf("mcp: scan: %w", err)
	}
	return nil
}

func validateRequest(req *protocol.Request) error {
	if req.JSONRPC != protocol.JSONRPCVersion {
		return fmt.Errorf("invalid jsonrpc version %q", req.JSONRPC)
	}
	if strings.TrimSpace(req.Method) == "" {
		return fmt.Errorf("missing method")
	}
	if !req.IsNotification() && !isValidRequestID(req.ID) {
		return fmt.Errorf("invalid request id")
	}
	return nil
}

func isValidRequestID(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return false
	}
	var v any
	if err := json.Unmarshal(trimmed, &v); err != nil {
		return false
	}
	switch v.(type) {
	case nil, string, float64:
		return true
	default:
		return false
	}
}

func normalizeIDKey(raw json.RawMessage) string {
	return string(bytes.TrimSpace(raw))
}

func (s *Server) registerInflight(id json.RawMessage, cancel context.CancelFunc) string {
	key := normalizeIDKey(id)
	if key == "" {
		return ""
	}
	s.inflightMu.Lock()
	s.inflight[key] = cancel
	s.inflightMu.Unlock()
	return key
}

func (s *Server) unregisterInflight(key string) {
	if key == "" {
		return
	}
	s.inflightMu.Lock()
	delete(s.inflight, key)
	s.inflightMu.Unlock()
}

func (s *Server) handleCancelled(req *protocol.Request) {
	if len(bytes.TrimSpace(req.Params)) == 0 {
		return
	}
	var params protocol.CancelledNotificationParams
	if err := json.Unmarshal(req.Params, &params); err != nil {
		return
	}
	key := normalizeIDKey(params.RequestID)
	if key == "" {
		return
	}
	s.inflightMu.Lock()
	cancel, ok := s.inflight[key]
	if ok {
		delete(s.inflight, key)
	}
	s.inflightMu.Unlock()
	if ok && cancel != nil {
		s.logger.Info("mcp: canceling in-flight request", "requestId", key, "reason", params.Reason)
		cancel()
	}
}

// ProcessRequest executes a single validated JSON-RPC 2.0 MCP request and returns
// its Response (or nil for notifications). Both stdio and Streamable HTTP/SSE transports
// share this exact dispatch path.
func (s *Server) ProcessRequest(ctx context.Context, req *protocol.Request, notifyFn func(method string, params any)) *protocol.Response {
	if err := validateRequest(req); err != nil {
		if req.IsNotification() {
			return nil
		}
		id := req.ID
		if !isValidRequestID(id) {
			id = json.RawMessage("null")
		}
		return makeErrorResponse(id, protocol.JSONRPCInvalidRequest, err.Error())
	}

	if req.Method == "notifications/cancelled" && req.IsNotification() {
		s.handleCancelled(req)
		return nil
	}

	switch req.Method {
	case "initialize":
		if req.IsNotification() {
			return nil
		}
		s.initialized.Store(true)
		caps := protocol.ServerCapabilities{
			Tools: &protocol.ToolsCapability{ListChanged: false},
		}
		if _, ok := s.dispatcher.(ResourceProvider); ok {
			caps.Resources = &protocol.ResourcesCapability{
				Subscribe:   false,
				ListChanged: true,
			}
		}
		return makeResultResponse(req.ID, protocol.InitializeResult{
			ProtocolVersion: protocol.MCPProtocolVersion,
			Capabilities:    caps,
			ServerInfo: protocol.ServerInfo{
				Name:    protocol.MCPServerName,
				Version: protocol.MCPServerVersion,
			},
		})

	case "notifications/initialized", "initialized":
		if !req.IsNotification() {
			return makeErrorResponse(req.ID, protocol.JSONRPCInvalidRequest, "initialized notification must not include id")
		}
		return nil

	case "ping":
		if req.IsNotification() {
			return nil
		}
		return makeResultResponse(req.ID, map[string]any{})

	case "tools/list":
		if req.IsNotification() {
			return nil
		}
		var defs []protocol.ToolDefinition
		if s.dispatcher != nil {
			defs = s.dispatcher.Definitions()
		}
		if defs == nil {
			defs = []protocol.ToolDefinition{}
		}
		return makeResultResponse(req.ID, protocol.ToolsListResult{Tools: defs})

	case "tools/call":
		if req.IsNotification() {
			return nil
		}
		if len(bytes.TrimSpace(req.Params)) == 0 {
			return makeErrorResponse(req.ID, protocol.JSONRPCInvalidParams, "invalid params")
		}
		var params protocol.CallToolParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return makeErrorResponse(req.ID, protocol.JSONRPCInvalidParams, "invalid params")
		}
		if strings.TrimSpace(params.Name) == "" {
			return makeErrorResponse(req.ID, protocol.JSONRPCInvalidParams, "invalid params: missing tool name")
		}
		if s.dispatcher == nil {
			return makeErrorResponse(req.ID, protocol.JSONRPCInternalError, "tool dispatcher not configured")
		}

		reqCtx, cancel := context.WithCancel(ctx)
		key := s.registerInflight(req.ID, cancel)
		defer func() {
			s.unregisterInflight(key)
			cancel()
		}()

		if params.Meta != nil && params.Meta.ProgressToken != nil {
			token := params.Meta.ProgressToken
			reqCtx = WithProgress(reqCtx, func(progress, total float64, message string) {
				payload := protocol.ProgressNotificationParams{
					ProgressToken: token,
					Progress:      progress,
					Total:         total,
					Message:       message,
				}
				if notifyFn != nil {
					notifyFn("notifications/progress", payload)
				} else {
					s.SendNotification("notifications/progress", payload)
				}
			})
		}

		result, toolErr := s.dispatcher.Call(reqCtx, params.Name, params.Arguments)
		if toolErr != nil {
			var rpcErr *protocol.RPCError
			if errors.As(toolErr, &rpcErr) {
				return makeErrorResponse(req.ID, rpcErr.Code, rpcErr.Message)
			}
			return makeResultResponse(req.ID, protocol.CallToolResult{
				Content: []protocol.TextContent{{Type: "text", Text: toolErr.Error()}},
				IsError: true,
			})
		}
		if result == nil {
			result = &protocol.CallToolResult{Content: []protocol.TextContent{}}
		}
		return makeResultResponse(req.ID, result)

	case "resources/list":
		if req.IsNotification() {
			return nil
		}
		rp, ok := s.dispatcher.(ResourceProvider)
		if !ok || rp == nil {
			return makeResultResponse(req.ID, protocol.ResourcesListResult{Resources: []protocol.ResourceDefinition{}})
		}
		res := rp.ListResources()
		if res == nil {
			res = []protocol.ResourceDefinition{}
		}
		return makeResultResponse(req.ID, protocol.ResourcesListResult{Resources: res})

	case "resources/read":
		if req.IsNotification() {
			return nil
		}
		if len(bytes.TrimSpace(req.Params)) == 0 {
			return makeErrorResponse(req.ID, protocol.JSONRPCInvalidParams, "invalid params")
		}
		var params protocol.ReadResourceParams
		if err := json.Unmarshal(req.Params, &params); err != nil || strings.TrimSpace(params.URI) == "" {
			return makeErrorResponse(req.ID, protocol.JSONRPCInvalidParams, "invalid params: missing resource uri")
		}
		rp, ok := s.dispatcher.(ResourceProvider)
		if !ok || rp == nil {
			return makeErrorResponse(req.ID, protocol.JSONRPCMethodNotFound, "resources not supported")
		}
		res, err := rp.ReadResource(ctx, params.URI)
		if err != nil {
			var rpcErr *protocol.RPCError
			if errors.As(err, &rpcErr) {
				return makeErrorResponse(req.ID, rpcErr.Code, rpcErr.Message)
			}
			return makeErrorResponse(req.ID, protocol.JSONRPCInvalidParams, err.Error())
		}
		if res == nil {
			res = &protocol.ReadResourceResult{Contents: []protocol.ResourceContent{}}
		}
		return makeResultResponse(req.ID, res)

	default:
		if !req.IsNotification() {
			return makeErrorResponse(req.ID, protocol.JSONRPCMethodNotFound, fmt.Sprintf("method not found: %s", req.Method))
		}
		return nil
	}
}

func makeResultResponse(id json.RawMessage, result any) *protocol.Response {
	if len(bytes.TrimSpace(id)) == 0 {
		id = json.RawMessage("null")
	}
	return &protocol.Response{
		JSONRPC: protocol.JSONRPCVersion,
		ID:      id,
		Result:  result,
	}
}

func makeErrorResponse(id json.RawMessage, code int, msg string) *protocol.Response {
	if len(bytes.TrimSpace(id)) == 0 {
		id = json.RawMessage("null")
	}
	return &protocol.Response{
		JSONRPC: protocol.JSONRPCVersion,
		ID:      id,
		Error:   protocol.NewRPCError(code, msg),
	}
}

func (s *Server) handleRequest(ctx context.Context, req *protocol.Request) {
	resp := s.ProcessRequest(ctx, req, s.SendNotification)
	if resp == nil {
		return
	}
	s.outMu.Lock()
	err := s.outEnc.Encode(resp)
	s.outMu.Unlock()
	if err != nil {
		s.logger.Error("mcp: encode response", "err", err)
	}
}

// SendProgress sends an MCP notifications/progress notification to the host client.
func (s *Server) SendProgress(progressToken any, progress, total float64, message string) {
	if progressToken == nil {
		return
	}
	s.SendNotification("notifications/progress", protocol.ProgressNotificationParams{
		ProgressToken: progressToken,
		Progress:      progress,
		Total:         total,
		Message:       message,
	})
}

func (s *Server) sendResult(id json.RawMessage, result any) {
	if len(bytes.TrimSpace(id)) == 0 {
		id = json.RawMessage("null")
	}
	resp := protocol.Response{
		JSONRPC: protocol.JSONRPCVersion,
		ID:      id,
		Result:  result,
	}
	s.outMu.Lock()
	err := s.outEnc.Encode(resp)
	s.outMu.Unlock()
	if err != nil {
		s.logger.Error("mcp: encode result", "err", err)
	}
}

// SendNotification writes an asynchronous JSON-RPC 2.0 notification (without id)
// to stdout so MCP clients can observe extension events such as risk_detected.
func (s *Server) SendNotification(method string, params any) {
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
	s.outMu.Lock()
	err := s.outEnc.Encode(msg)
	s.outMu.Unlock()
	if err != nil {
		s.logger.Error("mcp: encode notification", "err", err)
	}
}

func (s *Server) sendError(id json.RawMessage, code int, msg string) {
	if len(bytes.TrimSpace(id)) == 0 {
		id = json.RawMessage("null")
	}
	resp := protocol.Response{
		JSONRPC: protocol.JSONRPCVersion,
		ID:      id,
		Error:   protocol.NewRPCError(code, msg),
	}
	s.outMu.Lock()
	err := s.outEnc.Encode(resp)
	s.outMu.Unlock()
	if err != nil {
		s.logger.Error("mcp: encode error", "err", err)
	}
}
