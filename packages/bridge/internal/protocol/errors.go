package protocol

import "fmt"

// Standard JSON-RPC 2.0 error codes
const (
	JSONRPCParseError     = -32700
	JSONRPCInvalidRequest = -32600
	JSONRPCMethodNotFound = -32601
	JSONRPCInvalidParams  = -32602
	JSONRPCInternalError  = -32603
)

// Domain error codes shared between wb-bridge and WorkBuddy Extension
const (
	ErrStaleElement       = "ERR_STALE_ELEMENT"
	ErrInvalidParams      = "ERR_INVALID_PARAMS"
	ErrTimeout            = "ERR_TIMEOUT"
	ErrRestrictedURL      = "ERR_RESTRICTED_URL"
	ErrCDPDetached        = "ERR_CDP_DETACHED"
	ErrNotFound           = "ERR_NOT_FOUND"
	ErrNativeDisconnected = "ERR_NATIVE_DISCONNECTED"
	ErrEvalFailed         = "ERR_EVAL_FAILED"
	ErrUploadFailed       = "ERR_UPLOAD_FAILED"
	ErrHandoverCanceled   = "ERR_HANDOVER_CANCELED"
	ErrOSInputFailed      = "ERR_OS_INPUT_FAILED"
	ErrInternal           = "ERR_INTERNAL"

	// P0/P1 extended security & reliability error codes
	ErrRiskCircuitOpen   = "ERR_RISK_CIRCUIT_OPEN"
	ErrTabNotAuthorized  = "ERR_TAB_NOT_AUTHORIZED"
	ErrElementObscured   = "ERR_ELEMENT_OBSCURED"
	ErrHITLRejected      = "ERR_HITL_REJECTED"
	ErrUploadPathDenied  = "ERR_UPLOAD_PATH_DENIED"
	ErrBudgetExceeded    = "ERR_BUDGET_EXCEEDED"
	ErrCanceled          = "ERR_CANCELED"
)

// DefaultLLMHint returns an actionable self-correction hint for LLM agents.
func DefaultLLMHint(code string) string {
	switch code {
	case ErrStaleElement:
		return "Element or snapshotId is stale. Call browser_snapshot to refresh element IDs before retrying."
	case ErrElementObscured:
		return "Target element is obscured by an overlay or modal. Take a screenshot (includeScreenshot=true) to inspect and dismiss the blocker first."
	case ErrRiskCircuitOpen:
		return "Anti-bot risk circuit breaker is OPEN for this domain. Do NOT retry automated clicks; call browser_handover to ask the human operator to resolve the challenge."
	case ErrTabNotAuthorized:
		return "Tab is outside the authorized Agent Workspace scope. Ask the user to authorize the tab or open a new tab via browser_tabs."
	case ErrHITLRejected:
		return "High-risk action was rejected by the user or security policy. Do NOT retry automatically."
	case ErrUploadPathDenied:
		return "Requested upload file path is blocked by local path security policy. Verify the file is inside an allowed workspace directory."
	case ErrBudgetExceeded:
		return "Per-minute action budget exceeded for this domain. Pause briefly or ask the user to raise the budget in the Side Panel."
	case ErrCDPDetached:
		return "Debugger session was detached. Retry once or re-capture browser_snapshot."
	case ErrRestrictedURL:
		return "Cannot automate browser internal or restricted pages (chrome://, Web Store, etc.). Navigate to a regular web URL first."
	case ErrNativeDisconnected:
		return "Chrome extension is offline. Ask the user to ensure Chrome is running with the WorkBuddy extension enabled."
	case ErrTimeout:
		return "Operation timed out waiting for page stability. Inspect current state via browser_snapshot before retrying."
	case ErrCanceled:
		return "Request was canceled by the host client."
	default:
		return ""
	}
}

// DefaultRetryable reports whether a domain error code is generally safe to retry.
func DefaultRetryable(code string) bool {
	switch code {
	case ErrStaleElement, ErrCDPDetached, ErrTimeout, ErrElementObscured:
		return true
	case ErrHITLRejected, ErrRiskCircuitOpen, ErrTabNotAuthorized, ErrUploadPathDenied, ErrRestrictedURL, ErrInvalidParams, ErrCanceled:
		return false
	default:
		return false
	}
}

// RPCError represents a JSON-RPC 2.0 error object.
type RPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    any    `json:"data,omitempty"`
}

func (e *RPCError) Error() string {
	return fmt.Sprintf("jsonrpc error %d: %s", e.Code, e.Message)
}

func NewRPCError(code int, message string, data ...any) *RPCError {
	var d any
	if len(data) > 0 {
		d = data[0]
	}
	return &RPCError{Code: code, Message: message, Data: d}
}

// DomainError represents a structured browser/bridge error in Native Messaging resp.error.
type DomainError struct {
	Code      string         `json:"code"`
	Message   string         `json:"message"`
	LLMHint   string         `json:"llmHint,omitempty"`
	Retryable *bool          `json:"retryable,omitempty"`
	Details   map[string]any `json:"details,omitempty"`
}

func (e *DomainError) Error() string {
	if e.LLMHint != "" {
		return fmt.Sprintf("%s: %s (hint: %s)", e.Code, e.Message, e.LLMHint)
	}
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

// FormatForLLM returns the error string enriched with a default LLM self-correction hint.
func (e *DomainError) FormatForLLM() string {
	hint := e.LLMHint
	if hint == "" {
		hint = DefaultLLMHint(e.Code)
	}
	if hint != "" {
		return fmt.Sprintf("%s: %s (hint: %s)", e.Code, e.Message, hint)
	}
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

func NewDomainError(code, message string) *DomainError {
	return &DomainError{
		Code:    code,
		Message: message,
	}
}

// NewDetailedDomainError constructs a DomainError with explicit llmHint, retryable flag, and optional details.
func NewDetailedDomainError(code, message, llmHint string, retryable bool, details map[string]any) *DomainError {
	if llmHint == "" {
		llmHint = DefaultLLMHint(code)
	}
	r := retryable
	return &DomainError{
		Code:      code,
		Message:   message,
		LLMHint:   llmHint,
		Retryable: &r,
		Details:   details,
	}
}
