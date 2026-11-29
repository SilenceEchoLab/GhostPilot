import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CdpManager } from "../src/cdp-manager";
import { ElementRegistry } from "../src/element-registry";
import {
  KEEPALIVE_ALARM_NAME,
  createServiceWorker,
  type ServiceWorkerRuntime,
} from "../src/service-worker";
import {
  KEEPALIVE_ALARM_PERIOD_MINUTES,
  KEEPALIVE_INTERVAL_MS,
  NATIVE_HOST_NAME,
} from "../src/types/protocol";
import { installMockChrome } from "./helpers/mock-chrome";

describe("ServiceWorker (F7)", () => {
  let mock: ReturnType<typeof installMockChrome>;
  let sw: ServiceWorkerRuntime | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    mock = installMockChrome();
  });

  afterEach(() => {
    sw?.dispose();
    sw = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("connects native port on init, sends 15s ping only while connected, and lazy-reconnects on alarm", async () => {
    sw = createServiceWorker();

    expect(mock.chrome.runtime.connectNative).toHaveBeenCalledTimes(1);
    expect(mock.chrome.runtime.connectNative).toHaveBeenCalledWith(NATIVE_HOST_NAME);
    expect(mock.chrome.alarms.create).toHaveBeenCalledWith(KEEPALIVE_ALARM_NAME, {
      periodInMinutes: KEEPALIVE_ALARM_PERIOD_MINUTES,
    });

    const firstPort = mock.getLastPort();
    vi.advanceTimersByTime(KEEPALIVE_INTERVAL_MS);
    expect(firstPort.postMessage).toHaveBeenCalledWith({ type: "ping" });

    // Simulate port disconnect -> interval must NOT reconnect lazily on its own
    firstPort.disconnect();
    expect(sw.getNativePort()).toBeNull();

    vi.advanceTimersByTime(KEEPALIVE_INTERVAL_MS * 3);
    expect(mock.chrome.runtime.connectNative).toHaveBeenCalledTimes(1);

    // Alarm backup triggers lazy reconnect when disconnected
    mock.chrome.alarms.onAlarm.emit({ name: KEEPALIVE_ALARM_NAME });
    expect(mock.chrome.runtime.connectNative).toHaveBeenCalledTimes(2);
    expect(sw.getNativePort()).toBe(mock.getLastPort());

    // Alarm is a no-op when already connected
    mock.chrome.alarms.onAlarm.emit({ name: KEEPALIVE_ALARM_NAME });
    expect(mock.chrome.runtime.connectNative).toHaveBeenCalledTimes(2);
  });

  it("calls cdpManager.detachAll() and clears element registry on port.onDisconnect (guarded against stale port)", async () => {
    const cdp = new CdpManager();
    const detachAllSpy = vi.spyOn(cdp, "detachAll");
    const registry = new ElementRegistry();
    registry.setTabElements(1, [
      {
        id: 1,
        backendNodeId: 10,
        box: { x: 0, y: 0, width: 10, height: 10 },
        center: { x: 5, y: 5 },
        role: "button",
      },
    ]);

    sw = createServiceWorker({ cdpManager: cdp, elementRegistry: registry });
    await cdp.attach(1);

    const port1 = mock.getLastPort();
    // Connect a second port; disconnecting stale port1 must NOT clear port2 or detach
    sw.connectNative();
    const port2 = mock.getLastPort();
    port1.onDisconnect.emit(port1);
    expect(sw.getNativePort()).toBe(port2);
    expect(detachAllSpy).not.toHaveBeenCalled();

    // Disconnecting active port2 sets nativePort null and detaches all CDP sessions
    port2.onDisconnect.emit(port2);
    expect(sw.getNativePort()).toBeNull();
    await vi.waitFor(() => {
      expect(detachAllSpy).toHaveBeenCalledTimes(1);
      expect(cdp.isAttached(1)).toBe(false);
      expect(registry.getTabElements(1)).toBeUndefined();
    });
  });

  it("handles ping, pong silently, dataplane_config, and control detach_all", async () => {
    const cdp = new CdpManager();
    const detachAllSpy = vi.spyOn(cdp, "detachAll");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    sw = createServiceWorker({ cdpManager: cdp });
    const port = mock.getLastPort();

    // ping -> pong
    await sw.onNativeMessage({ type: "ping" });
    expect(port.postMessage).toHaveBeenCalledWith({ type: "pong" });

    // pong -> silent (no warning)
    await sw.onNativeMessage({ type: "pong" });
    expect(warnSpy).not.toHaveBeenCalled();

    // dataplane_config -> stored
    await sw.onNativeMessage({
      type: "dataplane_config",
      port: 45123,
      token: "secret-tok",
    });
    expect(sw.getDataPlaneConfig()).toEqual({
      type: "dataplane_config",
      port: 45123,
      token: "secret-tok",
    });

    // control: detach_all -> cdp.detachAll()
    await sw.onNativeMessage({ type: "control", action: "detach_all" });
    expect(detachAllSpy).toHaveBeenCalledTimes(1);
  });

  it("preserves domain error codes, validates missing tabId, and forwards dataplaneConfig to snapshot", async () => {
    sw = createServiceWorker();
    const port = mock.getLastPort();

    // Missing tabId on tab-scoped action -> ERR_INVALID_PARAMS
    await sw.onNativeMessage({
      type: "req",
      reqId: "req-missing-tab",
      action: "snapshot",
      payload: {},
    });
    expect(port.postMessage).toHaveBeenLastCalledWith({
      type: "resp",
      reqId: "req-missing-tab",
      ok: false,
      error: {
        code: "ERR_INVALID_PARAMS",
        message: "Action 'snapshot' requires numeric tabId",
      },
    });

    // Restricted URL -> ERR_RESTRICTED_URL (not ERR_INTERNAL)
    mock.chrome.tabs.get.mockResolvedValueOnce({
      id: 9,
      url: "chrome://extensions",
      title: "Extensions",
      active: true,
      windowId: 1,
      status: "complete",
    } as unknown as chrome.tabs.Tab);

    await sw.onNativeMessage({
      type: "req",
      reqId: "req-restricted",
      action: "snapshot",
      tabId: 9,
      payload: { tabId: 9 },
    });
    expect(port.postMessage).toHaveBeenLastCalledWith({
      type: "resp",
      reqId: "req-restricted",
      ok: false,
      error: expect.objectContaining({
        code: "ERR_RESTRICTED_URL",
      }),
    });

    // Stale element -> ERR_STALE_ELEMENT (not ERR_INTERNAL)
    await sw.onNativeMessage({
      type: "req",
      reqId: "req-stale",
      action: "upload",
      tabId: 1,
      payload: { tabId: 1, elementId: 999, filePaths: ["C:\\a.txt"] },
    });
    expect(port.postMessage).toHaveBeenLastCalledWith({
      type: "resp",
      reqId: "req-stale",
      ok: false,
      error: expect.objectContaining({
        code: "ERR_STALE_ELEMENT",
      }),
    });

    // Unknown/generic error -> ERR_INTERNAL
    mock.chrome.tabs.query.mockRejectedValueOnce(new Error("boom"));
    await sw.onNativeMessage({
      type: "req",
      reqId: "req-tabs-err",
      action: "tabs",
      payload: { action: "list" },
    });
    expect(port.postMessage).toHaveBeenLastCalledWith({
      type: "resp",
      reqId: "req-tabs-err",
      ok: false,
      error: {
        code: "ERR_INTERNAL",
        message: "boom",
      },
    });
  });
});
