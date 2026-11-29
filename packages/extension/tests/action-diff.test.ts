import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  armPreActionObserver,
  observeStability,
  waitForActionDiff,
} from "../src/action-diff";
import { CdpManager } from "../src/cdp-manager";
import { ElementRegistry } from "../src/element-registry";
import { handleInteract } from "../src/handlers/interact";
import { NetworkMonitor } from "../src/network-monitor";
import {
  DOM_STABILIZE_MAX_MS,
  DOM_STABILIZE_QUIET_MS,
} from "../src/types/protocol";
import { installMockChrome } from "./helpers/mock-chrome";

type MutationCallbackFn = (records: Array<{
  type: string;
  addedNodes: unknown[];
  removedNodes: unknown[];
}>) => void;

class MockMutationObserver {
  static instances: MockMutationObserver[] = [];
  private cb: MutationCallbackFn;
  disconnected = false;

  constructor(cb: MutationCallbackFn) {
    this.cb = cb;
    MockMutationObserver.instances.push(this);
  }

  observe(): void {}

  disconnect(): void {
    this.disconnected = true;
  }

  trigger(records: Array<{ type: string; addedNodes?: unknown[]; removedNodes?: unknown[] }>): void {
    if (this.disconnected) return;
    this.cb(
      records.map((r) => ({
        type: r.type,
        addedNodes: r.addedNodes ?? [],
        removedNodes: r.removedNodes ?? [],
      })),
    );
  }
}

