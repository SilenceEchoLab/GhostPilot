import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CdpManager } from "../src/cdp-manager";
import { ElementRegistry } from "../src/element-registry";
import { handleSnapshot } from "../src/handlers/snapshot";
import { handleStealthDiff, handleStealthResolve } from "../src/handlers/stealth";
import { NetworkMonitor } from "../src/network-monitor";
import { createServiceWorker, type ServiceWorkerRuntime } from "../src/service-worker";
import { createStealthRegistry, getScreenMetrics } from "../src/stealth/dom-perception";
import { DATAPLANE_OFFLOAD_THRESHOLD_BYTES } from "../src/types/protocol";
import { installMockChrome } from "./helpers/mock-chrome";

interface MockRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

class MockElement {
  tagName: string;
  id = "";
  textContent = "";
  value = "";
  checked = false;
  isConnected = true;
  attrs = new Map<string, string>();
  computedStyle: Record<string, string> = {
    display: "block",
    visibility: "visible",
    opacity: "1",
    cursor: "auto",
    borderLeftWidth: "0px",
    borderTopWidth: "0px",
    paddingLeft: "0px",
    paddingTop: "0px",
  };
  rect: MockRect = { left: 0, top: 0, width: 100, height: 30 };
  children: MockElement[] = [];
  parentElement: MockElement | null = null;
  ownerDocument: MockDocument | null = null;
  contentDocument: MockDocument | null = null;
  contentWindow: MockWindow | null = null;
  throwOnContentDoc = false;
  scrollIntoViewCalls = 0;
  onScrollIntoView?: () => void;

  constructor(
    tag: string,
    opts?: {
      id?: string;
      text?: string;
      value?: string;
      attrs?: Record<string, string>;
      style?: Record<string, string>;
      rect?: MockRect;
    },
  ) {
    this.tagName = tag.toUpperCase();
    if (opts?.id) {
      this.id = opts.id;
      this.attrs.set("id", opts.id);
    }
    if (opts?.text !== undefined) this.textContent = opts.text;
    if (opts?.value !== undefined) this.value = opts.value;
    if (opts?.attrs) {
      for (const [k, v] of Object.entries(opts.attrs)) {
        this.attrs.set(k, v);
      }
    }
    if (opts?.style) {
      this.computedStyle = { ...this.computedStyle, ...opts.style };
    }
    if (opts?.rect) {
      this.rect = { ...opts.rect };
    }
  }

