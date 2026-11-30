import { describe, expect, it } from "vitest";
import manifest from "../manifest.json" with { type: "json" };
import {
  DATAPLANE_HOST,
  DATAPLANE_OFFLOAD_THRESHOLD_BYTES,
  DATAPLANE_ROUTE_HANDOVER_COMPLETE,
  DATAPLANE_ROUTE_HEALTH,
  DATAPLANE_ROUTE_UPLOAD,
  DATAPLANE_UPLOAD_TTL_SECONDS,
  DEFAULT_TIMEOUT_MS,
  DOM_STABILIZE_MAX_MS,
  DOM_STABILIZE_QUIET_MS,
  ERROR_CODES,
  HEADER_REQ_ID,
  HEADER_TOKEN,
  KEEPALIVE_ALARM_PERIOD_MINUTES,
  KEEPALIVE_INTERVAL_MS,
  MAX_NATIVE_HOST_TO_EXT_BYTES,
  MCP_PROTOCOL_VERSION,
  NATIVE_FRAME_HEADER_SIZE,
  NATIVE_HOST_NAME,
  NETWORK_BUFFER_CAP,
  PROTOCOL_VERSION,
  exceedsOffloadThreshold,
  isNativeControl,
  isNativeDataPlaneConfig,
  isNativeEvent,
  isNativePing,
  isNativePong,
  isNativeRequest,
  isNativeResponse,
  type ActionPayloadMap,
  type ActionResultMap,
  type DOMDiff,
  type EvalJsResult,
  type HandoverCompleteRequest,
  type HandoverCompleteResponse,
  type HandoverRequestedPayload,
  type HealthResponse,
  type NativeFrame,
  type NetworkListResult,
  type RiskDetectedPayload,
  type SnapshotResult,
  type TabsResult,
  type UploadRequest,
  type UploadResponse,
} from "../src/types/protocol";

const EXPECTED_EXTENSION_ID = "lfpnoblmnfnpjlpddgkddccoepohphge";

async function deriveExtensionIdFromSpkiBase64(keyBase64: string): Promise<string> {
  const binary = atob(keyBase64);
  const der = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    der[i] = binary.charCodeAt(i);
  }
  const digestBuffer = await crypto.subtle.digest("SHA-256", der);
  const digest = new Uint8Array(digestBuffer).subarray(0, 16);
  let id = "";
  for (const byte of digest) {
    const hi = (byte >> 4) & 0x0f;
    const lo = byte & 0x0f;
    id += String.fromCharCode(97 + hi, 97 + lo);
  }
  return id;
}

describe("protocol constants & offload threshold", () => {
  it("matches shared Go protocol constants 1:1", () => {
    expect(NATIVE_HOST_NAME).toBe("com.ghostpilot.bridge");
    expect(NATIVE_FRAME_HEADER_SIZE).toBe(4);
    expect(MAX_NATIVE_HOST_TO_EXT_BYTES).toBe(1_048_576);
    expect(DATAPLANE_OFFLOAD_THRESHOLD_BYTES).toBe(524_288);
    expect(DATAPLANE_OFFLOAD_THRESHOLD_BYTES).toBeLessThan(MAX_NATIVE_HOST_TO_EXT_BYTES);

    expect(KEEPALIVE_INTERVAL_MS).toBe(15_000);
    expect(KEEPALIVE_ALARM_PERIOD_MINUTES).toBe(1);
    expect(DEFAULT_TIMEOUT_MS).toBe(15_000);
    expect(DOM_STABILIZE_QUIET_MS).toBe(300);
    expect(DOM_STABILIZE_MAX_MS).toBe(1_200);
    expect(DOM_STABILIZE_QUIET_MS).toBeLessThan(DOM_STABILIZE_MAX_MS);
    expect(DATAPLANE_UPLOAD_TTL_SECONDS).toBe(60);
    expect(NETWORK_BUFFER_CAP).toBe(50);

    expect(DATAPLANE_HOST).toBe("127.0.0.1");
    expect(DATAPLANE_ROUTE_UPLOAD).toBe("/upload");
    expect(DATAPLANE_ROUTE_HANDOVER_COMPLETE).toBe("/ipc/handover_complete");
    expect(DATAPLANE_ROUTE_HEALTH).toBe("/health");
    expect(HEADER_TOKEN).toBe("X-WB-Token");
    expect(HEADER_REQ_ID).toBe("X-WB-ReqId");

    expect(MCP_PROTOCOL_VERSION).toBe("2024-11-05");
    expect(PROTOCOL_VERSION).toBe("1.0.0");
    expect(new Set(ERROR_CODES).size).toBe(15);
    expect(ERROR_CODES).toContain("ERR_OS_INPUT_FAILED");
    expect(ERROR_CODES).toContain("ERR_UNSUPPORTED");
    expect(ERROR_CODES).not.toContain("ERR_RISK_CIRCUIT_OPEN");
    expect(ERROR_CODES).not.toContain("ERR_TAB_NOT_AUTHORIZED");
    expect(ERROR_CODES).not.toContain("ERR_UPLOAD_PATH_DENIED");
  });

  it("enforces exact 512 KiB offload threshold boundary", () => {
    expect(exceedsOffloadThreshold(0)).toBe(false);
    expect(exceedsOffloadThreshold(524_288)).toBe(false);
    expect(exceedsOffloadThreshold(524_289)).toBe(true);
    expect(exceedsOffloadThreshold(1_048_576)).toBe(true);
  });
});

