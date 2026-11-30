// Shared wire protocol contracts for GhostPilot Chrome MV3 Extension.
// Must remain 1:1 synchronized with packages/bridge/internal/protocol/.

// ============================================================================
// Constants
// ============================================================================

export const NATIVE_HOST_NAME = "com.ghostpilot.bridge" as const;
export const NATIVE_FRAME_HEADER_SIZE = 4 as const;
export const MAX_NATIVE_HOST_TO_EXT_BYTES = 1_048_576 as const;
export const DATAPLANE_OFFLOAD_THRESHOLD_BYTES = 524_288 as const;

export const KEEPALIVE_INTERVAL_MS = 15_000 as const;
export const KEEPALIVE_ALARM_PERIOD_MINUTES = 1 as const;
export const DEFAULT_TIMEOUT_MS = 15_000 as const;
export const DOM_STABILIZE_QUIET_MS = 300 as const;
export const DOM_STABILIZE_MAX_MS = 1_200 as const;
export const DATAPLANE_UPLOAD_TTL_SECONDS = 60 as const;

export const NETWORK_BUFFER_CAP = 50 as const;
export const SNAPSHOT_LRU_CAPACITY = 3 as const;
export const MAX_BATCH_ACTIONS = 10 as const;

export const DATAPLANE_HOST = "127.0.0.1" as const;
export const DATAPLANE_ROUTE_UPLOAD = "/upload" as const;
export const DATAPLANE_ROUTE_HANDOVER_COMPLETE = "/ipc/handover_complete" as const;
export const DATAPLANE_ROUTE_HEALTH = "/health" as const;
export const HEADER_TOKEN = "X-WB-Token" as const;
export const HEADER_REQ_ID = "X-WB-ReqId" as const;

export const MCP_PROTOCOL_VERSION = "2024-11-05" as const;
export const PROTOCOL_VERSION = "1.0.0" as const;

// ============================================================================
// Error Codes & DomainError
// ============================================================================

