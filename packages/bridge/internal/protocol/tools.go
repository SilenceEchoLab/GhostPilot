package protocol

import "encoding/json"

// MCP Tool Names
const (
	ToolBrowserSnapshot        = "browser_snapshot"
	ToolBrowserInteract        = "browser_interact"
	ToolBrowserEvalJS          = "browser_eval_js"
	ToolBrowserNetwork         = "browser_network"
	ToolBrowserUpload          = "browser_upload"
	ToolBrowserTabs            = "browser_tabs"
	ToolBrowserHandover        = "browser_handover"
	ToolBrowserScanVirtualList = "browser_scan_virtual_list"
	ToolBrowserExtractContent  = "browser_extract_content"
	ToolBrowserWindows         = "browser_windows"
	ToolBrowserCookies         = "browser_cookies"
	ToolBrowserStorage         = "browser_storage"
	ToolBrowserDownloads       = "browser_downloads"
	ToolBrowserHistory         = "browser_history"
	ToolBrowserBookmarks       = "browser_bookmarks"
	ToolBrowserClipboard       = "browser_clipboard"
	ToolBrowserIntercept       = "browser_intercept"
	ToolBrowserQuery           = "browser_query"
	ToolBrowserConsole         = "browser_console"
)

// Tool sub-operation enums
const (
	InteractOpClick          = "click"
	InteractOpDoubleClick    = "double_click"
	InteractOpRightClick     = "right_click"
	InteractOpHover          = "hover"
	InteractOpType           = "type"
	InteractOpClearAndType   = "clear_and_type"
	InteractOpSelectOption   = "select_option"
	InteractOpScroll         = "scroll"
	InteractOpScrollIntoView = "scroll_into_view"
	InteractOpDrag           = "drag"
	InteractOpPressKey       = "press_key"
	InteractOpHandleDialog   = "handle_dialog"
	InteractOpWaitMs         = "wait_ms"
	InteractOpWaitFor        = "wait_for"

	NetworkActionList    = "list"
	NetworkActionGetBody = "get_body"

	TabsActionList           = "list"
	TabsActionOpen           = "open"
	TabsActionClose          = "close"
	TabsActionActivate       = "activate"
	TabsActionNavigate       = "navigate"
	TabsActionBack           = "back"
	TabsActionReload         = "reload"
	TabsActionRestoreClosed  = "restore_closed"
	TabsActionAuthorize      = "authorize"
	TabsActionUnauthorize    = "unauthorize"
	TabsActionListAuthorized = "list_authorized"

	ExtractScopeMainContent   = "main_content"
	ExtractScopeUserSelection = "user_selection"
	ExtractScopeTables        = "tables"
	ExtractScopeHTML          = "html"
	ExtractScopeLinks         = "links"

	HandoverStatusCompleted = "completed"

	// Execution modes (Phase 2)
	ModeAuto    = "auto"
	ModeTurbo   = "turbo"
	ModeStealth = "stealth"
)

// Shared geometry & perception types
type Point struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
}

type BoundingBox struct {
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
}

// ClipRegion defines a viewport sub-region for high-DPR local screenshot capture.
type ClipRegion struct {
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
	Scale  float64 `json:"scale,omitempty"`
}

type ScrollableAxes struct {
	X bool `json:"x"`
	Y bool `json:"y"`
}

// TargetRect is a viewport bounding box in CSS pixels (with same-origin iframe
// offsets accumulated) returned by stealth_resolve.
type TargetRect struct {
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
}

// ScreenMetrics carries browser window/viewport geometry for multi-DPI physical
// screen coordinate conversion. Fields intentionally omit omitempty because 0
// is a valid screenX/screenY value.
type ScreenMetrics struct {
	ScreenX          float64 `json:"screenX"`
	ScreenY          float64 `json:"screenY"`
	OuterWidth       float64 `json:"outerWidth"`
	OuterHeight      float64 `json:"outerHeight"`
	InnerWidth       float64 `json:"innerWidth"`
	InnerHeight      float64 `json:"innerHeight"`
	DevicePixelRatio float64 `json:"devicePixelRatio"`
}