describe("NativeFrame discriminated union & type guards", () => {
  it("accepts all 7 valid frame variants", () => {
    const frames: NativeFrame[] = [
      { type: "req", reqId: "r1", action: "snapshot", tabId: 0, payload: { tabId: 0 }, timeoutMs: 15_000 },
      { type: "resp", reqId: "r1", ok: false, error: { code: "ERR_TIMEOUT", message: "timed out" } },
      { type: "event", event: "download_updated", tabId: 3, payload: { id: 1 } },
      { type: "ping" },
      { type: "pong" },
      { type: "dataplane_config", port: 54321, token: "abc123" },
      { type: "control", action: "detach_all" },
    ];

    expect(isNativeRequest(frames[0])).toBe(true);
    expect(isNativeResponse(frames[1])).toBe(true);
    expect(isNativeEvent(frames[2])).toBe(true);
    expect(isNativePing(frames[3])).toBe(true);
    expect(isNativePong(frames[4])).toBe(true);
    expect(isNativeDataPlaneConfig(frames[5])).toBe(true);
    expect(isNativeControl(frames[6])).toBe(true);

    const errRespJson = JSON.stringify(frames[1]);
    expect(errRespJson).toContain('"ok":false');
  });

  it("rejects null, primitives, arrays, and malformed frames", () => {
    const invalidInputs: unknown[] = [
      null,
      undefined,
      "ping",
      42,
      true,
      [],
      {},
      { type: "unknown" },
      { type: "req", reqId: "", action: "snapshot" },
      { type: "req", reqId: "r1", action: "invalid_action" },
      { type: "req", reqId: "r1", action: "snapshot", tabId: "1" },
      { type: "req", reqId: "r1", action: "snapshot", tabId: 1.5 },
      { type: "req", reqId: "r1", action: "snapshot", tabId: -1 },
      { type: "req", reqId: "r1", action: "snapshot", tabId: null },
      { type: "req", reqId: "r1", action: "snapshot", tabId: Number.NaN },
      { type: "req", reqId: "r1", action: "snapshot", timeoutMs: "15000" },
      { type: "req", reqId: "r1", action: "snapshot", timeoutMs: 1.5 },
      { type: "req", reqId: "r1", action: "snapshot", timeoutMs: -10 },
      { type: "req", reqId: "r1", action: "snapshot", timeoutMs: null },
      { type: "resp", reqId: "r1" },
      { type: "resp", reqId: "r1", ok: false },
      { type: "resp", reqId: "r1", ok: false, error: null },
      { type: "resp", reqId: "r1", ok: false, error: "oops" },
      { type: "resp", reqId: "r1", ok: false, error: { code: 123, message: "m" } },
      { type: "resp", reqId: "r1", ok: false, error: { code: "", message: "m" } },
      { type: "resp", reqId: "r1", ok: false, error: { code: "ERR_TIMEOUT", message: "" } },
      { type: "resp", reqId: "r1", ok: false, error: { code: "ERR_TIMEOUT", message: 42 } },
      { type: "resp", reqId: "r1", ok: true, error: "oops" },
      { type: "resp", reqId: "r1", ok: true, error: { code: "", message: "m" } },
      { type: "event", event: "" },
      { type: "event", event: "risk_detected", tabId: "1" },
      { type: "event", event: "risk_detected", tabId: 1.5 },
      { type: "event", event: "risk_detected", tabId: -1 },
      { type: "event", event: "risk_detected", tabId: null },
      { type: "dataplane_config", port: 0, token: "abc" },
      { type: "dataplane_config", port: -1, token: "abc" },
      { type: "dataplane_config", port: 65536, token: "abc" },
      { type: "dataplane_config", port: 70000, token: "abc" },
      { type: "dataplane_config", port: 8080.5, token: "abc" },
      { type: "dataplane_config", port: "8080", token: "abc" },
      { type: "dataplane_config", port: 8080, token: "" },
      { type: "control", action: "other" },
      { type: "control", action: "shutdown" },
    ];

    for (const input of invalidInputs) {
      expect(isNativeRequest(input)).toBe(false);
      expect(isNativeResponse(input)).toBe(false);
      expect(isNativeEvent(input)).toBe(false);
      expect(isNativePing(input)).toBe(false);
      expect(isNativePong(input)).toBe(false);
      expect(isNativeDataPlaneConfig(input)).toBe(false);
      expect(isNativeControl(input)).toBe(false);
    }
  });

  it("accepts valid boundary values for tabId, timeoutMs, ok, and port", () => {
    expect(isNativeRequest({ type: "req", reqId: "r1", action: "eval_js", tabId: 0, timeoutMs: 0 })).toBe(true);
    expect(isNativeRequest({ type: "req", reqId: "r2", action: "tabs" })).toBe(true);
    expect(isNativeResponse({ type: "resp", reqId: "r1", ok: true })).toBe(true);
    expect(isNativeResponse({ type: "resp", reqId: "r1", ok: false, error: { code: "ERR_TIMEOUT", message: "timed out" } })).toBe(true);
    expect(isNativeEvent({ type: "event", event: "handover_requested" })).toBe(true);
    expect(isNativeEvent({ type: "event", event: "download_updated", tabId: 0 })).toBe(true);
    expect(isNativeDataPlaneConfig({ type: "dataplane_config", port: 1, token: "t" })).toBe(true);
    expect(isNativeDataPlaneConfig({ type: "dataplane_config", port: 65535, token: "t" })).toBe(true);
    expect(isNativeControl({ type: "control", action: "detach_all" })).toBe(true);
  });
});

