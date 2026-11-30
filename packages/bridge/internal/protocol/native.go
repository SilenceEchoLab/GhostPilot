package protocol

import (
	"encoding/json"
	"fmt"
)

// Native Messaging frame type discriminators
const (
	FrameTypeReq             = "req"
	FrameTypeResp            = "resp"
	FrameTypeEvent           = "event"
	FrameTypePing            = "ping"
	FrameTypePong            = "pong"
	FrameTypeDataPlaneConfig = "dataplane_config"
	FrameTypeControl         = "control"
)

// Native request action names
const (
	ActionSnapshot            = "snapshot"
	ActionInteract            = "interact"
	ActionEvalJS              = "eval_js"
	ActionNetwork             = "network"
	ActionUpload              = "upload"
	ActionTabs                = "tabs"
	ActionHandover            = "handover"
	ActionStealthResolve      = "stealth_resolve"
	ActionStealthDiff         = "stealth_diff"
	ActionStealthSelectOption = "stealth_select_option"
	ActionWaitFor             = "wait_for"
	ActionScanVirtualList     = "scan_virtual_list"
	ActionExtractContent      = "extract_content"
	ActionWindows             = "windows"
	ActionCookies             = "cookies"
	ActionStorage             = "storage"
	ActionDownloads           = "downloads"
	ActionHistory             = "history"
	ActionBookmarks           = "bookmarks"
	ActionClipboard           = "clipboard"
	ActionIntercept           = "intercept"
	ActionQuery               = "query"
	ActionConsole             = "console"
	ActionCapabilities        = "capabilities"
)

// Native async event names
const (
	EventHandoverRequested = "handover_requested"
	EventTabsChanged       = "tabs_changed"
	EventContextShared     = "context_shared"
	EventDownloadUpdated   = "download_updated"
	EventDebuggerDetached  = "debugger_detached"
)

// Native control action names
const (
	ControlDetachAll     = "detach_all"
	ControlCancelRequest = "cancel_request"
)

// NativeMessage is a sealed union implemented by all 7 Chrome Native Messaging frame structs.
type NativeMessage interface {
	FrameType() string
	isNativeMessage()
}

// 1. req (wb-bridge -> Extension)
type NativeRequest struct {
	Type      string          `json:"type"`
	ReqID     string          `json:"reqId"`
	Action    string          `json:"action"`
	TabID     *int            `json:"tabId,omitempty"`
	Payload   json.RawMessage `json:"payload,omitempty"`
	TimeoutMs int             `json:"timeoutMs,omitempty"`
}

func (NativeRequest) FrameType() string { return FrameTypeReq }
func (NativeRequest) isNativeMessage()  {}

// 2. resp (Extension -> wb-bridge)
// OK intentionally has NO omitempty so "ok":false is always serialized.
type NativeResponse struct {
	Type    string          `json:"type"`
	ReqID   string          `json:"reqId"`
	OK      bool            `json:"ok"`
	Payload json.RawMessage `json:"payload,omitempty"`
	Error   *DomainError    `json:"error,omitempty"`
}

func (NativeResponse) FrameType() string { return FrameTypeResp }
func (NativeResponse) isNativeMessage()  {}

// 3. event (Extension -> wb-bridge, no reqId)
type NativeEvent struct {
	Type    string          `json:"type"`
	Event   string          `json:"event"`
	TabID   *int            `json:"tabId,omitempty"`
	Payload json.RawMessage `json:"payload,omitempty"`
}

func (NativeEvent) FrameType() string { return FrameTypeEvent }
func (NativeEvent) isNativeMessage()  {}

// 4. ping (Extension -> wb-bridge)
type NativePing struct {
	Type string `json:"type"`
}

func (NativePing) FrameType() string { return FrameTypePing }
func (NativePing) isNativeMessage()  {}

// 5. pong (wb-bridge -> Extension)
type NativePong struct {
	Type string `json:"type"`
}

func (NativePong) FrameType() string { return FrameTypePong }
func (NativePong) isNativeMessage()  {}