type SnapshotElement struct {
	ID             int             `json:"id"`
	Role           string          `json:"role"`
	Name           string          `json:"name,omitempty"`
	Tag            string          `json:"tag,omitempty"`
	Value          string          `json:"value,omitempty"`
	Placeholder    string          `json:"placeholder,omitempty"`
	Href           string          `json:"href,omitempty"`
	FrameID        string          `json:"frameId,omitempty"`
	SessionID      string          `json:"sessionId,omitempty"`
	Box            *BoundingBox    `json:"box,omitempty"`
	Scrollable     *ScrollableAxes `json:"scrollable,omitempty"`
	UnreliableText bool            `json:"unreliableText,omitempty"`
	ObscuredBy     string          `json:"obscuredBy,omitempty"`
	Disabled       bool            `json:"disabled,omitempty"`
	Checked        *bool           `json:"checked,omitempty"`
	Selected       *bool           `json:"selected,omitempty"`
	Expanded       *bool           `json:"expanded,omitempty"`
}

type TransientEvent struct {
	Kind      string `json:"kind"` // "toast" | "console_error" | "network_error" | "dialog"
	Message   string `json:"message"`
	Timestamp int64  `json:"timestamp"`
}

type PendingDialog struct {
	Type    string `json:"type"` // "alert" | "confirm" | "prompt" | "beforeunload"
	Message string `json:"message"`
	URL     string `json:"url,omitempty"`
}

type NetworkEntry struct {
	RequestID  string  `json:"requestId"`
	Method     string  `json:"method"`
	URL        string  `json:"url"`
	Status     int     `json:"status"`
	DurationMs float64 `json:"durationMs"`
}

// DOMDiff summarizes DOM mutations observed during action stabilization.
// All 6 fields match TypeScript's DOMDiff 1:1 without omitempty.
type DOMDiff struct {
	Mutated           bool   `json:"mutated"`
	Added             int    `json:"added"`
	Removed           int    `json:"removed"`
	AttributesChanged int    `json:"attributesChanged"`
	TextChanged       int    `json:"textChanged"`
	Summary           string `json:"summary"`
}

type ActionDiff struct {
	DOM                 DOMDiff          `json:"dom"`
	Network             []NetworkEntry   `json:"network"`
	URLBefore           string           `json:"urlBefore"`
	URLAfter            string           `json:"urlAfter"`
	URLChanged          bool             `json:"urlChanged"`
	Stabilized          bool             `json:"stabilized"`
	TimedOut            bool             `json:"timedOut"`
	FocusChanged        bool             `json:"focusChanged,omitempty"`
	ActiveElement       string           `json:"activeElement,omitempty"`
	ActualValue         *string          `json:"actualValue,omitempty"`
	Effect              string           `json:"effect,omitempty"` // "changed" | "no_observable_change"
	EventsSinceLastStep []TransientEvent `json:"eventsSinceLastStep,omitempty"`
}

// MarshalJSON guarantees Network is serialized as [] instead of null when empty.
func (d ActionDiff) MarshalJSON() ([]byte, error) {
	type alias ActionDiff
	cp := alias(d)
	if cp.Network == nil {
		cp.Network = []NetworkEntry{}
	}
	return json.Marshal(cp)
}

// 1. browser_snapshot
type SnapshotArgs struct {
	TabID             int         `json:"tabId"`
	IncludeScreenshot bool        `json:"includeScreenshot,omitempty"`
	SoM               bool        `json:"som,omitempty"`
	Mode              string      `json:"mode,omitempty"`
	ViewportOnly      *bool       `json:"viewportOnly,omitempty"`
	FullPage          bool        `json:"fullPage,omitempty"`
	Format            string      `json:"format,omitempty"` // "png" | "webp" | "jpeg"
	Quality           int         `json:"quality,omitempty"`
	Clip              *ClipRegion `json:"clip,omitempty"`
	Sanitize          *bool       `json:"sanitize,omitempty"`
}

type SnapshotResult struct {
	SnapshotID          string            `json:"snapshotId,omitempty"`
	URL                 string            `json:"url"`
	Title               string            `json:"title"`
	Elements            string            `json:"elements"`
	ElementMap          []SnapshotElement `json:"elementMap,omitempty"`
	Network             []NetworkEntry    `json:"network"`
	Screenshot          string            `json:"screenshot,omitempty"`
	ScreenshotFormat    string            `json:"screenshotFormat,omitempty"`
	UploadID            string            `json:"uploadId,omitempty"` // >512KB offload ref from extension; cleared by wb-bridge before MCP response
	Mode                string            `json:"mode,omitempty"`
	UnreliableTextCount int               `json:"unreliableTextCount,omitempty"`
	ObscuredCount       int               `json:"obscuredCount,omitempty"`
	PendingDialog       *PendingDialog    `json:"pendingDialog,omitempty"`
	EventsSinceLastStep []TransientEvent  `json:"eventsSinceLastStep,omitempty"`
	DataBoundaryNonce   string            `json:"dataBoundaryNonce,omitempty"`
}

