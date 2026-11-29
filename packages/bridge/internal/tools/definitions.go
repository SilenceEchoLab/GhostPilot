// Package tools — MCP tool definitions (JSON Schema for all 9 browser automation tools).
package tools

import "github.com/workbuddy/wb-bridge/internal/protocol"

func buildDefinitions() []protocol.ToolDefinition {
	stepSchema := map[string]any{
		"type": "object",
		"properties": map[string]any{
			"op": map[string]any{
				"type": "string",
				"enum": []string{
					protocol.InteractOpClick,
					protocol.InteractOpDoubleClick,
					protocol.InteractOpRightClick,
					protocol.InteractOpHover,
					protocol.InteractOpType,
					protocol.InteractOpClearAndType,
					protocol.InteractOpSelectOption,
					protocol.InteractOpScroll,
					protocol.InteractOpDrag,
					protocol.InteractOpPressKey,
					protocol.InteractOpHandleDialog,
					protocol.InteractOpWaitMs,
				},
			},
			"elementId":       map[string]any{"type": "integer"},
			"point":           map[string]any{"type": "object", "properties": map[string]any{"x": map[string]any{"type": "number"}, "y": map[string]any{"type": "number"}}},
			"text":            map[string]any{"type": "string"},
			"value":           map[string]any{"type": "string", "description": "Option value or text for select_option"},
			"key":             map[string]any{"type": "string"},
			"modifiers":       map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
			"deltaX":          map[string]any{"type": "number"},
			"deltaY":          map[string]any{"type": "number"},
			"targetElementId": map[string]any{"type": "integer"},
			"targetPoint":     map[string]any{"type": "object", "properties": map[string]any{"x": map[string]any{"type": "number"}, "y": map[string]any{"type": "number"}}},
			"accept":          map[string]any{"type": "boolean", "description": "Accept or dismiss JS dialog for handle_dialog"},
			"promptText":      map[string]any{"type": "string", "description": "Optional text for JS prompt dialog"},
			"durationMs":      map[string]any{"type": "integer", "description": "Duration in ms for wait_ms (max 5000)"},
		},
		"required": []string{"op"},
	}

	return []protocol.ToolDefinition{
		{
			Name:        protocol.ToolBrowserSnapshot,
			Description: "Capture a fidelity-checked snapshot of a browser tab: returns snapshotId, page URL, title, pruned AXTree (with OOPIF, hit-test occlusion, scrollable containers, obfuscated-font hints), recent network requests, transient events, and optional compressed/clipped screenshot.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"tabId":             map[string]any{"type": "integer", "description": "Target tab ID"},
					"includeScreenshot": map[string]any{"type": "boolean", "description": "Include a base64 screenshot"},
					"som":               map[string]any{"type": "boolean", "description": "Overlay Set-of-Mark labels on the screenshot"},
					"mode":              map[string]any{"type": "string", "enum": []string{"auto", "turbo", "stealth"}, "description": "Execution mode: auto (domain policy router), turbo (CDP), or stealth (zero-CDP isolated world)"},
					"viewportOnly":      map[string]any{"type": "boolean", "description": "Only include elements inside the current viewport (default true)"},
					"format":            map[string]any{"type": "string", "enum": []string{"png", "webp", "jpeg"}, "description": "Screenshot encoding format (default png; webp reduces payload size)"},
					"quality":           map[string]any{"type": "integer", "description": "Compression quality 1-100 for webp/jpeg (default 80)"},
					"clip": map[string]any{
						"type":        "object",
						"description": "Optional viewport region for native-DPR local screenshot crop",
						"properties": map[string]any{
							"x":      map[string]any{"type": "number"},
							"y":      map[string]any{"type": "number"},
							"width":  map[string]any{"type": "number"},
							"height": map[string]any{"type": "number"},
							"scale":  map[string]any{"type": "number"},
						},
					},
					"sanitize": map[string]any{"type": "boolean", "description": "Strip invisible/zero-width prompt-injection text and attach random boundary nonce (default true)"},
				},
				"required": []string{"tabId"},
			},
		},
		{
			Name:        protocol.ToolBrowserInteract,
			Description: "Interact with elements or coordinates in a browser tab. Supports single op or a sequential batch (actions[1..10]) with snapshotId optimistic locking and a 5-dimension Action Diff (DOM, network, URL, focus, value readback).",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"tabId":           map[string]any{"type": "integer"},
					"snapshotId":      map[string]any{"type": "string", "description": "Optional snapshotId from browser_snapshot for optimistic locking"},
					"op":              map[string]any{"type": "string", "enum": []string{"click", "double_click", "right_click", "hover", "type", "clear_and_type", "select_option", "scroll", "drag", "press_key", "handle_dialog", "wait_ms"}},
					"actions":         map[string]any{"type": "array", "items": stepSchema, "minItems": 1, "maxItems": 10, "description": "Batch of 1-10 sequential non-branching actions"},
					"elementId":       map[string]any{"type": "integer", "description": "Element ID from browser_snapshot"},
					"point":           map[string]any{"type": "object", "properties": map[string]any{"x": map[string]any{"type": "number"}, "y": map[string]any{"type": "number"}}},
					"text":            map[string]any{"type": "string", "description": "Text to type"},
					"value":           map[string]any{"type": "string", "description": "Option value or label for select_option"},
					"key":             map[string]any{"type": "string", "description": "Key name for press_key (e.g. Enter, Tab)"},
					"modifiers":       map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "Optional modifier keys (e.g. Control, Shift, Alt, Meta)"},
					"deltaX":          map[string]any{"type": "number", "description": "Horizontal scroll delta in pixels"},
					"deltaY":          map[string]any{"type": "number", "description": "Vertical scroll delta in pixels"},
					"targetElementId": map[string]any{"type": "integer", "description": "Target element ID for drag"},
					"targetPoint":     map[string]any{"type": "object", "properties": map[string]any{"x": map[string]any{"type": "number"}, "y": map[string]any{"type": "number"}}, "description": "Target coordinates for drag"},
					"accept":          map[string]any{"type": "boolean", "description": "Accept/dismiss dialog for handle_dialog"},
					"promptText":      map[string]any{"type": "string", "description": "Prompt text for handle_dialog"},
					"durationMs":      map[string]any{"type": "integer", "description": "Wait duration for wait_ms"},
					"timeoutMs":       map[string]any{"type": "integer", "description": "Timeout in milliseconds (default 15000)"},
					"mode":            map[string]any{"type": "string", "enum": []string{"auto", "turbo", "stealth"}, "description": "Execution mode: auto (domain policy router), turbo (CDP), or stealth (zero-CDP OS-level input)"},
					"returnSnapshot":  map[string]any{"type": "boolean", "description": "Return a refreshed snapshot immediately after the interaction settles"},
					"confirmHighRisk": map[string]any{"type": "boolean", "description": "Explicit user confirmation override for protected high-risk/payment actions"},
				},
				"required": []string{"tabId"},
			},
		},
		{
			Name:        protocol.ToolBrowserEvalJS,
			Description: "Evaluate a JavaScript expression in a browser tab's main world. Supports async/await.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"tabId":      map[string]any{"type": "integer"},
					"expression": map[string]any{"type": "string"},
					"frameId":    map[string]any{"type": "string", "description": "Target frame ID (default: main frame)"},
				},
				"required": []string{"tabId", "expression"},
			},
		},
		{
			Name:        protocol.ToolBrowserNetwork,
			Description: "List recent network requests for a tab (optionally filtered by urlPattern) or retrieve a redacted response body by requestId.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"tabId":      map[string]any{"type": "integer"},
					"action":     map[string]any{"type": "string", "enum": []string{"list", "get_body"}},
					"requestId":  map[string]any{"type": "string", "description": "Required for get_body"},
					"urlPattern": map[string]any{"type": "string", "description": "Optional substring/regex filter for list action"},
					"redact":     map[string]any{"type": "boolean", "description": "Mask cookies/tokens/secrets in URLs and response body (default true)"},
				},
				"required": []string{"tabId", "action"},
			},
		},
		{
			Name:        protocol.ToolBrowserUpload,
			Description: "Upload local files (validated against path whitelist/denylist) to a file input element via CDP without opening an OS file dialog.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"tabId":     map[string]any{"type": "integer"},
					"elementId": map[string]any{"type": "integer"},
					"filePaths": map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
				},
				"required": []string{"tabId", "elementId", "filePaths"},
			},
		},
		{
			Name:        protocol.ToolBrowserTabs,
			Description: "Manage browser tabs and workspace authorization: list, list_authorized, open, close, activate, navigate, back, reload, authorize, unauthorize.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"action": map[string]any{
						"type": "string",
						"enum": []string{"list", "list_authorized", "open", "close", "activate", "navigate", "back", "reload", "authorize", "unauthorize"},
					},
					"url":   map[string]any{"type": "string"},
					"tabId": map[string]any{"type": "integer"},
				},
				"required": []string{"action"},
			},
		},
		{
			Name:        protocol.ToolBrowserHandover,
			Description: "Suspend automation for a tab and hand control to the user (CAPTCHA, login, payment approval). Automatically resets the risk circuit breaker when resumed.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"tabId":  map[string]any{"type": "integer"},
					"reason": map[string]any{"type": "string"},
				},
				"required": []string{"tabId", "reason"},
			},
		},
		{
			Name:        protocol.ToolBrowserScanVirtualList,
			Description: "Scroll through a virtualized or dynamically recycled list (e.g. job feeds, reviews) in overlapping viewport increments, deduplicating items by content hash.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"tabId":        map[string]any{"type": "integer"},
					"containerId":  map[string]any{"type": "integer", "description": "Optional scrollable container elementId from browser_snapshot"},
					"itemSelector": map[string]any{"type": "string", "description": "Optional CSS selector for list card items"},
					"maxScreens":   map[string]any{"type": "integer", "description": "Maximum viewport scroll steps (1-20, default 5)"},
					"stepRatio":    map[string]any{"type": "number", "description": "Viewport scroll ratio per step (0.4-0.95, default 0.75)"},
					"dedupFields":  map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "Optional attribute/selector hints for item deduplication"},
					"mode":         map[string]any{"type": "string", "enum": []string{"auto", "turbo", "stealth"}},
				},
				"required": []string{"tabId"},
			},
		},
		{
			Name:        protocol.ToolBrowserExtractContent,
			Description: "Extract clean structured content from a tab: main_content (Markdown), user_selection, or tables (high-fidelity Markdown/CSV for <table> and ARIA grid), sanitized against prompt injection.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"tabId":         map[string]any{"type": "integer"},
					"scope":         map[string]any{"type": "string", "enum": []string{"main_content", "user_selection", "tables"}},
					"maxChars":      map[string]any{"type": "integer", "description": "Maximum output characters (default 24000)"},
					"tableFormat":   map[string]any{"type": "string", "enum": []string{"markdown", "csv"}, "description": "Output format for scope=tables (default markdown)"},
					"wrapUntrusted": map[string]any{"type": "boolean", "description": "Wrap extracted text with a random nonce untrusted_page_data boundary (default true)"},
				},
				"required": []string{"tabId", "scope"},
			},
		},
	}
}