export const ERROR_CODES = [
  "ERR_STALE_ELEMENT",
  "ERR_INVALID_PARAMS",
  "ERR_TIMEOUT",
  "ERR_RESTRICTED_URL",
  "ERR_CDP_DETACHED",
  "ERR_NOT_FOUND",
  "ERR_NATIVE_DISCONNECTED",
  "ERR_EVAL_FAILED",
  "ERR_UPLOAD_FAILED",
  "ERR_HANDOVER_CANCELED",
  "ERR_OS_INPUT_FAILED",
  "ERR_INTERNAL",
  "ERR_ELEMENT_OBSCURED",
  "ERR_CANCELED",
  "ERR_UNSUPPORTED",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface DomainError {
  code: ErrorCode;
  message: string;
  llmHint?: string;
  retryable?: boolean;
  details?: Record<string, unknown>;
}

export function defaultLLMHint(code: ErrorCode): string | undefined {
  switch (code) {
    case "ERR_STALE_ELEMENT":
      return "Element or snapshotId is stale. Call browser_snapshot to refresh element IDs before retrying.";
    case "ERR_ELEMENT_OBSCURED":
      return "Target element is obscured by an overlay or modal. Take a screenshot (includeScreenshot=true) to inspect and dismiss the blocker first.";
    case "ERR_CDP_DETACHED":
      return "Debugger session was detached. Retry once or re-capture browser_snapshot.";
    case "ERR_RESTRICTED_URL":
      return "Cannot automate browser internal or restricted pages (chrome://, Web Store, etc.). Navigate to a regular web URL first.";
    case "ERR_NATIVE_DISCONNECTED":
      return "Chrome extension is offline. Ensure Chrome is running with the GhostPilot extension enabled.";
    case "ERR_TIMEOUT":
      return "Operation timed out waiting for page stability. Inspect current state via browser_snapshot before retrying.";
    case "ERR_CANCELED":
      return "Request was canceled by the host client.";
    default:
      return undefined;
  }
}

export function defaultRetryable(code: ErrorCode): boolean {
  switch (code) {
    case "ERR_STALE_ELEMENT":
    case "ERR_CDP_DETACHED":
    case "ERR_TIMEOUT":
    case "ERR_ELEMENT_OBSCURED":
      return true;
    default:
      return false;
  }
}

const ERROR_CODE_SET: ReadonlySet<string> = new Set<string>(ERROR_CODES);

export interface ExtensionErrorMeta {
  llmHint?: string;
  retryable?: boolean;
  details?: Record<string, unknown>;
}

export class ExtensionError extends Error {
  readonly code: ErrorCode;
  readonly llmHint?: string;
  readonly retryable?: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message: string,
    options?: ErrorOptions & ExtensionErrorMeta,
  ) {
    super(message, options);
    this.name = "ExtensionError";
    this.code = code;
    this.llmHint = options?.llmHint ?? defaultLLMHint(code);
    this.retryable = options?.retryable;
    this.details = options?.details;
    Object.setPrototypeOf(this, new.target.prototype);
  }

  toDomainError(): DomainError {
    return {
      code: this.code,
      message: this.message || this.code,
      ...(this.llmHint ? { llmHint: this.llmHint } : {}),
      ...(this.retryable !== undefined ? { retryable: this.retryable } : {}),
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export function isExtensionError(err: unknown): err is ExtensionError {
  return (
    err instanceof ExtensionError ||
    (err instanceof Error &&
      "code" in err &&
      typeof (err as { code: unknown }).code === "string" &&
      ERROR_CODE_SET.has((err as { code: string }).code))
  );
}

export function toDomainError(err: unknown): DomainError {
  if (err instanceof ExtensionError) {
    return err.toDomainError();
  }
  if (isExtensionError(err)) {
    const hint = defaultLLMHint(err.code);
    return {
      code: err.code,
      message: err.message || err.code,
      ...(hint ? { llmHint: hint } : {}),
    };
  }
  if (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    "message" in err &&
    typeof (err as { code: unknown }).code === "string" &&
    ERROR_CODE_SET.has((err as { code: string }).code) &&
    typeof (err as { message: unknown }).message === "string"
  ) {
    const d = err as DomainError;
    return {
      code: d.code,
      message: d.message || d.code,
      ...(d.llmHint ? { llmHint: d.llmHint } : {}),
      ...(d.retryable !== undefined ? { retryable: d.retryable } : {}),
      ...(d.details ? { details: d.details } : {}),
    };
  }
  const message =
    err instanceof Error
      ? err.message || err.name
      : typeof err === "string"
        ? err
        : String(err);
  return {
    code: "ERR_INTERNAL",
    message: message || "Internal extension error",
  };
}

// ============================================================================
// Native Messaging Frame Types (7-member discriminated union on "type")
// ============================================================================

export type ExecutionMode = "auto" | "turbo" | "stealth";
export type ResolvedExecutionMode = "turbo" | "stealth";

export type NativeAction =
  | "snapshot"
  | "interact"
  | "eval_js"
  | "network"
  | "upload"
  | "tabs"
  | "handover"
  | "stealth_resolve"
  | "stealth_diff"
  | "stealth_select_option"
  | "wait_for"
  | "scan_virtual_list"
  | "extract_content"
  | "windows"
  | "cookies"
  | "storage"
  | "downloads"
  | "history"
  | "bookmarks"
  | "clipboard"
  | "intercept"
  | "query"
  | "console"
  | "capabilities";

export type NativeEventName =
  | "handover_requested"
  | "tabs_changed"
  | "context_shared"
  | "download_updated"
  | "debugger_detached";

export type NativeControlAction =
  | "detach_all"
  | "cancel_request";

export interface NativeRequest<
  TAction extends NativeAction = NativeAction,
  TPayload = unknown,
> {
  type: "req";
  reqId: string;
  action: TAction;
  tabId?: number;
  payload?: TPayload;
  timeoutMs?: number;
}

export interface NativeResponse<TPayload = unknown> {
  type: "resp";
  reqId: string;
  ok: boolean;
  payload?: TPayload;
  error?: DomainError;
}

export interface NativeEvent<TPayload = unknown> {
  type: "event";
  event: NativeEventName | (string & {});
  tabId?: number;
  payload?: TPayload;
}

export interface NativePing {
  type: "ping";
}

export interface NativePong {
  type: "pong";
}

export interface NativeDataPlaneConfig {
  type: "dataplane_config";
  port: number;
  token: string;
}

export interface NativeControl {
  type: "control";
  action: NativeControlAction;
  reqId?: string;
  payload?: unknown;
}

export type NativeFrame =
  | NativeRequest
  | NativeResponse
  | NativeEvent
  | NativePing
  | NativePong
  | NativeDataPlaneConfig
  | NativeControl;

// ============================================================================
// Shared Geometry, Perception & Network Models
// ============================================================================

export interface Point {
  x: number;
  y: number;
}

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ClipRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  scale?: number;
}

export interface ScrollableAxes {
  x: boolean;
  y: boolean;
}

export type TargetRect = BoundingBox;

export interface ScreenMetrics {
  screenX: number;
  screenY: number;
  outerWidth: number;
  outerHeight: number;
  innerWidth: number;
  innerHeight: number;
  devicePixelRatio: number;
}

export interface SnapshotElement {
  id: number;
  role: string;
  name?: string;
  tag?: string;
  value?: string;
  placeholder?: string;
  href?: string;
  frameId?: string;
  sessionId?: string;
  box?: BoundingBox;
  scrollable?: ScrollableAxes;
  unreliableText?: boolean;
  obscuredBy?: string;
  disabled?: boolean;
  checked?: boolean;
  selected?: boolean;
  expanded?: boolean;
}

export interface TransientEvent {
  kind: "toast" | "console_error" | "network_error" | "dialog";
  message: string;
  timestamp: number;
}

export interface PendingDialog {
  type: string;
  message: string;
  url?: string;
}

export interface NetworkEntry {
  requestId: string;
  method: string;
  url: string;
  status: number;
  durationMs: number;
}

export interface DOMDiff {
  mutated: boolean;
  added: number;
  removed: number;
  attributesChanged: number;
  textChanged: number;
  summary: string;
}

export interface ActionDiff {
  dom: DOMDiff;
  network: NetworkEntry[];
  urlBefore: string;
  urlAfter: string;
  urlChanged: boolean;
  stabilized: boolean;
  timedOut: boolean;
  focusChanged?: boolean;
  activeElement?: string;
  actualValue?: string;
  effect?: "changed" | "no_observable_change";
  eventsSinceLastStep?: TransientEvent[];
}

// ============================================================================
// MCP Tool Request / Result Payloads
// ============================================================================

// 1. browser_snapshot
export interface SnapshotArgs {
  tabId: number;
  includeScreenshot?: boolean;
  som?: boolean;
  mode?: ExecutionMode;
  viewportOnly?: boolean;
  fullPage?: boolean;
  format?: "png" | "webp" | "jpeg";
  quality?: number;
  clip?: ClipRegion;
  sanitize?: boolean;
}

export interface SnapshotResult {
  snapshotId?: string;
  url: string;
  title: string;
  elements: string;
  elementMap?: SnapshotElement[];
  network: NetworkEntry[];
  screenshot?: string;
  screenshotFormat?: string;
  uploadId?: string;
  mode?: ResolvedExecutionMode;
  unreliableTextCount?: number;
  obscuredCount?: number;
  pendingDialog?: PendingDialog;
  eventsSinceLastStep?: TransientEvent[];
  dataBoundaryNonce?: string;
}

// 2. browser_interact
export type InteractOp =
  | "click"
  | "double_click"
  | "right_click"
  | "hover"
  | "type"
  | "clear_and_type"
  | "select_option"
  | "scroll"
  | "scroll_into_view"
  | "drag"
  | "press_key"
  | "handle_dialog"
  | "wait_ms"
  | "wait_for";

export type InteractWaitState = "visible" | "hidden" | "attached" | "detached";

export interface InteractStep {
  op: InteractOp;
  elementId?: number;
  point?: Point;
  text?: string;
  value?: string;
  key?: string;
  modifiers?: string[];
  deltaX?: number;
  deltaY?: number;
  targetElementId?: number;
  targetPoint?: Point;
  accept?: boolean;
  promptText?: string;
  durationMs?: number;
  selector?: string;
  waitText?: string;
  waitState?: InteractWaitState;
  urlContains?: string;
}

export interface InteractArgs {
  tabId: number;
  snapshotId?: string;
  op?: InteractOp;
  actions?: InteractStep[];
  elementId?: number;
  point?: Point;
  text?: string;
  value?: string;
  key?: string;
  modifiers?: string[];
  deltaX?: number;
  deltaY?: number;
  targetElementId?: number;
  targetPoint?: Point;
  accept?: boolean;
  promptText?: string;
  durationMs?: number;
  selector?: string;
  waitText?: string;
  waitState?: "visible" | "hidden" | "attached" | "detached";
  urlContains?: string;
  timeoutMs?: number;
  mode?: ExecutionMode;
  returnSnapshot?: boolean;
  confirmHighRisk?: boolean;
}

export interface InteractResult {
  ok: boolean;
  op: InteractOp | "batch";
  diff: ActionDiff;
  mode?: ResolvedExecutionMode;
  completedCount?: number;
  totalActions?: number;
  snapshot?: SnapshotResult;
}

// 3. browser_eval_js
export interface EvalJSArgs {
  tabId: number;
  expression: string;
  frameId?: string;
  awaitPromise?: boolean;
  mode?: ExecutionMode;
}

export interface EvalJsResult {
  result: unknown;
  type: string;
}

// 4. browser_network
export type NetworkAction = "list" | "get_body";

export interface NetworkArgs {
  tabId: number;
  action: NetworkAction;
  requestId?: string;
  urlPattern?: string;
  redact?: boolean;
}

export interface NetworkListResult {
  requests: NetworkEntry[];
}

export interface NetworkGetBodyResult {
  body: string;
  base64Encoded: boolean;
  redacted?: boolean;
}

// 5. browser_upload
export interface UploadArgs {
  tabId: number;
  elementId: number;
  filePaths: string[];
}

export interface UploadResult {
  ok: boolean;
  count: number;
}

// 6. browser_tabs
export type TabsAction =
  | "list"
  | "list_authorized"
  | "open"
  | "close"
  | "activate"
  | "navigate"
  | "back"
  | "reload"
  | "restore_closed"
  | "authorize"
  | "unauthorize";

export interface TabsArgs {
  action: TabsAction;
  url?: string;
  tabId?: number;
  sessionId?: string;
}

export interface TabInfo {
  tabId: number;
  url: string;
  title: string;
  active: boolean;
  authorized?: boolean;
  groupId?: number;
}

export interface TabsResult {
  tabs?: TabInfo[];
  tab?: TabInfo;
  ok?: boolean;
}

// 7. browser_handover + async event payloads
export interface HandoverArgs {
  tabId: number;
  reason: string;
}

export interface HandoverCommandPayload {
  handoverId: string;
  tabId: number;
  reason: string;
}

export interface HandoverResult {
  status: "completed";
  handoverId: string;
  tabId: number;
  note?: string;
}

export interface RiskDetectedPayload {
  reason: string;
  url?: string;
}

export interface HandoverRequestedPayload {
  handoverId: string;
  tabId: number;
  reason: string;
  url?: string;
}

// 8. Phase-2 Stealth Interact helpers (zero-CDP)
export interface StealthResolveArgs {
  tabId: number;
  elementId?: number;
  targetElementId?: number;
  scrollIntoView?: boolean;
  focusTab?: boolean;
  startDiff?: boolean;
}

export interface StealthResolveResult {
  rect?: TargetRect;
  targetRect?: TargetRect;
  metrics: ScreenMetrics;
  url: string;
  diffId?: string;
}

export interface StealthDiffArgs {
  tabId: number;
  diffId?: string;
  urlBefore?: string;
  quietMs?: number;
  maxMs?: number;
}

// 9. browser_scan_virtual_list (P2)
export interface ScanVirtualListArgs {
  tabId: number;
  containerId?: number;
  itemSelector?: string;
  maxScreens?: number;
  stepRatio?: number;
  dedupFields?: string[];
  mode?: ExecutionMode;
}

export interface VirtualListItem {
  hash: string;
  text: string;
  href?: string;
  fields?: Record<string, string>;
}

export interface ScanVirtualListResult {
  url: string;
  items: VirtualListItem[];
  screensScanned: number;
  reachedEnd: boolean;
  totalUnique: number;
}

// 10. browser_extract_content (P2)
export type ExtractScope = "main_content" | "user_selection" | "tables" | "html" | "links";

export interface ExtractContentArgs {
  tabId: number;
  scope: ExtractScope;
  selector?: string;
  maxChars?: number;
  tableFormat?: "markdown" | "csv";
  wrapUntrusted?: boolean;
}

export interface ExtractedTable {
  caption?: string;
  rowCount: number;
  colCount: number;
  format: "markdown" | "csv";
  content: string;
}

export interface ExtractContentResult {
  url: string;
  title: string;
  scope: ExtractScope;
  content: string;
  tables?: ExtractedTable[];
  truncated?: boolean;
  dataBoundaryNonce?: string;
}

// ============================================================================
// Expanded Full-Permission Browser & Viewing/Control Payloads
// ============================================================================

export interface StealthSelectOptionArgs {
  tabId: number;
  elementId: number;
  value?: string;
  text?: string;
}

export interface WaitForArgs {
  tabId: number;
  selector?: string;
  waitText?: string;
  waitState?: InteractWaitState;
  urlContains?: string;
  timeoutMs?: number;
}

export interface WindowsArgs {
  action: "list" | "get" | "create" | "update" | "close";
  windowId?: number;
  url?: string;
  urls?: string[];
  incognito?: boolean;
  state?: "normal" | "minimized" | "maximized" | "fullscreen" | "locked-fullscreen";
  type?: "normal" | "popup" | "panel";
  focused?: boolean;
  left?: number;
  top?: number;
  width?: number;
  height?: number;
}

export interface CookiesArgs {
  action: "list" | "get" | "set" | "remove" | "clear";
  url?: string;
  domain?: string;
  name?: string;
  value?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: chrome.cookies.SameSiteStatus;
  expirationDate?: number;
  storeId?: string;
}

export interface StorageArgs {
  action: "get" | "set" | "remove" | "clear" | "clear_browsing_data";
  tabId?: number;
  storageType?: "local" | "session";
  key?: string;
  value?: string;
  origins?: string[];
  dataTypes?: string[];
  sinceMs?: number;
}

export interface DownloadsArgs {
  action: "list" | "download" | "pause" | "resume" | "cancel" | "open" | "show" | "erase" | "remove_file";
  downloadId?: number;
  url?: string;
  filename?: string;
  conflictAction?: chrome.downloads.FilenameConflictAction;
  saveAs?: boolean;
  limit?: number;
}

export interface HistoryArgs {
  action: "search" | "add" | "delete_url" | "delete_range" | "delete_all";
  text?: string;
  url?: string;
  startTime?: number;
  endTime?: number;
  maxResults?: number;
}

export interface BookmarksArgs {
  action: "get_tree" | "search" | "create" | "update" | "remove";
  id?: string;
  parentId?: string;
  query?: string;
  title?: string;
  url?: string;
  index?: number;
}

export interface ClipboardArgs {
  action: "read" | "write";
  text?: string;
  tabId?: number;
}

export interface InterceptArgs {
  action: "list" | "add_rule" | "remove_rule" | "clear";
  ruleId?: number;
  urlFilter?: string;
  regexFilter?: string;
  resourceTypes?: string[];
  ruleAction?: "block" | "redirect" | "modifyHeaders" | "allow";
  redirectUrl?: string;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  priority?: number;
}

export interface QueryArgs {
  tabId: number;
  selector?: string;
  text?: string;
  limit?: number;
  includeHtml?: boolean;
  computedStyles?: string[];
}

export interface QueryElementInfo {
  index: number;
  tag: string;
  id?: string;
  className?: string;
  role?: string;
  text: string;
  value?: string;
  href?: string;
  rect?: BoundingBox;
  visible: boolean;
  attributes: Record<string, string>;
  styles?: Record<string, string>;
  outerHTML?: string;
}

export interface QueryResult {
  url: string;
  totalMatched: number;
  elements: QueryElementInfo[];
}

export type ConsoleLevel = "log" | "info" | "warn" | "error" | "debug";

export interface ConsoleEntry {
  level: ConsoleLevel;
  text: string;
  timestamp: number;
  source?: string;
  line?: number;
}

export interface ConsoleArgs {
  tabId: number;
  action: "list" | "clear" | "enable";
  level?: "all" | ConsoleLevel;
  limit?: number;
}

export interface ConsoleResult {
  entries?: ConsoleEntry[];
  ok: boolean;
}

export interface CapabilitiesResult {
  extensionId: string;
  version: string;
  incognitoAllowed: boolean;
  fileSchemeAllowed: boolean;
  permissions: string[];
  hostPermissions: string[];
  chromeRestrictedPrefixes: readonly string[];
  warnings: string[];
}

// ============================================================================
// Typed Action Maps
// ============================================================================

export interface ActionPayloadMap {
  snapshot: SnapshotArgs;
  interact: InteractArgs;
  eval_js: EvalJSArgs;
  network: NetworkArgs;
  upload: UploadArgs;
  tabs: TabsArgs;
  handover: HandoverCommandPayload;
  stealth_resolve: StealthResolveArgs;
  stealth_diff: StealthDiffArgs;
  stealth_select_option: StealthSelectOptionArgs;
  wait_for: WaitForArgs;
  scan_virtual_list: ScanVirtualListArgs;
  extract_content: ExtractContentArgs;
  windows: WindowsArgs;
  cookies: CookiesArgs;
  storage: StorageArgs;
  downloads: DownloadsArgs;
  history: HistoryArgs;
  bookmarks: BookmarksArgs;
  clipboard: ClipboardArgs;
  intercept: InterceptArgs;
  query: QueryArgs;
  console: ConsoleArgs;
  capabilities: Record<string, never>;
}

export interface ActionResultMap {
  snapshot: SnapshotResult;
  interact: InteractResult;
  eval_js: EvalJsResult;
  network: NetworkListResult | NetworkGetBodyResult;
  upload: UploadResult;
  tabs: TabsResult;
  handover: { ok: boolean } | HandoverResult;
  stealth_resolve: StealthResolveResult;
  stealth_diff: ActionDiff;
  stealth_select_option: InteractResult;
  wait_for: InteractResult;
  scan_virtual_list: ScanVirtualListResult;
  extract_content: ExtractContentResult;
  windows: unknown;
  cookies: unknown;
  storage: unknown;
  downloads: unknown;
  history: unknown;
  bookmarks: unknown;
  clipboard: unknown;
  intercept: unknown;
  query: unknown;
  console: unknown;
  capabilities: CapabilitiesResult;
}

// ============================================================================
// Local HTTP Data Plane & Handover IPC Contracts
// ============================================================================

export interface UploadRequest {
  reqId: string;
  data: string;
}

export interface UploadResponse {
  ok: boolean;
  uploadId: string;
}

export interface HandoverCompleteRequest {
  handoverId: string;
  resumed: boolean;
  note?: string;
}

export interface HandoverCompleteResponse {
  ok: boolean;
}

export interface HealthResponse {
  ok: boolean;
}

// ============================================================================
// Runtime Type Guards & Threshold Helpers
// ============================================================================

const VALID_ACTIONS: ReadonlySet<string> = new Set<NativeAction>([
  "snapshot",
  "interact",
  "eval_js",
  "network",
  "upload",
  "tabs",
  "handover",
  "stealth_resolve",
  "stealth_diff",
  "stealth_select_option",
  "wait_for",
  "scan_virtual_list",
  "extract_content",
  "windows",
  "cookies",
  "storage",
  "downloads",
  "history",
  "bookmarks",
  "clipboard",
  "intercept",
  "query",
  "console",
  "capabilities",
]);

const VALID_CONTROL_ACTIONS: ReadonlySet<string> = new Set<NativeControlAction>([
  "detach_all",
  "cancel_request",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isValidDomainError(value: unknown): value is DomainError {
  return (
    isRecord(value) &&
    typeof value.code === "string" &&
    value.code.length > 0 &&
    typeof value.message === "string" &&
    value.message.length > 0
  );
}

export function isNativeRequest(frame: unknown): frame is NativeRequest {
  if (!isRecord(frame)) return false;
  if (
    frame.type !== "req" ||
    typeof frame.reqId !== "string" ||
    frame.reqId.length === 0 ||
    typeof frame.action !== "string" ||
    !VALID_ACTIONS.has(frame.action)
  ) {
    return false;
  }
  if (frame.tabId !== undefined && !isNonNegativeInt(frame.tabId)) {
    return false;
  }
  if (frame.timeoutMs !== undefined && !isNonNegativeInt(frame.timeoutMs)) {
    return false;
  }
  return true;
}

export function isNativeResponse(frame: unknown): frame is NativeResponse {
  if (!isRecord(frame)) return false;
  if (
    frame.type !== "resp" ||
    typeof frame.reqId !== "string" ||
    frame.reqId.length === 0 ||
    typeof frame.ok !== "boolean"
  ) {
    return false;
  }
  if (frame.error !== undefined && !isValidDomainError(frame.error)) {
    return false;
  }
  if (!frame.ok && !isValidDomainError(frame.error)) {
    return false;
  }
  return true;
}

export function isNativeEvent(frame: unknown): frame is NativeEvent {
  if (!isRecord(frame)) return false;
  if (
    frame.type !== "event" ||
    typeof frame.event !== "string" ||
    frame.event.length === 0
  ) {
    return false;
  }
  if (frame.tabId !== undefined && !isNonNegativeInt(frame.tabId)) {
    return false;
  }
  return true;
}

export function isNativePing(frame: unknown): frame is NativePing {
  return isRecord(frame) && frame.type === "ping";
}

export function isNativePong(frame: unknown): frame is NativePong {
  return isRecord(frame) && frame.type === "pong";
}

export function isNativeDataPlaneConfig(
  frame: unknown,
): frame is NativeDataPlaneConfig {
  if (!isRecord(frame)) return false;
  return (
    frame.type === "dataplane_config" &&
    typeof frame.port === "number" &&
    Number.isInteger(frame.port) &&
    frame.port >= 1 &&
    frame.port <= 65535 &&
    typeof frame.token === "string" &&
    frame.token.length > 0
  );
}

export function isNativeControl(frame: unknown): frame is NativeControl {
  if (!isRecord(frame)) return false;
  return (
    frame.type === "control" &&
    typeof frame.action === "string" &&
    VALID_CONTROL_ACTIONS.has(frame.action)
  );
}

export function exceedsOffloadThreshold(byteLength: number): boolean {
  return byteLength > DATAPLANE_OFFLOAD_THRESHOLD_BYTES;
}