describe("ActionDiff & DOM Stabilization (F11)", () => {
  let mock: ReturnType<typeof installMockChrome>;

  beforeEach(() => {
    vi.useFakeTimers();
    MockMutationObserver.instances = [];
    mock = installMockChrome();
    vi.stubGlobal("document", { documentElement: {} });
    vi.stubGlobal("MutationObserver", MockMutationObserver);
  });

  afterEach(() => {
    delete (globalThis as { __wbDiffState?: unknown }).__wbDiffState;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("resolves after 300ms quiet window when no mutations occur or after last mutation", async () => {
    // 1. No mutations -> resolves at 300ms with stable
    const p1 = observeStability(DOM_STABILIZE_QUIET_MS, DOM_STABILIZE_MAX_MS);
    await vi.advanceTimersByTimeAsync(DOM_STABILIZE_QUIET_MS);
    const r1 = await p1;
    expect(r1).toEqual({
      dom: {
        mutated: false,
        added: 0,
        removed: 0,
        attributesChanged: 0,
        textChanged: 0,
        summary: "stable",
      },
      timedOut: false,
    });
    expect(Object.keys(r1.dom).sort()).toEqual([
      "added",
      "attributesChanged",
      "mutated",
      "removed",
      "summary",
      "textChanged",
    ]);

    // 2. Mutation at 150ms resets quiet window -> resolves at 450ms with mutated=true, timedOut=false
    MockMutationObserver.instances = [];
    const p2 = observeStability(DOM_STABILIZE_QUIET_MS, DOM_STABILIZE_MAX_MS);
    const obs = MockMutationObserver.instances[0];
    await vi.advanceTimersByTimeAsync(150);
    obs.trigger([{ type: "childList", addedNodes: [{}] }, { type: "attributes" }]);
    await vi.advanceTimersByTimeAsync(299);
    // Still waiting until 300ms quiet
    let settled = false;
    void p2.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const r2 = await p2;
    expect(r2.timedOut).toBe(false);
    expect(r2.dom.mutated).toBe(true);
    expect(r2.dom.added).toBe(1);
    expect(r2.dom.attributesChanged).toBe(1);
  });

  it("CRITICAL regression: returns timedOut=true even when mutations occurred before 1200ms max cap", async () => {
    const p = observeStability(DOM_STABILIZE_QUIET_MS, DOM_STABILIZE_MAX_MS);
    const obs = MockMutationObserver.instances[0];

    // Emit mutations every 200ms continuously past 1200ms
    for (let t = 200; t <= 1200; t += 200) {
      await vi.advanceTimersByTimeAsync(200);
      obs.trigger([{ type: "childList", addedNodes: [{}] }]);
    }

    const res = await p;
    expect(res.timedOut).toBe(true);
    expect(res.dom.mutated).toBe(true);
    expect(res.dom.added).toBeGreaterThan(0);
    expect(res.dom.summary).toContain("timeout");
  });

  it("captures pre-action mutations via armPreActionObserver and merges into observeStability", async () => {
    armPreActionObserver();
    const preObs = MockMutationObserver.instances[0];
    preObs.trigger([{ type: "characterData" }, { type: "childList", removedNodes: [{}] }]);

    const p = observeStability(DOM_STABILIZE_QUIET_MS, DOM_STABILIZE_MAX_MS);
    await vi.advanceTimersByTimeAsync(DOM_STABILIZE_QUIET_MS);
    const res = await p;

    expect(res.timedOut).toBe(false);
    expect(res.dom.mutated).toBe(true);
    expect(res.dom.removed).toBe(1);
    expect(res.dom.textChanged).toBe(1);
  });

  it("wires handleInteract with stabilized=false/timedOut=true on mutated timeout and uses F10 watermark past 50 entries", async () => {
    const cdp = new CdpManager();
    const network = new NetworkMonitor(cdp);
    const registry = new ElementRegistry();
    await network.enableForTab(1);

    // Fill 55 network entries before interact
    for (let i = 1; i <= 55; i++) {
      mock.chrome.debugger.onEvent.emit({ tabId: 1 }, "Network.requestWillBeSent", {
        requestId: `pre-${i}`,
        request: { url: `https://example.com/pre/${i}`, method: "GET" },
      });
      mock.chrome.debugger.onEvent.emit({ tabId: 1 }, "Network.responseReceived", {
        requestId: `pre-${i}`,
        response: { status: 200 },
      });
    }

    mock.chrome.scripting.executeScript.mockImplementation(async (injection: unknown) => {
      const inj = injection as { func: (...a: any[]) => any; args?: any[] };
      if (inj.func.name === "armPreActionObserver") {
        inj.func();
        // Simulate a network call fired during the interaction
        mock.chrome.debugger.onEvent.emit({ tabId: 1 }, "Network.requestWillBeSent", {
          requestId: "post-1",
          request: { url: "https://example.com/api/click", method: "POST" },
        });
        mock.chrome.debugger.onEvent.emit({ tabId: 1 }, "Network.responseReceived", {
          requestId: "post-1",
          response: { status: 204 },
        });
        return [{ result: undefined }];
      }
      // Return mutated + timedOut result from stability observer
      return [
        {
          result: {
            dom: {
              mutated: true,
              added: 3,
              removed: 0,
              attributesChanged: 1,
              textChanged: 0,
              summary: "+3/-0 nodes, 1 attr, 0 text (timeout)",
            },
            timedOut: true,
          },
        },
      ];
    });

    const res = await handleInteract(
      1,
      { tabId: 1, op: "click", point: { x: 10, y: 20 } },
      cdp,
      network,
      5000,
      registry,
    );

    expect(res.ok).toBe(true);
    expect(res.diff.stabilized).toBe(false);
    expect(res.diff.timedOut).toBe(true);
    expect(res.diff.dom.mutated).toBe(true);
    expect(res.diff.network.map((n) => n.requestId)).toEqual(["post-1"]);

    network.dispose();
    cdp.dispose();
  });

  it("handles navigation interruption by waiting for chrome.tabs.onUpdated complete within timeout", async () => {
    mock.chrome.scripting.executeScript.mockRejectedValueOnce(
      new Error("Frame with ID 0 was removed due to navigation"),
    );
    mock.chrome.tabs.get.mockResolvedValueOnce({
      id: 1,
      url: "https://example.com/next",
      status: "loading",
    } as unknown as chrome.tabs.Tab);

    const p = waitForActionDiff(1, "https://example.com", 5000);
    await vi.waitFor(() => {
      expect(mock.chrome.tabs.onUpdated.addListener).toHaveBeenCalled();
    });

    mock.chrome.tabs.onUpdated.emit(
      1,
      { status: "complete" },
      { id: 1, url: "https://example.com/next", status: "complete" } as chrome.tabs.Tab,
    );

    const res = await p;
    expect(res.timedOut).toBe(false);
    expect(res.dom.mutated).toBe(true);
    expect(res.dom.summary).toBe("navigated");

    // Timeout during slow navigation resolves with timedOut=true
    mock.chrome.scripting.executeScript.mockRejectedValueOnce(
      new Error("Execution context was destroyed"),
    );
    mock.chrome.tabs.get.mockResolvedValueOnce({
      id: 1,
      url: "https://example.com/slow",
      status: "loading",
    } as unknown as chrome.tabs.Tab);

    const pSlow = waitForActionDiff(1, "https://example.com", 500);
    await vi.advanceTimersByTimeAsync(500);
    const slowRes = await pSlow;
    expect(slowRes.timedOut).toBe(true);
    expect(slowRes.dom.summary).toBe("timeout");
  });
});