  appendChild(child: MockElement): MockElement {
    child.parentElement = this;
    child.ownerDocument = this.ownerDocument;
    this.children.push(child);
    return child;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  setAttribute(name: string, val: string): void {
    this.attrs.set(name, val);
  }

  getBoundingClientRect(): DOMRect {
    return {
      ...this.rect,
      x: this.rect.left,
      y: this.rect.top,
      right: this.rect.left + this.rect.width,
      bottom: this.rect.top + this.rect.height,
      toJSON: () => this.rect,
    } as DOMRect;
  }

  scrollIntoView(): void {
    this.scrollIntoViewCalls++;
    this.onScrollIntoView?.();
  }

  closest(selector: string): MockElement | null {
    let cur: MockElement | null = this.parentElement;
    while (cur) {
      if (selector.toLowerCase() === cur.tagName.toLowerCase()) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelector(): MockElement | null {
    return null;
  }
}

interface MockDocument {
  title: string;
  location: { href: string };
  body: MockElement;
  documentElement: MockElement;
  defaultView: MockWindow;
  getElementById: (id: string) => MockElement | null;
  querySelector: (sel: string) => MockElement | null;
}

interface MockWindow {
  screenX: number;
  screenY: number;
  outerWidth: number;
  outerHeight: number;
  innerWidth: number;
  innerHeight: number;
  devicePixelRatio: number;
  location: { href: string };
  getComputedStyle: (el: MockElement) => Record<string, string>;
}

function createMockPage(
  url = "https://www.zhipin.com/web/geek/job",
  title = "BOSS直聘",
): { doc: MockDocument; win: MockWindow; body: MockElement } {
  const body = new MockElement("body", {
    rect: { left: 0, top: 0, width: 1280, height: 800 },
  });
  const win: MockWindow = {
    screenX: 100,
    screenY: 50,
    outerWidth: 1296,
    outerHeight: 888,
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1.5,
    location: { href: url },
    getComputedStyle: (el: MockElement) => el.computedStyle,
  };
  const doc: MockDocument = {
    title,
    location: { href: url },
    body,
    documentElement: body,
    defaultView: win,
    getElementById: (id: string) => {
      const find = (node: MockElement): MockElement | null => {
        if (node.id === id) return node;
        for (const c of node.children) {
          const found = find(c);
          if (found) return found;
        }
        return null;
      };
      return find(body);
    },
    querySelector: () => null,
  };
  body.ownerDocument = doc;
  return { doc, win, body };
}

describe("Phase 2 Stealth DOM Perception (Isolated World, Zero-Pollution)", () => {
  it("filters hidden/invisible/zero-size/offscreen elements, extracts semantics & Boss直聘 [ka]/pointer cards without window or DOM pollution", () => {
    const { doc, win, body } = createMockPage();
    const initialWinKeys = Object.keys(win);

    // Hidden elements (must be skipped)
    body.appendChild(
      new MockElement("button", {
        text: "DisplayNone",
        style: { display: "none" },
        rect: { left: 10, top: 10, width: 80, height: 30 },
      }),
    );
    body.appendChild(
      new MockElement("button", {
        text: "VisibilityHidden",
        style: { visibility: "hidden" },
        rect: { left: 10, top: 50, width: 80, height: 30 },
      }),
    );
    body.appendChild(
      new MockElement("button", {
        text: "OpacityZero",
        style: { opacity: "0" },
        rect: { left: 10, top: 90, width: 80, height: 30 },
      }),
    );
    body.appendChild(
      new MockElement("button", {
        text: "ZeroSize",
        rect: { left: 10, top: 130, width: 0, height: 0 },
      }),
    );
    body.appendChild(
      new MockElement("button", {
        text: "Offscreen",
        rect: { left: 1400, top: 10, width: 80, height: 30 },
      }),
    );

    // Visible native search input + password input
    const searchInput = new MockElement("input", {
      attrs: { type: "search", placeholder: "搜索职位、公司" },
      value: "前端架构师",
      rect: { left: 20, top: 20, width: 300, height: 40 },
    });
    const passwordInput = new MockElement("input", {
      attrs: { type: "password", placeholder: "密码" },
      value: "supersecret",
      rect: { left: 20, top: 70, width: 200, height: 36 },
    });
    const searchBtn = new MockElement("button", {
      text: "搜索",
      rect: { left: 330, top: 20, width: 80, height: 40 },
    });
    const jobLink = new MockElement("a", {
      text: "高级前端工程师 30-50K",
      attrs: { href: "/job_detail/abc123.html" },
      rect: { left: 20, top: 130, width: 320, height: 28 },
    });

    // Boss直聘 custom clickable job card with [ka] + cursor:pointer and nested redundant pointer span
    const jobCard = new MockElement("li", {
      text: "字节跳动 前端架构师 40-70K",
      attrs: { ka: "search_list_1" },
      style: { cursor: "pointer" },
      rect: { left: 20, top: 180, width: 400, height: 90 },
    });
    const redundantSpan = new MockElement("span", {
      text: "前端架构师",
      style: { cursor: "pointer" },
      rect: { left: 22, top: 182, width: 120, height: 20 },
    });
    jobCard.appendChild(redundantSpan);

    // Overlapping sibling cursor:pointer overlays with identical label (e.g. Geetest widget)
    const overlayA = new MockElement("div", {
      text: "点击按钮进行验证",
      style: { cursor: "pointer" },
      rect: { left: 20, top: 300, width: 260, height: 44 },
    });
    const overlayB = new MockElement("div", {
      text: "点击按钮进行验证",
      style: { cursor: "pointer" },
      rect: { left: 24, top: 304, width: 252, height: 36 },
    });

    body.appendChild(searchInput);
    body.appendChild(passwordInput);
    body.appendChild(searchBtn);
    body.appendChild(jobLink);
    body.appendChild(jobCard);
    body.appendChild(overlayA);
    body.appendChild(overlayB);

    const reg = createStealthRegistry();
    const snap = reg.captureSnapshot(
      doc as unknown as Document,
      win as unknown as Window,
      7,
    );

    expect(snap.url).toBe("https://www.zhipin.com/web/geek/job");
    expect(snap.title).toBe("BOSS直聘");
    expect(snap.metrics).toEqual({
      screenX: 100,
      screenY: 50,
      outerWidth: 1296,
      outerHeight: 888,
      innerWidth: 1280,
      innerHeight: 800,
      devicePixelRatio: 1.5,
    });

    // Hidden / zero-size / offscreen filtered out
    expect(snap.elements).not.toContain("DisplayNone");
    expect(snap.elements).not.toContain("VisibilityHidden");
    expect(snap.elements).not.toContain("OpacityZero");
    expect(snap.elements).not.toContain("ZeroSize");
    expect(snap.elements).not.toContain("Offscreen");

    // Password masked
    expect(snap.elements).not.toContain("supersecret");
    expect(snap.elements).toContain('value="***"');

    // Interactive elements + href + deduplicated [ka] card + deduplicated overlapping sibling
    expect(snap.elementMap).toHaveLength(6);
    expect(snap.elementMap[5]).toMatchObject({
      id: 6,
      role: "button",
      name: "点击按钮进行验证",
    });
    expect(snap.elementMap[0]).toMatchObject({
      id: 1,
      role: "searchbox",
      name: "搜索职位、公司",
      value: "前端架构师",
      placeholder: "搜索职位、公司",
    });
    expect(snap.elementMap[3]).toMatchObject({
      id: 4,
      role: "link",
      name: "高级前端工程师 30-50K",
      href: "/job_detail/abc123.html",
    });
    expect(snap.elementMap[4]).toMatchObject({
      id: 5,
      role: "listitem",
      name: "字节跳动 前端架构师 40-70K",
    });

    // STRICT STEALTH INVARIANT: zero window properties added, zero data-wb-* DOM attributes added
    expect(Object.keys(win)).toEqual(initialWinKeys);
    for (const el of [searchInput, passwordInput, searchBtn, jobLink, jobCard, redundantSpan]) {
      for (const attrName of el.attrs.keys()) {
        expect(attrName.startsWith("data-wb")).toBe(false);
      }
    }
  });

  it("accumulates same-origin iframe offsets recursively, skips cross-origin iframes, and resolves live rects with scrollIntoView", () => {
    const { doc, win, body } = createMockPage();
    const { doc: childDoc, win: childWin, body: childBody } = createMockPage(
      "https://www.zhipin.com/frame",
      "Frame",
    );

    const iframeBtn = new MockElement("button", {
      text: "立即沟通",
      rect: { left: 25, top: 35, width: 110, height: 36 },
    });
    childBody.appendChild(iframeBtn);

    const sameOriginIframe = new MockElement("iframe", {
      rect: { left: 100, top: 200, width: 500, height: 400 },
      style: { borderLeftWidth: "2px", borderTopWidth: "3px", paddingLeft: "4px", paddingTop: "5px" },
    });
    sameOriginIframe.contentDocument = childDoc;
    sameOriginIframe.contentWindow = childWin;
    body.appendChild(sameOriginIframe);

    const crossOriginIframe = new MockElement("iframe", {
      rect: { left: 10, top: 10, width: 200, height: 100 },
    });
    Object.defineProperty(crossOriginIframe, "contentDocument", {
      get() {
        throw new Error("Blocked a frame with origin");
      },
    });
    body.appendChild(crossOriginIframe);

    const reg = createStealthRegistry();
    const snap = reg.captureSnapshot(
      doc as unknown as Document,
      win as unknown as Window,
      1,
    );

    // Offset: 100 + 2 + 4 = 106, 200 + 3 + 5 = 208 -> (131, 243)
    expect(snap.elementMap).toHaveLength(1);
    expect(snap.elementMap[0]).toMatchObject({
      id: 1,
      role: "button",
      name: "立即沟通",
      frameId: "iframe-1",
      box: { x: 131, y: 243, width: 110, height: 36 },
    });

    // Move button offscreen vertically, then resolve with scrollIntoView
    vi.stubGlobal("window", win);
    iframeBtn.rect.top = 950;
    iframeBtn.onScrollIntoView = () => {
      iframeBtn.rect.top = 100;
    };

    const resolved = reg.resolveElement(1, { scrollIntoView: true });
    expect(resolved).toEqual({
      ok: true,
      rect: { x: 131, y: 308, width: 110, height: 36 },
    });
    expect(iframeBtn.scrollIntoViewCalls).toBe(1);

    // Detached element -> stale error
    iframeBtn.isConnected = false;
    const stale = reg.resolveElement(1);
    expect(stale.ok).toBe(false);
    vi.unstubAllGlobals();
  });

  it("returns safe ScreenMetrics defaults", () => {
    expect(
      getScreenMetrics({
        screenX: 0,
        screenY: 0,
        outerWidth: 1920,
        outerHeight: 1080,
        innerWidth: 1920,
        innerHeight: 1000,
        devicePixelRatio: 2,
      } as unknown as Window),
    ).toEqual({
      screenX: 0,
      screenY: 0,
      outerWidth: 1920,
      outerHeight: 1080,
      innerWidth: 1920,
      innerHeight: 1000,
      devicePixelRatio: 2,
    });
  });
});

describe("Phase 2 Zero-CDP Stealth Service Worker Handlers", () => {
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

  it("handleSnapshot(mode='stealth') NEVER calls chrome.debugger.attach, supports captureVisibleTab + >512KB offload", async () => {
    mock.chrome.tabs.get.mockResolvedValue({
      id: 10,
      url: "https://www.zhipin.com/web/geek/job",
      title: "BOSS直聘",
      active: true,
      windowId: 3,
      status: "complete",
    });
    mock.chrome.tabs.sendMessage.mockImplementation(async (_tabId, msg) => {
      const m = msg as { type: string };
      if (m.type === "wb_stealth_snapshot") {
        return {
          url: "https://www.zhipin.com/web/geek/job",
          title: "BOSS直聘",
          elements: '[Tab 10] BOSS直聘 (https://www.zhipin.com/web/geek/job)\n[1] searchbox "搜索职位"',
          elementMap: [
            { id: 1, role: "searchbox", name: "搜索职位", box: { x: 10, y: 20, width: 200, height: 36 } },
          ],
          metrics: {
            screenX: 0,
            screenY: 0,
            outerWidth: 1280,
            outerHeight: 800,
            innerWidth: 1280,
            innerHeight: 720,
            devicePixelRatio: 1,
          },
        };
      }
      return { ok: true };
    });

    const res = await handleSnapshot(
      10,
      { tabId: 10, mode: "stealth", includeScreenshot: true },
      cdp,
      network,
      null,
      "req-s1",
      registry,
    );

    expect(mock.chrome.debugger.attach).not.toHaveBeenCalled();
    expect(mock.chrome.debugger.sendCommand).not.toHaveBeenCalled();
    expect(res.mode).toBe("stealth");
    expect(res.network).toEqual([]);
    expect(res.screenshot).toBe("iVBORw0KGgo=");
    expect(res.elementMap).toHaveLength(1);

    // >512KB screenshot offload in stealth mode
    const bigBase64 = "A".repeat(DATAPLANE_OFFLOAD_THRESHOLD_BYTES + 10);
    mock.chrome.tabs.captureVisibleTab.mockResolvedValueOnce(
      `data:image/png;base64,${bigBase64}`,
    );
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, uploadId: "req-s2" }),
    }));
    vi.stubGlobal("fetch", fetchSpy);

    const offloadRes = await handleSnapshot(
      10,
      { tabId: 10, mode: "stealth", includeScreenshot: true },
      cdp,
      network,
      { type: "dataplane_config", port: 50001, token: "tok" },
      "req-s2",
      registry,
    );
    expect(offloadRes.uploadId).toBe("req-s2");
    expect(offloadRes.screenshot).toBeUndefined();
    expect(mock.chrome.debugger.attach).not.toHaveBeenCalled();
  });

  it("handles stealth_resolve and stealth_diff through ServiceWorker without ever attaching chrome.debugger", async () => {
    mock.chrome.tabs.get.mockResolvedValue({
      id: 12,
      url: "https://www.zhipin.com/web/geek/job",
      title: "BOSS直聘",
      active: true,
      windowId: 5,
      status: "complete",
    });

    mock.chrome.tabs.sendMessage.mockImplementation(async (_tabId, msg) => {
      const m = msg as { type: string };
      if (m.type === "wb_stealth_resolve") {
        return {
          ok: true,
          rect: { x: 100, y: 200, width: 150, height: 40 },
          metrics: {
            screenX: 0,
            screenY: 0,
            outerWidth: 1440,
            outerHeight: 900,
            innerWidth: 1440,
            innerHeight: 820,
            devicePixelRatio: 1.25,
          },
          url: "https://www.zhipin.com/web/geek/job",
        };
      }
      if (m.type === "wb_finish_diff") {
        return {
          dom: {
            mutated: true,
            added: 5,
            removed: 1,
            attributesChanged: 2,
            textChanged: 0,
            summary: "+5/-1 nodes, 2 attr, 0 text",
          },
          timedOut: false,
        };
      }
      return { ok: true };
    });

    sw = createServiceWorker({ cdpManager: cdp, networkMonitor: network, elementRegistry: registry });
    const port = mock.getLastPort();

    await sw.onNativeMessage({
      type: "req",
      reqId: "req-sr-1",
      action: "stealth_resolve",
      tabId: 12,
      payload: { tabId: 12, elementId: 1, scrollIntoView: true, focusTab: true, startDiff: true },
    });

    expect(mock.chrome.tabs.update).toHaveBeenCalledWith(12, { active: true });
    expect(mock.chrome.windows.update).toHaveBeenCalledWith(5, { focused: true });
    expect(port.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "resp",
        reqId: "req-sr-1",
        ok: true,
        payload: expect.objectContaining({
          rect: { x: 100, y: 200, width: 150, height: 40 },
          url: "https://www.zhipin.com/web/geek/job",
        }),
      }),
    );

    await sw.onNativeMessage({
      type: "req",
      reqId: "req-sd-1",
      action: "stealth_diff",
      tabId: 12,
      payload: { tabId: 12, urlBefore: "https://www.zhipin.com/" },
    });

    expect(port.postMessage).toHaveBeenLastCalledWith({
      type: "resp",
      reqId: "req-sd-1",
      ok: true,
      payload: {
        dom: {
          mutated: true,
          added: 5,
          removed: 1,
          attributesChanged: 2,
          textChanged: 0,
          summary: "+5/-1 nodes, 2 attr, 0 text",
        },
        network: [],
        urlBefore: "https://www.zhipin.com/",
        urlAfter: "https://www.zhipin.com/web/geek/job",
        urlChanged: true,
        stabilized: true,
        timedOut: false,
      },
    });

    // ZERO CDP debugger usage throughout the entire stealth lifecycle
    expect(mock.chrome.debugger.attach).not.toHaveBeenCalled();
    expect(mock.chrome.debugger.sendCommand).not.toHaveBeenCalled();
  });

  it("maps stale stealth elements to ERR_STALE_ELEMENT and restricted URLs to ERR_RESTRICTED_URL", async () => {
    mock.chrome.tabs.get.mockResolvedValueOnce({
      id: 15,
      url: "chrome://settings",
      title: "Settings",
      active: true,
      windowId: 1,
      status: "complete",
    });

    await expect(
      handleStealthResolve(15, { tabId: 15, elementId: 1 }),
    ).rejects.toMatchObject({ code: "ERR_RESTRICTED_URL" });

    mock.chrome.tabs.get.mockResolvedValue({
      id: 16,
      url: "https://www.zhipin.com/",
      title: "BOSS直聘",
      active: true,
      windowId: 1,
      status: "complete",
    });
    mock.chrome.tabs.sendMessage.mockResolvedValueOnce({
      ok: false,
      metrics: {
        screenX: 0,
        screenY: 0,
        outerWidth: 1000,
        outerHeight: 700,
        innerWidth: 1000,
        innerHeight: 650,
        devicePixelRatio: 1,
      },
      url: "https://www.zhipin.com/",
      errorCode: "ERR_STALE_ELEMENT",
      errorMessage: "Stealth element 99 not found",
    });

    await expect(
      handleStealthResolve(16, { tabId: 16, elementId: 99 }),
    ).rejects.toMatchObject({ code: "ERR_STALE_ELEMENT" });

    // stealth_diff handles navigation cleanly when sendMessage rejects during unload
    mock.chrome.tabs.sendMessage.mockRejectedValueOnce(new Error("Receiving end does not exist"));
    mock.chrome.tabs.get
      .mockResolvedValueOnce({
        id: 16,
        url: "https://www.zhipin.com/",
        status: "complete",
      })
      .mockResolvedValueOnce({
        id: 16,
        url: "https://www.zhipin.com/web/geek/job",
        status: "complete",
      })
      .mockResolvedValueOnce({
        id: 16,
        url: "https://www.zhipin.com/web/geek/job",
        status: "complete",
      });

    const diff = await handleStealthDiff(
      16,
      { tabId: 16, urlBefore: "https://www.zhipin.com/" },
      5000,
    );
    expect(diff.urlChanged).toBe(true);
    expect(diff.dom.summary).toBe("navigated");
    expect(diff.stabilized).toBe(true);
    expect(mock.chrome.debugger.attach).not.toHaveBeenCalled();
  });
});