// 6. dataplane_config (wb-bridge -> Extension)
type NativeDataPlaneConfig struct {
	Type  string `json:"type"`
	Port  int    `json:"port"`
	Token string `json:"token"`
}

func (NativeDataPlaneConfig) FrameType() string { return FrameTypeDataPlaneConfig }
func (NativeDataPlaneConfig) isNativeMessage()  {}

// 7. control (wb-bridge -> Extension)
type NativeControl struct {
	Type    string          `json:"type"`
	Action  string          `json:"action"`
	ReqID   string          `json:"reqId,omitempty"`
	Payload json.RawMessage `json:"payload,omitempty"`
}

func (NativeControl) FrameType() string { return FrameTypeControl }
func (NativeControl) isNativeMessage()  {}

// MarshalNativeMessage ensures the Type discriminator is populated before JSON encoding.
func MarshalNativeMessage(msg NativeMessage) ([]byte, error) {
	switch m := msg.(type) {
	case *NativeRequest:
		if m == nil {
			return nil, fmt.Errorf("nil *NativeRequest")
		}
		cp := *m
		cp.Type = FrameTypeReq
		return json.Marshal(&cp)
	case NativeRequest:
		m.Type = FrameTypeReq
		return json.Marshal(&m)
	case *NativeResponse:
		if m == nil {
			return nil, fmt.Errorf("nil *NativeResponse")
		}
		cp := *m
		cp.Type = FrameTypeResp
		return json.Marshal(&cp)
	case NativeResponse:
		m.Type = FrameTypeResp
		return json.Marshal(&m)
	case *NativeEvent:
		if m == nil {
			return nil, fmt.Errorf("nil *NativeEvent")
		}
		cp := *m
		cp.Type = FrameTypeEvent
		return json.Marshal(&cp)
	case NativeEvent:
		m.Type = FrameTypeEvent
		return json.Marshal(&m)
	case *NativePing:
		if m == nil {
			return nil, fmt.Errorf("nil *NativePing")
		}
		return json.Marshal(NativePing{Type: FrameTypePing})
	case NativePing:
		return json.Marshal(NativePing{Type: FrameTypePing})
	case *NativePong:
		if m == nil {
			return nil, fmt.Errorf("nil *NativePong")
		}
		return json.Marshal(NativePong{Type: FrameTypePong})
	case NativePong:
		return json.Marshal(NativePong{Type: FrameTypePong})
	case *NativeDataPlaneConfig:
		if m == nil {
			return nil, fmt.Errorf("nil *NativeDataPlaneConfig")
		}
		cp := *m
		cp.Type = FrameTypeDataPlaneConfig
		return json.Marshal(&cp)
	case NativeDataPlaneConfig:
		m.Type = FrameTypeDataPlaneConfig
		return json.Marshal(&m)
	case *NativeControl:
		if m == nil {
			return nil, fmt.Errorf("nil *NativeControl")
		}
		cp := *m
		cp.Type = FrameTypeControl
		return json.Marshal(&cp)
	case NativeControl:
		m.Type = FrameTypeControl
		return json.Marshal(&m)
	default:
		return nil, fmt.Errorf("unknown native message type: %T", msg)
	}
}

func isValidNativeAction(action string) bool {
	switch action {
	case ActionSnapshot, ActionInteract, ActionEvalJS, ActionNetwork, ActionUpload,
		ActionTabs, ActionHandover, ActionStealthResolve, ActionStealthDiff,
		ActionStealthSelectOption, ActionWaitFor, ActionScanVirtualList, ActionExtractContent,
		ActionWindows, ActionCookies, ActionStorage, ActionDownloads,
		ActionHistory, ActionBookmarks, ActionClipboard, ActionIntercept,
		ActionQuery, ActionConsole, ActionCapabilities:
		return true
	default:
		return false
	}
}

func isValidControlAction(action string) bool {
	switch action {
	case ControlDetachAll, ControlCancelRequest:
		return true
	default:
		return false
	}
}