// MarshalJSON guarantees Network is serialized as [] instead of null when empty.
func (r SnapshotResult) MarshalJSON() ([]byte, error) {
	type alias SnapshotResult
	cp := alias(r)
	if cp.Network == nil {
		cp.Network = []NetworkEntry{}
	}
	return json.Marshal(cp)
}

// 2. browser_interact (single op or batch actions[1..10])
type InteractStep struct {
	Op              string   `json:"op"`
	ElementID       *int     `json:"elementId,omitempty"`
	Point           *Point   `json:"point,omitempty"`
	Text            string   `json:"text,omitempty"`
	Value           string   `json:"value,omitempty"`
	Key             string   `json:"key,omitempty"`
	Modifiers       []string `json:"modifiers,omitempty"`
	DeltaX          *float64 `json:"deltaX,omitempty"`
	DeltaY          *float64 `json:"deltaY,omitempty"`
	TargetElementID *int     `json:"targetElementId,omitempty"`
	TargetPoint     *Point   `json:"targetPoint,omitempty"`
	Accept          *bool    `json:"accept,omitempty"`
	PromptText      string   `json:"promptText,omitempty"`
	DurationMs      int      `json:"durationMs,omitempty"`
	Selector        string   `json:"selector,omitempty"`
	WaitText        string   `json:"waitText,omitempty"`
	WaitState       string   `json:"waitState,omitempty"` // "visible" | "hidden" | "attached" | "detached"
	URLContains     string   `json:"urlContains,omitempty"`
}

type InteractArgs struct {
	TabID           int            `json:"tabId"`
	SnapshotID      string         `json:"snapshotId,omitempty"`
	Op              string         `json:"op,omitempty"`
	Actions         []InteractStep `json:"actions,omitempty"`
	ElementID       *int           `json:"elementId,omitempty"`
	Point           *Point         `json:"point,omitempty"`
	Text            string         `json:"text,omitempty"`
	Value           string         `json:"value,omitempty"`
	Key             string         `json:"key,omitempty"`
	Modifiers       []string       `json:"modifiers,omitempty"`
	DeltaX          *float64       `json:"deltaX,omitempty"`
	DeltaY          *float64       `json:"deltaY,omitempty"`
	TargetElementID *int           `json:"targetElementId,omitempty"`
	TargetPoint     *Point         `json:"targetPoint,omitempty"`
	Accept          *bool          `json:"accept,omitempty"`
	PromptText      string         `json:"promptText,omitempty"`
	DurationMs      int            `json:"durationMs,omitempty"`
	Selector        string         `json:"selector,omitempty"`
	WaitText        string         `json:"waitText,omitempty"`
	WaitState       string         `json:"waitState,omitempty"`
	URLContains     string         `json:"urlContains,omitempty"`
	TimeoutMs       int            `json:"timeoutMs,omitempty"`
	Mode            string         `json:"mode,omitempty"`
	ReturnSnapshot  bool           `json:"returnSnapshot,omitempty"`
	ConfirmHighRisk bool           `json:"confirmHighRisk,omitempty"`
}

type InteractResult struct {
	OK             bool            `json:"ok"`
	Op             string          `json:"op"`
	Mode           string          `json:"mode,omitempty"`
	CompletedCount int             `json:"completedCount,omitempty"`
	TotalActions   int             `json:"totalActions,omitempty"`
	Diff           ActionDiff      `json:"diff"`
	Snapshot       *SnapshotResult `json:"snapshot,omitempty"`
}

// Phase 2 Stealth native actions (stealth_resolve, stealth_diff)
type StealthResolveArgs struct {
	TabID           int  `json:"tabId"`
	ElementID       *int `json:"elementId,omitempty"`
	TargetElementID *int `json:"targetElementId,omitempty"`
	ScrollIntoView  bool `json:"scrollIntoView,omitempty"`
	FocusTab        bool `json:"focusTab,omitempty"`
	StartDiff       bool `json:"startDiff,omitempty"`
}

