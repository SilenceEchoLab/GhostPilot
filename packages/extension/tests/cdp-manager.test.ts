import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CdpManager, isRestrictedUrl } from "../src/cdp-manager";
import { ExtensionError } from "../src/types/protocol";
import { installMockChrome } from "./helpers/mock-chrome";

describe("CdpManager (F8)", () => {
  let mock: ReturnType<typeof installMockChrome>;
  let cdp: CdpManager;

  beforeEach(() => {
    mock = installMockChrome();
    cdp = new CdpManager();
  });

  afterEach(() => {
    cdp.dispose();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("attaches with CDP 1.3, enables required domains, and coalesces concurrent attaches", async () => {
    let resolveAttach!: () => void;
    mock.chrome.debugger.attach.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveAttach = resolve;
        }),
    );

    const p1 = cdp.attach(10);
    const p2 = cdp.attach(10);

    // Let chrome.tabs.get resolve before debugger.attach
    await vi.waitFor(() => {
      expect(mock.chrome.debugger.attach).toHaveBeenCalledTimes(1);
    });
    expect(mock.chrome.debugger.attach).toHaveBeenCalledWith({ tabId: 10 }, "1.3", expect.any(Function));

    resolveAttach();
    await Promise.all([p1, p2]);

    expect(cdp.isAttached(10)).toBe(true);
    const enabledMethods = mock.chrome.debugger.sendCommand.mock.calls.map(
      (call) => call[1],
    );
    expect(enabledMethods).toEqual([
      "Page.enable",
      "DOM.enable",
      "Accessibility.enable",
      "Network.enable",
      "Runtime.enable",
    ]);

    // Subsequent attach is a no-op
    await cdp.attach(10);
    expect(mock.chrome.debugger.attach).toHaveBeenCalledTimes(1);
  });

  it("rejects restricted URLs (including pendingUrl and Web Store) with ERR_RESTRICTED_URL", async () => {
    const restrictedUrls = [
      "chrome://settings",
      "edge://flags",
      "about:blank",
      "chrome-extension://abcdef/popup.html",
      "devtools://devtools/bundled/inspector.html",
      "view-source:https://example.com",
      "chrome-search://local-ntp",
      "chrome-untrusted://crosh",
      "https://chrome.google.com/webstore/detail/xyz",
      "https://chromewebstore.google.com/detail/xyz",
    ];

    for (const url of restrictedUrls) {
      expect(isRestrictedUrl(url)).toBe(true);
      mock.chrome.tabs.get.mockResolvedValueOnce({
        id: 5,
        url: "",
        pendingUrl: url,
        title: "",
        active: true,
        windowId: 1,
        status: "loading",
      } as unknown as chrome.tabs.Tab);

      await expect(cdp.attach(5)).rejects.toMatchObject({
        code: "ERR_RESTRICTED_URL",
      });
    }
    expect(mock.chrome.debugger.attach).not.toHaveBeenCalled();

    const allowedUrls = [
      "https://example.com",
      "http://localhost:8080/app",
      "file:///tmp/test.html",
      "data:text/html,<h1>hello</h1>",
    ];
    for (const url of allowedUrls) {
      expect(isRestrictedUrl(url)).toBe(false);
    }
  });

  it("maps missing tab from chrome.tabs.get to ERR_NOT_FOUND", async () => {
    mock.chrome.tabs.get.mockRejectedValueOnce(new Error("No tab with id: 999"));
    await expect(cdp.attach(999)).rejects.toMatchObject({
      code: "ERR_NOT_FOUND",
    });
    expect(cdp.isAttached(999)).toBe(false);
  });

  it("cleans up attached state and rolls back if domain enablement fails", async () => {
    mock.chrome.debugger.sendCommand.mockImplementationOnce(
      (_target, _method, _params, cb) => {
        mock.chrome.runtime.lastError = { message: "Target closed" };
        cb?.();
        mock.chrome.runtime.lastError = undefined;
      },
    );

    await expect(cdp.attach(7)).rejects.toMatchObject({
      code: "ERR_NOT_FOUND",
    });
    expect(cdp.isAttached(7)).toBe(false);
    expect(mock.chrome.debugger.detach).toHaveBeenCalledWith(
      { tabId: 7 },
      expect.any(Function),
    );
  });

  it("clears state and notifies cleanup hooks on detach, detachAll, onDetach, and tabs.onRemoved even when detach rejects", async () => {
    const detachedTabs: number[] = [];
    cdp.onDetach((tabId) => detachedTabs.push(tabId));

    await cdp.attach(1);
    await cdp.attach(2);
    await cdp.attach(3);

    mock.chrome.debugger.detach.mockRejectedValue(new Error("Already detached"));

    await cdp.detach(1);
    expect(cdp.isAttached(1)).toBe(false);
    expect(detachedTabs).toEqual([1]);

    mock.chrome.debugger.onDetach.emit({ tabId: 2 }, "canceled_by_user");
    expect(cdp.isAttached(2)).toBe(false);
    expect(detachedTabs).toEqual([1, 2]);

    await cdp.attach(4);
    mock.chrome.tabs.onRemoved.emit(4, {});
    expect(cdp.isAttached(4)).toBe(false);
    expect(detachedTabs).toEqual([1, 2, 4]);

    await cdp.detachAll();
    expect(cdp.isAttached(3)).toBe(false);
    expect(detachedTabs).toEqual([1, 2, 4, 3]);
  });

  it("auto-attaches on send() and maps debugger lastError strings to domain errors", async () => {
    const res = await cdp.send<{ ok: boolean }>(12, "Page.reload");
    expect(res).toEqual({});
    expect(cdp.isAttached(12)).toBe(true);

    // Simulate detached debugger error
    mock.chrome.debugger.sendCommand.mockImplementationOnce(
      (_target, _method, _params, cb) => {
        mock.chrome.runtime.lastError = { message: "Debugger is not attached to the tab" };
        cb?.();
        mock.chrome.runtime.lastError = undefined;
      },
    );
    await expect(cdp.send(12, "DOM.getDocument")).rejects.toBeInstanceOf(ExtensionError);
    expect(cdp.isAttached(12)).toBe(false);

    // Re-attach then test Cannot access error mapping
    await cdp.attach(12);
    mock.chrome.debugger.sendCommand.mockImplementationOnce(
      (_target, _method, _params, cb) => {
        mock.chrome.runtime.lastError = { message: "Cannot access a chrome:// URL" };
        cb?.();
        mock.chrome.runtime.lastError = undefined;
      },
    );
    await expect(cdp.send(12, "Runtime.evaluate")).rejects.toMatchObject({
      code: "ERR_RESTRICTED_URL",
    });
  });
});