// UnmarshalNativeMessage decodes JSON into the concrete NativeMessage variant based on "type"
// and validates required fields, enums, and numeric bounds.
func UnmarshalNativeMessage(data []byte) (NativeMessage, error) {
	var header struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(data, &header); err != nil {
		return nil, err
	}
	switch header.Type {
	case FrameTypeReq:
		var m NativeRequest
		if err := json.Unmarshal(data, &m); err != nil {
			return nil, err
		}
		if m.ReqID == "" {
			return nil, fmt.Errorf("native req missing required reqId")
		}
		if !isValidNativeAction(m.Action) {
			return nil, fmt.Errorf("native req invalid action %q", m.Action)
		}
		if m.TabID != nil && *m.TabID < 0 {
			return nil, fmt.Errorf("native req negative tabId %d", *m.TabID)
		}
		if m.TimeoutMs < 0 {
			return nil, fmt.Errorf("native req negative timeoutMs %d", m.TimeoutMs)
		}
		return &m, nil
	case FrameTypeResp:
		var wire struct {
			Type    string          `json:"type"`
			ReqID   string          `json:"reqId"`
			OK      *bool           `json:"ok"`
			Payload json.RawMessage `json:"payload,omitempty"`
			Error   *DomainError    `json:"error,omitempty"`
		}
		if err := json.Unmarshal(data, &wire); err != nil {
			return nil, err
		}
		if wire.ReqID == "" {
			return nil, fmt.Errorf("native resp missing required reqId")
		}
		if wire.OK == nil {
			return nil, fmt.Errorf("native resp missing required ok boolean")
		}
		if wire.Error != nil && (wire.Error.Code == "" || wire.Error.Message == "") {
			return nil, fmt.Errorf("native resp error must have non-empty code and message")
		}
		if !*wire.OK && wire.Error == nil {
			return nil, fmt.Errorf("native resp with ok=false must include error")
		}
		return &NativeResponse{
			Type:    wire.Type,
			ReqID:   wire.ReqID,
			OK:      *wire.OK,
			Payload: wire.Payload,
			Error:   wire.Error,
		}, nil
	case FrameTypeEvent:
		var m NativeEvent
		if err := json.Unmarshal(data, &m); err != nil {
			return nil, err
		}
		if m.Event == "" {
			return nil, fmt.Errorf("native event missing required event name")
		}
		if m.TabID != nil && *m.TabID < 0 {
			return nil, fmt.Errorf("native event negative tabId %d", *m.TabID)
		}
		return &m, nil
	case FrameTypePing:
		var m NativePing
		if err := json.Unmarshal(data, &m); err != nil {
			return nil, err
		}
		return &m, nil
	case FrameTypePong:
		var m NativePong
		if err := json.Unmarshal(data, &m); err != nil {
			return nil, err
		}
		return &m, nil
	case FrameTypeDataPlaneConfig:
		var m NativeDataPlaneConfig
		if err := json.Unmarshal(data, &m); err != nil {
			return nil, err
		}
		if m.Port < 1 || m.Port > 65535 {
			return nil, fmt.Errorf("native dataplane_config invalid port %d", m.Port)
		}
		if m.Token == "" {
			return nil, fmt.Errorf("native dataplane_config missing required token")
		}
		return &m, nil
	case FrameTypeControl:
		var m NativeControl
		if err := json.Unmarshal(data, &m); err != nil {
			return nil, err
		}
		if !isValidControlAction(m.Action) {
			return nil, fmt.Errorf("native control invalid action %q", m.Action)
		}
		return &m, nil
	default:
		return nil, fmt.Errorf("unsupported native frame type %q", header.Type)
	}
}

// Local HTTP Data Plane & Handover IPC payloads
type UploadRequest struct {
	ReqID string `json:"reqId"`
	Data  string `json:"data"`
}

type UploadResponse struct {
	OK       bool   `json:"ok"`
	UploadID string `json:"uploadId"`
}

type HandoverCompleteRequest struct {
	HandoverID string `json:"handoverId"`
	Resumed    bool   `json:"resumed"`
	Note       string `json:"note,omitempty"`
}

type HandoverCompleteResponse struct {
	OK bool `json:"ok"`
}

type HealthResponse struct {
	OK bool `json:"ok"`
}