type StealthResolveResult struct {
	Rect       *TargetRect   `json:"rect,omitempty"`
	TargetRect *TargetRect   `json:"targetRect,omitempty"`
	Metrics    ScreenMetrics `json:"metrics"`
	URL        string        `json:"url"`
	DiffID     string        `json:"diffId,omitempty"`
}

type StealthDiffArgs struct {
	TabID     int    `json:"tabId"`
	DiffID    string `json:"diffId,omitempty"`
	URLBefore string `json:"urlBefore,omitempty"`
	QuietMs   int    `json:"quietMs,omitempty"`
	MaxMs     int    `json:"maxMs,omitempty"`
}

// 3. browser_eval_js
type EvalJSArgs struct {
	TabID      int    `json:"tabId"`
	Expression string `json:"expression"`
	FrameID    string `json:"frameId,omitempty"`
	Mode       string `json:"mode,omitempty"` // "auto" | "turbo" | "stealth"
}

type EvalJSResult struct {
	Result any    `json:"result"` // no omitempty so null, false, 0, "" are preserved
	Type   string `json:"type"`
}

// 4. browser_network
type NetworkArgs struct {
	TabID      int    `json:"tabId"`
	Action     string `json:"action"`
	RequestID  string `json:"requestId,omitempty"`
	URLPattern string `json:"urlPattern,omitempty"`
	Redact     *bool  `json:"redact,omitempty"`
}

type NetworkListResult struct {
	Requests []NetworkEntry `json:"requests"`
}

// NewNetworkListResult initializes Requests as a non-nil slice so empty lists serialize as {"requests":[]}.
func NewNetworkListResult(entries []NetworkEntry) NetworkListResult {
	if entries == nil {
		entries = []NetworkEntry{}
	}
	return NetworkListResult{Requests: entries}
}

// MarshalJSON guarantees Requests is serialized as [] instead of null when empty.
func (r NetworkListResult) MarshalJSON() ([]byte, error) {
	type alias NetworkListResult
	cp := alias(r)
	if cp.Requests == nil {
		cp.Requests = []NetworkEntry{}
	}
	return json.Marshal(cp)
}

type NetworkGetBodyResult struct {
	Body          string `json:"body"`
	Base64Encoded bool   `json:"base64Encoded"`
	Redacted      bool   `json:"redacted,omitempty"`
}

// 5. browser_upload
type UploadArgs struct {
	TabID     int      `json:"tabId"`
	ElementID int      `json:"elementId"`
	FilePaths []string `json:"filePaths"`
}

type UploadResult struct {
	OK    bool `json:"ok"`
	Count int  `json:"count"`
}

// 6. browser_tabs
type TabsArgs struct {
	Action string `json:"action"`
	URL    string `json:"url,omitempty"`
	TabID  *int   `json:"tabId,omitempty"`
}

type TabInfo struct {
	TabID      int    `json:"tabId"`
	URL        string `json:"url"`
	Title      string `json:"title"`
	Active     bool   `json:"active"`
	Authorized *bool  `json:"authorized,omitempty"`
	GroupID    *int   `json:"groupId,omitempty"`
}

type TabsResult struct {
	Tabs []TabInfo `json:"tabs,omitempty"`
	Tab  *TabInfo  `json:"tab,omitempty"`
	OK   *bool     `json:"ok,omitempty"`
}

// MarshalJSON preserves a non-nil empty Tabs slice as "tabs":[] while omitting nil Tabs.
func (r TabsResult) MarshalJSON() ([]byte, error) {
	type wireTabsResult struct {
		Tabs *[]TabInfo `json:"tabs,omitempty"`
		Tab  *TabInfo   `json:"tab,omitempty"`
		OK   *bool      `json:"ok,omitempty"`
	}
	w := wireTabsResult{
		Tab: r.Tab,
		OK:  r.OK,
	}
	if r.Tabs != nil {
		tabs := r.Tabs
		w.Tabs = &tabs
	}
	return json.Marshal(w)
}

// 7. browser_handover + async event payloads
type HandoverArgs struct {
	TabID  int    `json:"tabId"`
	Reason string `json:"reason"`
}