describe("GhostPilot tool contracts & HTTP Data Plane round-trips", () => {
  it("round-trips all tool arg & result shapes with reconciled Go parity", () => {
    const payloads: ActionPayloadMap = {
      snapshot: { tabId: 1, includeScreenshot: true, som: false, mode: "stealth" },
      interact: { tabId: 1, op: "click", elementId: 0, timeoutMs: DEFAULT_TIMEOUT_MS, mode: "auto" },
      eval_js: { tabId: 1, expression: "document.title", frameId: "f0" },
      network: { tabId: 1, action: "list" },
      upload: { tabId: 1, elementId: 2, filePaths: ["C:\\test\\file.txt"] },
      tabs: { action: "open", url: "https://example.com" },
      handover: { handoverId: "ho-1", tabId: 1, reason: "captcha" },
      stealth_resolve: {
        tabId: 1,
        elementId: 3,
        scrollIntoView: true,
        focusTab: true,
        startDiff: true,
      },
      stealth_diff: {
        tabId: 1,
        diffId: "sdiff-1",
        urlBefore: "https://www.zhipin.com/",
        quietMs: 300,
        maxMs: 1200,
      },
      stealth_select_option: { tabId: 1, elementId: 4, value: "opt1" },
      wait_for: { tabId: 1, selector: ".done", waitState: "visible", timeoutMs: 2000 },
      scan_virtual_list: {
        tabId: 1,
        maxScreens: 4,
        stepRatio: 0.75,
      },
      extract_content: {
        tabId: 1,
        scope: "tables",
        tableFormat: "csv",
      },
      windows: { action: "list" },
      cookies: { action: "list", domain: "example.com" },
      storage: { action: "get", tabId: 1, storageType: "local" },
      downloads: { action: "list", limit: 10 },
      history: { action: "search", text: "example" },
      bookmarks: { action: "get_tree" },
      clipboard: { action: "read", tabId: 1 },
      intercept: { action: "list" },
      query: { tabId: 1, selector: "button", limit: 5 },
      console: { tabId: 1, action: "list" },
      capabilities: {},
    };

    const domDiff: DOMDiff = {
      mutated: true,
      added: 1,
      removed: 0,
      attributesChanged: 2,
      textChanged: 1,
      summary: "1 added, 2 attrs changed",
    };

    const emptyNetworkList: NetworkListResult = { requests: [] };
    const snapResult: SnapshotResult = {
      url: "https://example.com",
      title: "Example",
      elements: '[1] button "Submit"',
      elementMap: [
        {
          id: 1,
          role: "button",
          name: "Submit",
          tag: "BUTTON",
          box: { x: 10, y: 20, width: 80, height: 32 },
        },
      ],
      network: [],
      uploadId: "up-1",
    };

    const results: ActionResultMap = {
      snapshot: snapResult,
      interact: {
        ok: true,
        op: "click",
        diff: {
          dom: domDiff,
          network: [],
          urlBefore: "https://example.com",
          urlAfter: "https://example.com/next",
          urlChanged: true,
          stabilized: true,
          timedOut: false,
        },
      },
      eval_js: { result: false, type: "boolean" },
      network: emptyNetworkList,
      upload: { ok: true, count: 1 },
      tabs: { tab: { tabId: 1, url: "https://example.com", title: "Example", active: true } },
      handover: { status: "completed", handoverId: "ho-1", tabId: 1, note: "done" },
      stealth_resolve: {
        rect: { x: 10, y: 20, width: 100, height: 40 },
        metrics: {
          screenX: 0,
          screenY: 0,
          outerWidth: 1440,
          outerHeight: 900,
          innerWidth: 1440,
          innerHeight: 820,
          devicePixelRatio: 1.5,
        },
        url: "https://www.zhipin.com/web/geek/job",
        diffId: "sdiff-1",
      },
      stealth_diff: {
        dom: domDiff,
        network: [],
        urlBefore: "https://www.zhipin.com/",
        urlAfter: "https://www.zhipin.com/web/geek/job",
        urlChanged: true,
        stabilized: true,
        timedOut: false,
      },
      stealth_select_option: { ok: true, op: "select_option", diff: { dom: domDiff, network: [], urlBefore: "", urlAfter: "", urlChanged: false, stabilized: true, timedOut: false } },
      wait_for: { ok: true, op: "wait_for", diff: { dom: domDiff, network: [], urlBefore: "", urlAfter: "", urlChanged: false, stabilized: true, timedOut: false } },
      scan_virtual_list: {
        url: "https://www.zhipin.com/web/geek/job",
        items: [{ hash: "abcd1234", text: "Senior Go Engineer 30-50K" }],
        screensScanned: 2,
        reachedEnd: true,
        totalUnique: 1,
      },
      extract_content: {
        url: "https://example.com",
        title: "Example",
        scope: "tables",
        content: "a,b\n1,2",
      },
      windows: { windows: [] },
      cookies: { cookies: [], count: 0 },
      storage: { entries: {}, count: 0 },
      downloads: { downloads: [], count: 0 },
      history: { items: [], count: 0 },
      bookmarks: { tree: [] },
      clipboard: { text: "hello", ok: true },
      intercept: { rules: [], count: 0 },
      query: { url: "https://example.com", totalMatched: 0, elements: [] },
      console: { entries: [], ok: true },
      capabilities: {
        extensionId: "test-id",
        version: "0.1.0",
        incognitoAllowed: true,
        fileSchemeAllowed: true,
        permissions: ["tabs"],
        hostPermissions: ["<all_urls>"],
        chromeRestrictedPrefixes: ["chrome://"],
        warnings: [],
      },
    };

    const roundTrippedPayloads = JSON.parse(JSON.stringify(payloads)) as ActionPayloadMap;
    const roundTrippedResults = JSON.parse(JSON.stringify(results)) as ActionResultMap;

    expect(roundTrippedPayloads).toEqual(payloads);
    expect(roundTrippedResults).toEqual(results);
    expect(Object.keys(domDiff).sort()).toEqual([
      "added",
      "attributesChanged",
      "mutated",
      "removed",
      "summary",
      "textChanged",
    ]);
    expect(JSON.stringify(emptyNetworkList)).toBe('{"requests":[]}');
    const emptyTabsList: TabsResult = { tabs: [] };
    expect(JSON.stringify(emptyTabsList)).toBe('{"tabs":[]}');

    const falsyEvalCases: EvalJsResult[] = [
      { result: null, type: "object" },
      { result: false, type: "boolean" },
      { result: 0, type: "number" },
      { result: "", type: "string" },
    ];
    for (const c of falsyEvalCases) {
      const parsed = JSON.parse(JSON.stringify(c)) as EvalJsResult;
      expect(parsed).toEqual(c);
    }
  });

  it("round-trips async event and HTTP Data Plane contracts", () => {
    const risk: RiskDetectedPayload = { reason: "captcha", url: "https://example.com" };
    const hoReq: HandoverRequestedPayload = { handoverId: "ho-1", tabId: 1, reason: "2fa" };
    const upReq: UploadRequest = { reqId: "r1", data: "YWJj" };
    const upResp: UploadResponse = { ok: true, uploadId: "u1" };
    const hoCompleteReq: HandoverCompleteRequest = { handoverId: "ho-1", resumed: true, note: "ok" };
    const hoCompleteResp: HandoverCompleteResponse = { ok: true };
    const health: HealthResponse = { ok: true };

    for (const item of [risk, hoReq, upReq, upResp, hoCompleteReq, hoCompleteResp, health]) {
      expect(JSON.parse(JSON.stringify(item))).toEqual(item);
    }
  });
});

