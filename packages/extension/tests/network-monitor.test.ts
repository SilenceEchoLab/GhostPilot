import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CdpManager } from "../src/cdp-manager";
import { NetworkMonitor } from "../src/network-monitor";
import { NETWORK_BUFFER_CAP } from "../src/types/protocol";
import { installMockChrome } from "./helpers/mock-chrome";

describe("NetworkMonitor (F10)", () => {
  let mock: ReturnType<typeof installMockChrome>;
  let cdp: CdpManager;
  let monitor: NetworkMonitor;

  beforeEach(() => {
    vi.useFakeTimers();
    mock = installMockChrome();
    cdp = new CdpManager();
    monitor = new NetworkMonitor(cdp);
  });

  afterEach(() => {
    monitor.dispose();
    cdp.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("ignores static assets and tracks requestWillBeSent -> responseReceived -> loadingFinished", async () => {
    await monitor.enableForTab(1);

    mock.chrome.debugger.onEvent.emit({ tabId: 1 }, "Network.requestWillBeSent", {
      requestId: "img-1",
      request: { url: "https://example.com/logo.png?v=1", method: "GET" },
    });
    mock.chrome.debugger.onEvent.emit({ tabId: 1 }, "Network.requestWillBeSent", {
      requestId: "css-1",
      request: { url: "https://example.com/app.css", method: "GET" },
    });
    mock.chrome.debugger.onEvent.emit({ tabId: 1 }, "Network.requestWillBeSent", {
      requestId: "api-1",
      request: { url: "https://example.com/api/items", method: "POST" },
    });

    vi.advanceTimersByTime(45);
    mock.chrome.debugger.onEvent.emit({ tabId: 1 }, "Network.responseReceived", {
      requestId: "api-1",
      response: { status: 201 },
    });

    expect(monitor.getPendingCount(1)).toBe(0);
    expect(monitor.getEntries(1)).toEqual([
      {
        requestId: "api-1",
        method: "POST",
        url: "https://example.com/api/items",
        status: 201,
        durationMs: 45,
      },
    ]);

    // loadingFinished refines durationMs to completion
    vi.advanceTimersByTime(30);
    mock.chrome.debugger.onEvent.emit({ tabId: 1 }, "Network.loadingFinished", {
      requestId: "api-1",
    });
    expect(monitor.getEntries(1)[0].durationMs).toBe(75);
  });

  it("handles Network.loadingFailed and loadingFinished without leaking pendingRequests", async () => {
    await monitor.enableForTab(1);

    mock.chrome.debugger.onEvent.emit({ tabId: 1 }, "Network.requestWillBeSent", {
      requestId: "fail-1",
      request: { url: "https://example.com/api/fail", method: "GET" },
    });
    vi.advanceTimersByTime(12);
    mock.chrome.debugger.onEvent.emit({ tabId: 1 }, "Network.loadingFailed", {
      requestId: "fail-1",
      errorText: "net::ERR_FAILED",
    });

    // Request that receives loadingFinished without responseReceived
    mock.chrome.debugger.onEvent.emit({ tabId: 1 }, "Network.requestWillBeSent", {
      requestId: "skip-1",
      request: { url: "https://example.com/api/skip", method: "GET" },
    });
    mock.chrome.debugger.onEvent.emit({ tabId: 1 }, "Network.loadingFinished", {
      requestId: "skip-1",
    });

    expect(monitor.getPendingCount()).toBe(0);
    expect(monitor.getEntries(1)).toEqual([
      {
        requestId: "fail-1",
        method: "GET",
        url: "https://example.com/api/fail",
        status: 0,
        durationMs: 12,
      },
    ]);
  });

  it("enforces 50-entry circular buffer cap and monotonic watermarks past eviction", async () => {
    await monitor.enableForTab(2);

    const emitRequest = (index: number) => {
      const id = `req-${index}`;
      mock.chrome.debugger.onEvent.emit({ tabId: 2 }, "Network.requestWillBeSent", {
        requestId: id,
        request: { url: `https://example.com/api/${index}`, method: "GET" },
      });
      mock.chrome.debugger.onEvent.emit({ tabId: 2 }, "Network.responseReceived", {
        requestId: id,
        response: { status: 200 },
      });
    };

    for (let i = 1; i <= 65; i++) {
      emitRequest(i);
    }

    const entries = monitor.getEntries(2);
    expect(entries).toHaveLength(NETWORK_BUFFER_CAP);
    expect(entries[0].requestId).toBe("req-16");
    expect(entries[entries.length - 1].requestId).toBe("req-65");

    // Capture watermark while buffer is full (50 items), then emit 3 more requests
    const watermark = monitor.getWatermark(2);
    expect(watermark).toBe(65);
    expect(monitor.getEntriesSince(2, watermark)).toEqual([]);

    emitRequest(66);
    emitRequest(67);
    emitRequest(68);

    const delta = monitor.getEntriesSince(2, watermark);
    expect(delta.map((e) => e.requestId)).toEqual(["req-66", "req-67", "req-68"]);
  });

  it("clears monitoredTabs and pendingRequests on CdpManager detach and maps missing getResponseBody to ERR_NOT_FOUND", async () => {
    await monitor.enableForTab(3);
    mock.chrome.debugger.onEvent.emit({ tabId: 3 }, "Network.requestWillBeSent", {
      requestId: "pending-3",
      request: { url: "https://example.com/api/slow", method: "GET" },
    });
    expect(monitor.getPendingCount(3)).toBe(1);

    await cdp.detach(3);
    expect(monitor.getPendingCount(3)).toBe(0);

    // Re-enabling re-sends Network.enable after detach
    const callsBefore = mock.chrome.debugger.sendCommand.mock.calls.length;
    await monitor.enableForTab(3);
    const newMethods = mock.chrome.debugger.sendCommand.mock.calls
      .slice(callsBefore)
      .map((c) => c[1]);
    expect(newMethods).toContain("Network.enable");

    // Missing resource in getResponseBody maps to ERR_NOT_FOUND
    mock.chrome.debugger.sendCommand.mockImplementationOnce(
      (_target, _method, _params, cb) => {
        mock.chrome.runtime.lastError = {
          message: "No resource with given identifier found",
        };
        cb?.();
        mock.chrome.runtime.lastError = undefined;
      },
    );
    await expect(monitor.getResponseBody(3, "missing-id")).rejects.toMatchObject({
      code: "ERR_NOT_FOUND",
    });
  });
});