type HandoverCommandPayload struct {
	HandoverID string `json:"handoverId"`
	TabID      int    `json:"tabId"`
	Reason     string `json:"reason"`
}

type HandoverResult struct {
	Status     string `json:"status"`
	HandoverID string `json:"handoverId"`
	TabID      int    `json:"tabId"`
	Note       string `json:"note,omitempty"`
}

type RiskDetectedPayload struct {
	Reason string `json:"reason"`
	URL    string `json:"url,omitempty"`
}

type HandoverRequestedPayload struct {
	HandoverID string `json:"handoverId"`
	TabID      int    `json:"tabId"`
	Reason     string `json:"reason"`
	URL        string `json:"url,omitempty"`
}

// 8. browser_scan_virtual_list (P2)
type ScanVirtualListArgs struct {
	TabID        int      `json:"tabId"`
	ContainerID  *int     `json:"containerId,omitempty"`
	ItemSelector string   `json:"itemSelector,omitempty"`
	MaxScreens   int      `json:"maxScreens,omitempty"`
	StepRatio    float64  `json:"stepRatio,omitempty"`
	DedupFields  []string `json:"dedupFields,omitempty"`
	Mode         string   `json:"mode,omitempty"`
}

type VirtualListItem struct {
	Hash   string            `json:"hash"`
	Text   string            `json:"text"`
	Href   string            `json:"href,omitempty"`
	Fields map[string]string `json:"fields,omitempty"`
}

type ScanVirtualListResult struct {
	URL            string            `json:"url"`
	Items          []VirtualListItem `json:"items"`
	ScreensScanned int               `json:"screensScanned"`
	ReachedEnd     bool              `json:"reachedEnd"`
	TotalUnique    int               `json:"totalUnique"`
}

// 9. browser_extract_content (P2)
type ExtractContentArgs struct {
	TabID       int    `json:"tabId"`
	Scope       string `json:"scope"` // "main_content" | "user_selection" | "tables" | "html" | "links"
	Selector    string `json:"selector,omitempty"`
	MaxChars    int    `json:"maxChars,omitempty"`
	TableFormat string `json:"tableFormat,omitempty"` // "markdown" | "csv"
	WrapUntrust *bool  `json:"wrapUntrusted,omitempty"`
}

// 10. Stealth select_option & wait_for payloads
type StealthSelectOptionArgs struct {
	TabID     int    `json:"tabId"`
	ElementID int    `json:"elementId"`
	Value     string `json:"value,omitempty"`
	Text      string `json:"text,omitempty"`
}

type WaitForArgs struct {
	TabID       int    `json:"tabId"`
	Selector    string `json:"selector,omitempty"`
	WaitText    string `json:"waitText,omitempty"`
	WaitState   string `json:"waitState,omitempty"`
	URLContains string `json:"urlContains,omitempty"`
	TimeoutMs   int    `json:"timeoutMs,omitempty"`
}

// Generic tab-optional request envelope for expanded browser capabilities
type TabScopedPayload struct {
	TabID *int `json:"tabId,omitempty"`
}

type ExtractedTable struct {
	Caption  string `json:"caption,omitempty"`
	RowCount int    `json:"rowCount"`
	ColCount int    `json:"colCount"`
	Format   string `json:"format"`
	Content  string `json:"content"`
}

type ExtractContentResult struct {
	URL               string           `json:"url"`
	Title             string           `json:"title"`
	Scope             string           `json:"scope"`
	Content           string           `json:"content"`
	Tables            []ExtractedTable `json:"tables,omitempty"`
	Truncated         bool             `json:"truncated,omitempty"`
	DataBoundaryNonce string           `json:"dataBoundaryNonce,omitempty"`
}

// Shared context & download records for MCP Resources (P2)
type SharedContextRecord struct {
	TabID     int    `json:"tabId,omitempty"`
	URL       string `json:"url"`
	Title     string `json:"title,omitempty"`
	Selection string `json:"selection,omitempty"`
	Summary   string `json:"summary,omitempty"`
	SharedAt  int64  `json:"sharedAt"`
}

type DownloadRecord struct {
	ID        int    `json:"id"`
	Filename  string `json:"filename"`
	URL       string `json:"url,omitempty"`
	State     string `json:"state"`
	Bytes     int64  `json:"bytes,omitempty"`
	UpdatedAt int64  `json:"updatedAt"`
}