describe("MV3 manifest.json & deterministic Extension ID", () => {
  it("satisfies MV3 manifest requirements and derives fixed Extension ID via Web Crypto SHA-256", async () => {
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.permissions).toEqual([
      "debugger",
      "nativeMessaging",
      "alarms",
      "tabs",
      "activeTab",
      "scripting",
      "tabGroups",
      "sidePanel",
      "downloads",
      "cookies",
      "browsingData",
      "storage",
      "sessions",
      "history",
      "bookmarks",
      "clipboardRead",
      "clipboardWrite",
      "declarativeNetRequest",
      "declarativeNetRequestWithHostAccess",
      "webRequest",
    ]);
    expect(manifest.side_panel).toEqual({
      default_path: "sidepanel.html",
    });
    expect(manifest.host_permissions).toEqual(["<all_urls>"]);
    expect(manifest.background).toEqual({
      service_worker: "src/service-worker.ts",
      type: "module",
    });
    expect(manifest.content_scripts).toEqual([
      {
        matches: ["<all_urls>"],
        js: ["src/content-script.ts"],
      },
    ]);

    expect(typeof manifest.key).toBe("string");
    expect(manifest.key.length).toBe(392);

    const derivedId = await deriveExtensionIdFromSpkiBase64(manifest.key);
    expect(derivedId).toMatch(/^[a-p]{32}$/);
    expect(derivedId).toBe(EXPECTED_EXTENSION_ID);
  });
});
