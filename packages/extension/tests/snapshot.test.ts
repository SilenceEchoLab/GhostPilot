import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CdpManager } from "../src/cdp-manager";
import { ElementRegistry } from "../src/element-registry";
import { handleInteract } from "../src/handlers/interact";
import { handleSnapshot } from "../src/handlers/snapshot";
import { handleUpload } from "../src/handlers/upload";
import { NetworkMonitor } from "../src/network-monitor";
import { DATAPLANE_OFFLOAD_THRESHOLD_BYTES } from "../src/types/protocol";
import { installMockChrome } from "./helpers/mock-chrome";

describe("Snapshot, Element Mapping, SoM & >512KB Offload (F9 & F12)", () => {
  let mock: ReturnType<typeof installMockChrome>;
  let cdp: CdpManager;
  let network: NetworkMonitor;
  let registry: ElementRegistry;

  beforeEach(() => {
    mock = installMockChrome();
    cdp = new CdpManager();
    network = new NetworkMonitor(cdp);
    registry = new ElementRegistry();
  });

  afterEach(() => {
    network.dispose();
    cdp.dispose();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("collects frames/viewport/AXTree, resolves boxes with getContentQuads fallback, filters noise/hidden/offscreen, and syncs maps", async () => {
    const sendSpy = vi.spyOn(cdp, "send").mockImplementation(async (_tabId, method, params) => {
      const p = (params ?? {}) as Record<string, unknown>;
      switch (method) {
        case "Network.enable":
          return {};
        case "Page.getFrameTree":
          return {
            frameTree: {
              frame: { id: "frame-main" },
              childFrames: [{ frame: { id: "frame-sub" } }],
            },
          };
        case "Page.getLayoutMetrics":
          return {
            cssVisualViewport: { clientWidth: 1280, clientHeight: 720 },
          };
        case "Accessibility.getFullAXTree":
          if (p.frameId === "frame-main") {
            return {
              nodes: [
                { nodeId: 1, ignored: true, role: { value: "button" }, backendDOMNodeId: 100 },
                {
                  nodeId: 2,
                  role: { value: "button" },
                  name: { value: "Hidden" },
                  properties: [{ name: "hidden", value: { value: true } }],
                  backendDOMNodeId: 101,
                },
                { nodeId: 3, role: { value: "generic" }, name: { value: "Noise" }, backendDOMNodeId: 102 },
                { nodeId: 4, role: { value: "button" }, name: { value: "NoNode" } },
                { nodeId: 5, role: { value: "button" }, name: { value: "Zero" }, backendDOMNodeId: 103 },
                { nodeId: 6, role: { value: "link" }, name: { value: "Offscreen" }, backendDOMNodeId: 104 },
                { nodeId: 7, role: { value: "button" }, name: { value: "Submit" }, backendDOMNodeId: 105 },
              ],
            };
          }
          return {
            nodes: [
              {
                nodeId: 8,
                role: { value: "textbox" },
                name: { value: "Email" },
                value: { value: "a@b.com" },
                properties: [{ name: "placeholder", value: { value: "Enter email" } }],
                backendDOMNodeId: 106,
              },
            ],
          };
        case "DOM.getBoxModel":
          if (p.backendNodeId === 103) {
            return { model: { border: [10, 10, 10, 10, 10, 10, 10, 10] } }; // 0x0
          }
          if (p.backendNodeId === 104) {
            return { model: { border: [1500, 10, 1600, 10, 1600, 40, 1500, 40] } }; // offscreen
          }
          if (p.backendNodeId === 105) {
            return { model: { border: [10, 20, 110, 20, 110, 60, 10, 60] } }; // 100x40
          }
          throw new Error("Could not compute box model");
        case "DOM.getContentQuads":
          if (p.backendNodeId === 106) {
            return { quads: [[20, 80, 220, 80, 220, 112, 20, 112]] }; // 200x32
          }
          return { quads: [] };
        case "DOM.resolveNode":
          return { object: { objectId: `obj-${String(p.backendNodeId)}` } };
        case "Runtime.callFunctionOn":
          return {};
        default:
          return {};
      }
    });

    // Emit isolated context for frame-main so DOM.resolveNode + Runtime.callFunctionOn runs
    mock.chrome.debugger.onEvent.emit({ tabId: 1 }, "Runtime.executionContextCreated", {
      context: {
        id: 77,
        origin: `chrome-extension://${mock.chrome.runtime.id}`,
        auxData: { type: "isolated", isDefault: false, frameId: "frame-main" },
      },
    });

    const result = await handleSnapshot(
      1,
      { tabId: 1 },
      cdp,
      network,
      null,
      "req-1",
      registry,
    );

    expect(result.url).toBe("https://example.com");
    expect(result.title).toBe("Example");
    expect(result.elementMap).toEqual([
      {
        id: 1,
        role: "button",
        name: "Submit",
        frameId: "frame-main",
        box: { x: 10, y: 20, width: 100, height: 40 },
      },
      {
        id: 2,
        role: "textbox",
        name: "Email",
        value: "a@b.com",
        placeholder: "Enter email",
        frameId: "frame-sub",
        box: { x: 20, y: 80, width: 200, height: 32 },
      },
    ]);
    expect(result.elements).toContain('[1] button "Submit"');
    expect(result.elements).toContain('[2] textbox "Email" value="a@b.com"');
    expect(result.elements).not.toContain("Hidden");
    expect(result.elements).not.toContain("Noise");
    expect(result.elements).not.toContain("Zero");
    expect(result.elements).not.toContain("Offscreen");

    // SW ElementRegistry populated with backendNodeIds & centers
    expect(registry.getElement(1, 1)).toEqual({
      id: 1,
      backendNodeId: 105,
      box: { x: 10, y: 20, width: 100, height: 40 },
      center: { x: 60, y: 40 },
      frameId: "frame-main",
      role: "button",
      name: "Submit",
    });
    expect(registry.getElement(1, 2)?.backendNodeId).toBe(106);

    // Content script cleared & synced for frame-main (while cross-origin frame-sub skipped gracefully)
    expect(mock.chrome.tabs.sendMessage).toHaveBeenCalledWith(1, {
      type: "wb_clear_element_map",
    });
    expect(sendSpy).toHaveBeenCalledWith(1, "DOM.resolveNode", {
      backendNodeId: 105,
      executionContextId: 77,
    });
    expect(sendSpy).toHaveBeenCalledWith(
      1,
      "Runtime.callFunctionOn",
      expect.objectContaining({
        objectId: "obj-105",
        arguments: [{ value: 1 }],
      }),
    );
  });

  it("resolves elementId via SW registry + backendNodeId in interact and upload, throwing ERR_STALE_ELEMENT when missing/detached", async () => {
    registry.setTabElements(1, [
      {
        id: 1,
        backendNodeId: 501,
        box: { x: 100, y: 200, width: 80, height: 40 },
        center: { x: 140, y: 220 },
        role: "textbox",
      },
      {
        id: 2,
        backendNodeId: 502,
        box: { x: 10, y: 10, width: 50, height: 20 },
        center: { x: 35, y: 20 },
        role: "button",
      },
    ]);

    const cdpCalls: Array<{ method: string; params: unknown }> = [];
    vi.spyOn(cdp, "send").mockImplementation(async (_tabId, method, params) => {
      cdpCalls.push({ method, params });
      if (method === "DOM.getBoxModel") {
        const p = params as { backendNodeId: number };
        if (p.backendNodeId === 501) {
          return { model: { border: [100, 200, 180, 200, 180, 240, 100, 240] } };
        }
        throw new Error("No node with given id found");
      }
      if (method === "DOM.resolveNode") {
        const p = params as { backendNodeId: number };
        if (p.backendNodeId === 501) {
          return { object: { objectId: "file-obj-1" } };
        }
        throw new Error("Node is detached");
      }
      return {};
    });

    // Mock immediate stability in executeScript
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

    // interact type focuses target (140, 220) first and passes modifiers bitmask
    await handleInteract(
      1,
      { tabId: 1, op: "type", elementId: 1, text: "hi", modifiers: ["Ctrl", "Shift"] },
      cdp,
      network,
      5000,
      registry,
    );
    expect(cdpCalls).toContainEqual({
      method: "Input.dispatchMouseEvent",
      params: {
        type: "mousePressed",
        x: 140,
        y: 220,
        button: "left",
        clickCount: 1,
        modifiers: 10,
      },
    });
    expect(cdpCalls).toContainEqual({
      method: "Input.dispatchKeyEvent",
      params: { type: "char", text: "h", modifiers: 10 },
    });

    // interact scroll uses deltaX / deltaY; drag uses targetPoint
    await handleInteract(
      1,
      { tabId: 1, op: "scroll", point: { x: 50, y: 60 }, deltaX: 15, deltaY: -120 },
      cdp,
      network,
      5000,
      registry,
    );
    expect(cdpCalls).toContainEqual({
      method: "Input.dispatchMouseEvent",
      params: {
        type: "mouseWheel",
        x: 50,
        y: 60,
        deltaX: 15,
        deltaY: -120,
      },
    });

    await handleInteract(
      1,
      { tabId: 1, op: "drag", point: { x: 1, y: 2 }, targetPoint: { x: 30, y: 40 } },
      cdp,
      network,
      5000,
      registry,
    );
    expect(cdpCalls).toContainEqual({
      method: "Input.dispatchMouseEvent",
      params: { type: "mouseReleased", x: 30, y: 40, button: "left", clickCount: 1 },
    });

    // Detached element in interact throws ERR_STALE_ELEMENT (never {x:0,y:0})
    await expect(
      handleInteract(1, { tabId: 1, op: "click", elementId: 2 }, cdp, network, 5000, registry),
    ).rejects.toMatchObject({ code: "ERR_STALE_ELEMENT" });

    // Missing element in interact throws ERR_STALE_ELEMENT
    await expect(
      handleInteract(1, { tabId: 1, op: "click", elementId: 999 }, cdp, network, 5000, registry),
    ).rejects.toMatchObject({ code: "ERR_STALE_ELEMENT" });

    // upload uses DOM.resolveNode + DOM.setFileInputFiles
    const upRes = await handleUpload(
      1,
      { tabId: 1, elementId: 1, filePaths: ["C:\\test\\doc.pdf"] },
      cdp,
      registry,
    );
    expect(upRes).toEqual({ ok: true, count: 1 });
    expect(cdpCalls).toContainEqual({
      method: "DOM.setFileInputFiles",
      params: { files: ["C:\\test\\doc.pdf"], objectId: "file-obj-1" },
    });

    // Detached/missing element in upload throws ERR_STALE_ELEMENT
    await expect(
      handleUpload(1, { tabId: 1, elementId: 2, filePaths: ["C:\\a.txt"] }, cdp, registry),
    ).rejects.toMatchObject({ code: "ERR_STALE_ELEMENT" });
    await expect(
      handleUpload(1, { tabId: 1, elementId: 999, filePaths: ["C:\\a.txt"] }, cdp, registry),
    ).rejects.toMatchObject({ code: "ERR_STALE_ELEMENT" });
  });

  it("rejects som=true without includeScreenshot=true (ERR_INVALID_PARAMS) and cleans up SoM overlay in finally on screenshot failure", async () => {
    await expect(
      handleSnapshot(1, { tabId: 1, som: true }, cdp, network, null, "r-som", registry),
    ).rejects.toMatchObject({ code: "ERR_INVALID_PARAMS" });

    vi.spyOn(cdp, "send").mockImplementation(async (_tabId, method) => {
      if (method === "Accessibility.getFullAXTree") return { nodes: [] };
      if (method === "Page.captureScreenshot") {
        throw new Error("Screenshot failed");
      }
      return {};
    });

    await expect(
      handleSnapshot(
        1,
        { tabId: 1, includeScreenshot: true, som: true },
        cdp,
        network,
        null,
        "r-som-fail",
        registry,
      ),
    ).rejects.toThrow("Screenshot failed");

    const messages = mock.chrome.tabs.sendMessage.mock.calls.map((c) => (c[1] as { type: string }).type);
    expect(messages).toContain("wb_render_som");
    expect(messages).toContain("wb_remove_som");
    expect(messages.indexOf("wb_render_som")).toBeLessThan(messages.indexOf("wb_remove_som"));
  });

  it("enforces exact 512KB offload boundary, sends Authorization Bearer + X-WB-Token, and throws ERR_UPLOAD_FAILED on failure", async () => {
    const inlinePayload = "A".repeat(DATAPLANE_OFFLOAD_THRESHOLD_BYTES); // 524,288 bytes
    const offloadPayload = "B".repeat(DATAPLANE_OFFLOAD_THRESHOLD_BYTES + 1); // 524,289 bytes

    const fetchSpy = vi.fn<
      () => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>
    >(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, uploadId: "req-offload-1" }),
    }));
    vi.stubGlobal("fetch", fetchSpy);

    const sendSpy = vi.spyOn(cdp, "send").mockImplementation(async (_tabId, method) => {
      if (method === "Accessibility.getFullAXTree") return { nodes: [] };
      if (method === "Page.captureScreenshot") return { data: inlinePayload };
      return {};
    });

    // Exact 524,288 bytes -> inline screenshot, no fetch
    const inlineRes = await handleSnapshot(
      1,
      { tabId: 1, includeScreenshot: true },
      cdp,
      network,
      { type: "dataplane_config", port: 50001, token: "tok-123" },
      "req-inline",
      registry,
    );
    expect(inlineRes.screenshot).toBe(inlinePayload);
    expect(inlineRes.uploadId).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();

    // 524,289 bytes -> offloads via POST /upload, omits screenshot
    sendSpy.mockImplementation(async (_tabId, method) => {
      if (method === "Accessibility.getFullAXTree") return { nodes: [] };
      if (method === "Page.captureScreenshot") return { data: offloadPayload };
      return {};
    });

    const offloadRes = await handleSnapshot(
      1,
      { tabId: 1, includeScreenshot: true },
      cdp,
      network,
      { type: "dataplane_config", port: 50001, token: "tok-123" },
      "req-offload-1",
      registry,
    );
    expect(offloadRes.uploadId).toBe("req-offload-1");
    expect(offloadRes.screenshot).toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledWith(
      "http://127.0.0.1:50001/upload",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer tok-123",
          "X-WB-Token": "tok-123",
          "X-WB-ReqId": "req-offload-1",
        }),
        body: JSON.stringify({ reqId: "req-offload-1", data: offloadPayload }),
      }),
    );

    // Missing dataplaneConfig -> ERR_UPLOAD_FAILED
    await expect(
      handleSnapshot(
        1,
        { tabId: 1, includeScreenshot: true },
        cdp,
        network,
        null,
        "req-no-dp",
        registry,
      ),
    ).rejects.toMatchObject({ code: "ERR_UPLOAD_FAILED" });

    // HTTP 500 -> ERR_UPLOAD_FAILED
    fetchSpy.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({}),
    });
    await expect(
      handleSnapshot(
        1,
        { tabId: 1, includeScreenshot: true },
        cdp,
        network,
        { type: "dataplane_config", port: 50001, token: "tok-123" },
        "req-500",
        registry,
      ),
    ).rejects.toMatchObject({ code: "ERR_UPLOAD_FAILED" });
  });

  it("maintains WeakMap/WeakRef element maps and SoM overlay DOM nodes in content-script.ts", async () => {
    const elementsById = new Map<string, FakeDomEl>();
    class FakeDomEl {
      id = "";
      textContent = "";
      style: Record<string, string> = {};
      attrs: Record<string, string> = {};
      children: FakeDomEl[] = [];
      parent: FakeDomEl | null = null;
      setAttribute(k: string, v: string) {
        this.attrs[k] = v;
        if (k === "id") this.id = v;
      }
      appendChild(child: FakeDomEl) {
        child.parent = this;
        this.children.push(child);
        if (child.id) elementsById.set(child.id, child);
        return child;
      }
      remove() {
        if (this.id) elementsById.delete(this.id);
        if (this.parent) {
          this.parent.children = this.parent.children.filter((c) => c !== this);
        }
      }
    }

    const fakeBody = new FakeDomEl();
    const fakeDoc = {
      body: fakeBody,
      documentElement: fakeBody,
      createElement: () => {
        const el = new FakeDomEl();
        return new Proxy(el, {
          set(target, prop, value) {
            (target as any)[prop] = value;
            if (prop === "id" && typeof value === "string") {
              elementsById.set(value, target);
            }
            return true;
          },
        });
      },
      getElementById: (id: string) => elementsById.get(id) ?? null,
      querySelector: () => fakeBody,
    };
    const fakeWin = {};

    vi.stubGlobal("document", fakeDoc);
    vi.stubGlobal("window", fakeWin);

    vi.resetModules();
    const cs = await import("../src/content-script");

    const elRef = fakeBody as unknown as Element;
    const wbMap = (fakeWin as any).__wbElementMap;
    const wbGet = (fakeDoc as any).__wbGetElement;
    expect(wbMap).toBeDefined();
    expect(wbGet).toBeTypeOf("function");

    wbMap.set(42, elRef);
    expect(wbMap.get(42)).toBe(elRef);
    expect(wbGet(42)).toBe(elRef);
    expect(wbMap.getId(elRef)).toBe(42);

    // Clear clears both WeakMap and Map<number, WeakRef<Element>>
    const clearResp = vi.fn();
    mock.chrome.runtime.onMessage.emit(
      { type: "wb_clear_element_map" },
      {},
      clearResp,
    );
    expect(clearResp).toHaveBeenCalledWith({ ok: true });
    expect(wbMap.get(42)).toBeUndefined();
    expect(wbMap.getId(elRef)).toBeUndefined();

    // Render and remove SoM overlay
    cs.renderSomOverlayInDocument(fakeDoc as unknown as Document, [
      { id: 1, box: { x: 10, y: 20, width: 50, height: 30 } },
    ]);
    const overlay = fakeDoc.getElementById("__wb-som-overlay");
    expect(overlay).not.toBeNull();
    expect(overlay?.style.pointerEvents).toBe("none");
    expect(overlay?.children).toHaveLength(1);
    expect(overlay?.children[0].attrs["data-wb-som-id"]).toBe("1");

    cs.removeSomOverlayInDocument(fakeDoc as unknown as Document);
    expect(fakeDoc.getElementById("__wb-som-overlay")).toBeNull();
  });
});
