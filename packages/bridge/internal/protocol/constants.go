package protocol

const (
	// Chrome Native Messaging & HTTP Data Plane limits
	NativeHostName                 = "com.ghostpilot.bridge"
	NativeFrameHeaderSize          = 4
	MaxNativeHostToExtBytes        = 1048576 // 1 MiB Chrome host->extension frame limit
	DataPlaneOffloadThresholdBytes = 524288  // 512 KiB payload offload threshold

	// Timing & stabilization bounds (milliseconds / minutes / seconds)
	KeepaliveIntervalMs         = 15000
	KeepaliveAlarmPeriodMinutes = 1
	DefaultTimeoutMs            = 15000
	DOMStabilizeQuietMs         = 300
	DOMStabilizeMaxMs           = 1200
	DataPlaneUploadTTLSeconds   = 60

	// Network circular buffer capacity per tab & Snapshot LRU capacity
	NetworkBufferCap    = 50
	SnapshotLRUCapacity = 3
	MaxBatchActions     = 10

	// Dual-mode IPC & CLI defaults
	IPCEnvVar                 = "WB_BRIDGE_IPC"
	DefaultWindowsIPCPipe     = `\\.\pipe\ghostpilot-bridge`
	DefaultPOSIXIPCSocketName = "ghostpilot-bridge.sock"
	FlagNativeHost            = "--native-host"
	ChromeExtensionArgPrefix  = "chrome-extension://"

	// Local HTTP Data Plane routes & headers
	DataPlaneHost                  = "127.0.0.1"
	DataPlaneRouteUpload           = "/upload"
	DataPlaneRouteHandoverComplete = "/ipc/handover_complete"
	DataPlaneRouteHealth           = "/health"
	HeaderToken                    = "X-WB-Token"
	HeaderReqID                    = "X-WB-ReqId"

	// MCP & Wire Protocol metadata
	JSONRPCVersion     = "2.0"
	MCPProtocolVersion = "2024-11-05"
	ProtocolVersion    = "1.0.0"
	MCPServerName      = "ghostpilot"
	MCPServerVersion   = "2.0.0"

	// MCP Resource URIs
	ResourceURIAuthorizedTabs = "browser://tabs/authorized"
	ResourceURISharedContext  = "browser://context/shared"
	ResourceURIRecentDownload = "browser://downloads/recent"
	ResourceURICapabilities   = "browser://capabilities"
)
