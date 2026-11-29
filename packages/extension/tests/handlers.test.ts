import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CdpManager } from "../src/cdp-manager";
import { ElementRegistry } from "../src/element-registry";
import { handleEvalJS } from "../src/handlers/eval-js";
import { handleHandover } from "../src/handlers/handover";
import { handleInteract } from "../src/handlers/interact";
import { handleNetwork } from "../src/handlers/network";
import { handleTabs } from "../src/handlers/tabs";
import { handleUpload } from "../src/handlers/upload";
import { NetworkMonitor } from "../src/network-monitor";
import { createServiceWorker, type ServiceWorkerRuntime } from "../src/service-worker";
import type { NativeFrame } from "../src/types/protocol";
import { installMockChrome } from "./helpers/mock-chrome";

describe("M4 Tool Handlers & Async Events (F13–F19)", () => {
  let mock: ReturnType<typeof installMockChrome>;
  let cdp: CdpManager;
  let network: NetworkMonitor;
  let registry: ElementRegistry;
  let sw: ServiceWorkerRuntime | null = null;

  beforeEach(() => {
    mock = installMockChrome();
    cdp = new CdpManager();
    network = new NetworkMonitor(cdp);
    registry = new ElementRegistry();
  });

  afterEach(() => {
    sw?.dispose();
    sw = null;
    network.dispose();
    cdp.dispose();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("handleEvalJS evaluates in main frame, resolves main-world contextId for frameId, supports statement fallback, and rejects unknown frameId", async () => {
    await cdp.attach(1);
    mock.chrome.debugger.onEvent.emit({ tabId: 1 }, "Runtime.executionContextCreated", {
      context: {
        id: 42,
        origin: "https://sub.example.com",
        auxData: { isDefault: true, type: "default", frameId: "frame-child-1" },
      },
    });

    const evalCalls: Array<Record<string, unknown>> = [];
    vi.spyOn(cdp, "send").mockImplementation(async (_tabId, method, params) => {
      const p = (params ?? {}) as Record<string, unknown>;
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "frame-main" },
            childFrames: [{ frame: { id: "frame-child-1" } }],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        evalCalls.push(p);
        const expr = String(p.expression);
        if (expr.includes("const a = 2;") && expr.includes("(\nconst a = 2;")) {
          return {
            result: { type: "object" },
            exceptionDetails: {
              text: "Uncaught SyntaxError: Unexpected token 'const'",
              exception: { className: "SyntaxError", description: "SyntaxError: Unexpected token 'const'" },
            },
          };
        }
        if (expr.includes("const a = 2;")) {
          return { result: { type: "number", value: 6 } };
        }
        if (p.contextId === 42) {
          return { result: { type: "string", value: "child-frame-ok:cross" } };
        }
        return { result: { type: "boolean", value: false } };
      }
      return {};
    });

    // Falsy boolean preserved in main frame
    const mainRes = await handleEvalJS(1, { tabId: 1, expression: "false" }, cdp);
    expect(mainRes).toEqual({ result: false, type: "boolean" });
    expect(evalCalls[0].contextId).toBeUndefined();

    // Child frame uses default main-world contextId (42)
    const childRes = await handleEvalJS(
      1,
      { tabId: 1, expression: "window.__CHILD_VALUE__", frameId: "frame-child-1" },
      cdp,
    );
    expect(childRes).toEqual({ result: "child-frame-ok:cross", type: "string" });
    expect(evalCalls[1].contextId).toBe(42);

    // Multi-statement block falls back cleanly after SyntaxError
    const stmtRes = await handleEvalJS(
      1,
      { tabId: 1, expression: "const a = 2; return a * 3;" },
      cdp,
    );
    expect(stmtRes).toEqual({ result: 6, type: "number" });

    // Unknown frameId -> ERR_NOT_FOUND
    await expect(
      handleEvalJS(1, { tabId: 1, expression: "1 + 1", frameId: "frame-missing" }, cdp),
    ).rejects.toMatchObject({ code: "ERR_NOT_FOUND" });
  });

  it("handleInteract enforces elementId XOR point, press_key virtual key codes, and CJK insertText", async () => {
    registry.setTabElements(1, [
      {
        id: 1,
        backendNodeId: 101,
        box: { x: 10, y: 20, width: 40, height: 20 },
        center: { x: 30, y: 30 },
        role: "textbox",
      },
    ]);

    const cdpCalls: Array<{ method: string; params: unknown }> = [];
    vi.spyOn(cdp, "send").mockImplementation(async (_tabId, method, params) => {
      cdpCalls.push({ method, params });
      if (method === "DOM.getBoxModel") {
        return { model: { border: [10, 20, 50, 20, 50, 40, 10, 40] } };
      }
      return {};
    });
    mock.chrome.scripting.executeScript.mockResolvedValue([
      {
        result: {
          dom: {
            mutated: false,
            added: 0,
            removed: 0,
            attributesChanged: 0,
            textChanged: 0,
            summary: "stable",
          },
          timedOut: false,
        },
      },
    ]);

    // Reject both elementId and point simultaneously
    await expect(
      handleInteract(
        1,
        { tabId: 1, op: "click", elementId: 1, point: { x: 5, y: 5 } },
        cdp,
        network,
        5000,
        registry,
      ),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    // press_key Enter sends windowsVirtualKeyCode: 13
    await handleInteract(
      1,
      { tabId: 1, op: "press_key", key: "Enter" },
      cdp,
      network,
      5000,
      registry,
    );
    expect(cdpCalls).toContainEqual({
      method: "Input.dispatchKeyEvent",
      params: expect.objectContaining({
        type: "keyDown",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
      }),
    });

    // type with CJK uses Input.insertText for non-ASCII characters
    await handleInteract(
      1,
      { tabId: 1, op: "type", elementId: 1, text: "A你" },
      cdp,
      network,
      5000,
      registry,
    );
    expect(cdpCalls).toContainEqual({
      method: "Input.dispatchKeyEvent",
      params: { type: "char", text: "A" },
    });
    expect(cdpCalls).toContainEqual({
      method: "Input.insertText",
      params: { text: "你" },
    });
  });

  it("handleHandover activates tab, emits handover_requested immediately without deadlocking, and forwards risk_detected", async () => {
    const sentFrames: NativeFrame[] = [];
    const res = await handleHandover(
      1,
      { handoverId: "ho_test_1", tabId: 1, reason: "CAPTCHA challenge" },
      (frame) => sentFrames.push(frame),
      { type: "dataplane_config", port: 51234, token: "tok" },
    );

    expect(res).toMatchObject({
      ok: true,
      handoverId: "ho_test_1",
      tabId: 1,
    });
    expect(sentFrames).toEqual([
      {
        type: "event",
        event: "handover_requested",
        tabId: 1,
        payload: {
          handoverId: "ho_test_1",
          tabId: 1,
          reason: "CAPTCHA challenge",
          url: "https://example.com",
        },
      },
    ]);

    // Verify service-worker forwards wb_risk_detected from content script to Native Port
    sw = createServiceWorker();
    const port = mock.getLastPort();
    const sendResp = vi.fn();
    mock.chrome.runtime.onMessage.emit(
      { type: "wb_risk_detected", reason: "captcha_slider", url: "https://example.com/login" },
      { tab: { id: 7, url: "https://example.com/login" } as chrome.tabs.Tab },
      sendResp,
    );
    expect(port.postMessage).toHaveBeenCalledWith({
      type: "event",
      event: "risk_detected",
      tabId: 7,
      payload: {
        reason: "captcha_slider",
        url: "https://example.com/login",
      },
    });
    expect(sendResp).toHaveBeenCalledWith({ ok: true, forwarded: true });
  });

  it("handleNetwork, handleTabs, and handleUpload validate inputs and map errors cleanly", async () => {
    await expect(
      handleNetwork(1, { tabId: 1, action: "get_body" }, network, null),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    await expect(
      handleUpload(1, { tabId: 1, elementId: 1, filePaths: [] }, cdp, registry),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    mock.chrome.tabs.remove.mockRejectedValueOnce(new Error("No tab with id: 999."));
    await expect(
      handleTabs({ action: "close", tabId: 999 }, cdp),
    ).rejects.toMatchObject({ code: "ERR_NOT_FOUND" });
  });
});
