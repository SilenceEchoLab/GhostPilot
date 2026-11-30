import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CdpManager } from "../src/cdp-manager";
import { handleBookmarks } from "../src/handlers/bookmarks";
import { handleCapabilities } from "../src/handlers/capabilities";
import { handleClipboard } from "../src/handlers/clipboard";
import { ConsoleLogStore, handleConsole } from "../src/handlers/console";
import { handleCookies } from "../src/handlers/cookies";
import { handleDownloads } from "../src/handlers/downloads";
import { handleEvalJS } from "../src/handlers/eval-js";
import { extractInPage } from "../src/handlers/extract-content";
import { handleHistory } from "../src/handlers/history";
import { handleIntercept } from "../src/handlers/intercept";
import { queryDomInPage } from "../src/handlers/query";
import { handleStorage } from "../src/handlers/storage";
import { handleWaitFor } from "../src/handlers/wait";
import { handleWindows } from "../src/handlers/windows";
import { createStealthRegistry } from "../src/stealth/dom-perception";
import { installMockChrome } from "./helpers/mock-chrome";

class SimpleEl {
  tagName: string;
  id = "";
  className = "";
  textContent = "";
  value = "";
  href = "";
  disabled = false;
  checked = false;
  selected = false;
  selectedIndex = 0;
  options: SimpleEl[] = [];
  children: SimpleEl[] = [];
  attributes: Array<{ name: string; value: string }> = [];
  attrs = new Map<string, string>();
  shadowRoot: { children: SimpleEl[]; querySelectorAll: (s: string) => SimpleEl[] } | null = null;
  isConnected = true;
  rect = { left: 10, top: 10, width: 100, height: 30 };
  styleObj: Record<string, string> = {
    display: "block",
    visibility: "visible",
    opacity: "1",
    overflow: "visible",
    overflowX: "visible",
    overflowY: "visible",
  };
  ownerDocument: unknown = null;

  constructor(tag: string, props: Partial<SimpleEl> = {}) {
    this.tagName = tag.toUpperCase();
    Object.assign(this, props);
  }

  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v);
    this.attributes.push({ name: k, value: v });
  }
  hasAttribute(k: string): boolean {
    return this.attrs.has(k);
  }
  getBoundingClientRect() {
    return this.rect;
  }
  dispatchEvent(_ev: unknown): boolean {
    return true;
  }
  closest() {
    return null;
  }
  querySelector() {
    return null;
  }
  querySelectorAll(sel: string): SimpleEl[] {
    const out: SimpleEl[] = [];
    const visit = (list: SimpleEl[]) => {
      for (const c of list) {
        if (matchesSel(c, sel)) out.push(c);
        visit(c.children);
      }
    };
    visit(this.children);
    return out;
  }
  get outerHTML(): string {
    return `<${this.tagName.toLowerCase()}>${this.textContent}</${this.tagName.toLowerCase()}>`;
  }
}

function matchesSel(el: SimpleEl, sel: string): boolean {
  if (sel === "*") return true;
  if (sel === "a[href]") return el.tagName === "A" && Boolean(el.href);
  if (sel.startsWith(".")) return el.className.split(/\s+/).includes(sel.slice(1));
  return el.tagName === sel.toUpperCase();
}

describe("Full-Permission Capabilities & Enhanced Viewing/Manipulation", () => {
  let mock: ReturnType<typeof installMockChrome>;

  beforeEach(() => {
    mock = installMockChrome();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("Stealth DOM perception traverses open Shadow DOM, clips overflow ancestors, captures ARIA states, and runs selectOption", () => {
    const visibleBtn = new SimpleEl("button", { id: "inside", textContent: "Visible Button", rect: { left: 10, top: 10, width: 80, height: 30 } });
    const clippedBtn = new SimpleEl("button", { id: "clipped", textContent: "Clipped Button", rect: { left: 10, top: 180, width: 80, height: 30 } });
    const scroller = new SimpleEl("div", {
      id: "scroller",
      children: [visibleBtn, clippedBtn],
      rect: { left: 0, top: 0, width: 200, height: 100 },
      styleObj: { display: "block", visibility: "visible", opacity: "1", overflow: "hidden", overflowX: "hidden", overflowY: "hidden" },
    });

    const shadowBtn = new SimpleEl("button", { textContent: "Shadow Submit", rect: { left: 10, top: 250, width: 90, height: 30 } });
    const host = new SimpleEl("div", {
      id: "host",
      rect: { left: 0, top: 240, width: 200, height: 50 },
      shadowRoot: {
        children: [shadowBtn],
        querySelectorAll: (s: string) => (s === "*" ? [shadowBtn] : matchesSel(shadowBtn, s) ? [shadowBtn] : []),
      },
    });

    const optBj = new SimpleEl("option", { value: "bj", textContent: "Beijing" });
    const optSh = new SimpleEl("option", { value: "sh", textContent: "Shanghai" });
    const citySel = new SimpleEl("select", { id: "city", value: "bj", options: [optBj, optSh], rect: { left: 10, top: 300, width: 100, height: 30 } });

    const toggleBtn = new SimpleEl("button", { id: "toggle", textContent: "Toggle", disabled: true, rect: { left: 10, top: 350, width: 100, height: 30 } });
    toggleBtn.setAttribute("aria-expanded", "false");

    const offscreenBtn = new SimpleEl("button", { id: "offscreen", textContent: "Below Fold", rect: { left: 10, top: 1200, width: 100, height: 30 } });

    const body = new SimpleEl("body", { children: [scroller, host, citySel, toggleBtn, offscreenBtn], rect: { left: 0, top: 0, width: 1280, height: 1600 } });
    const doc = {
      location: { href: "https://example.com" },
      title: "Test",
      body,
      documentElement: body,
      getElementById: () => null,
      querySelector: () => null,
    } as unknown as Document;

    const win = {
      innerWidth: 1280,
      innerHeight: 800,
      outerWidth: 1280,
      outerHeight: 860,
      devicePixelRatio: 1,
      location: doc.location,
      Event: class MockEvent {
        constructor(public type: string, public init?: unknown) {}
      },
      getComputedStyle: (el: SimpleEl) => el.styleObj as unknown as CSSStyleDeclaration,
    } as unknown as Window;

    const reg = createStealthRegistry();
    const vpOnly = reg.captureSnapshot(doc, win, 1, { viewportOnly: true });
    const names = vpOnly.elementMap.map((e) => e.name ?? e.tag);
    expect(names).toContain("Visible Button");
    expect(names).not.toContain("Clipped Button");
    expect(names).toContain("Shadow Submit");
    expect(names).not.toContain("Below Fold");

    const toggleEl = vpOnly.elementMap.find((e) => e.name === "Toggle");
    expect(toggleEl?.disabled).toBe(true);
    expect(toggleEl?.expanded).toBe(false);

    const selectEl = vpOnly.elementMap.find((e) => e.tag === "select");
    expect(selectEl).toBeDefined();
    expect(reg.selectOption(selectEl!.id, "Shanghai")).toEqual({ ok: true });
    expect(citySel.value).toBe("sh");
    expect(optSh.selected).toBe(true);

    const fullSnap = reg.captureSnapshot(doc, win, 1, { viewportOnly: false });
    expect(fullSnap.elementMap.map((e) => e.name)).toContain("Below Fold");
  });

  it("handleEvalJS supports zero-CDP stealth mode via chrome.scripting.executeScript", async () => {
    const cdp = new CdpManager();
    mock.chrome.scripting.executeScript.mockResolvedValueOnce([
      { result: { ok: true, result: "Example Page", type: "string" } },
    ]);

    const res = await handleEvalJS(
      1,
      { tabId: 1, expression: "document.title", mode: "stealth" },
      cdp,
    );
    expect(res).toEqual({ result: "Example Page", type: "string" });
    expect(mock.chrome.debugger.attach).not.toHaveBeenCalled();
  });

  it("handleWaitFor matches urlContains and DOM conditions", async () => {
    mock.chrome.tabs.get.mockResolvedValue({ id: 1, url: "https://example.com/dashboard", active: true });
    mock.chrome.scripting.executeScript.mockResolvedValueOnce([{ result: true }]);

    const res = await handleWaitFor(1, {
      selector: ".loaded",
      urlContains: "/dashboard",
      waitState: "visible",
      timeoutMs: 1000,
    });
    expect(res.ok).toBe(true);
    expect(res.matched).toContain("url:/dashboard");
  });

  it("queryDomInPage searches Shadow DOM with CSS + text and extractInPage supports html and links", () => {
    const linkEl = new SimpleEl("a", { href: "https://example.com/a", textContent: "Alpha Link" });
    linkEl.setAttribute("href", "https://example.com/a");
    const mainEl = new SimpleEl("main", { children: [linkEl], textContent: "Alpha Link" });
    const badge = new SimpleEl("span", { className: "tag", textContent: "Remote Allowed" });
    const host = new SimpleEl("div", {
      shadowRoot: {
        children: [badge],
        querySelectorAll: (sel: string) => (sel === "*" || sel === ".tag" ? [badge] : []),
      },
    });
    const root = new SimpleEl("html", { children: [mainEl, host] });

    (globalThis as unknown as Record<string, unknown>).document = {
      documentElement: root,
      body: root,
      title: "Page",
      querySelector: (sel: string) => (sel === "main" ? mainEl : null),
      querySelectorAll: (sel: string) => root.querySelectorAll(sel),
    };
    (globalThis as unknown as Record<string, unknown>).window = {
      getComputedStyle: (el: SimpleEl) => el.styleObj,
    };
    (globalThis as unknown as Record<string, unknown>).location = { href: "https://example.com" };

    try {
      const qRes = queryDomInPage(".tag", "Remote", 10, ["display"], true);
      expect(qRes.totalMatched).toBe(1);
      expect(qRes.elements[0].outerHTML).toContain("Remote Allowed");

      const links = extractInPage("links", "markdown", null);
      expect(links.content).toContain("[Alpha Link](https://example.com/a)");

      const html = extractInPage("html", "markdown", "main");
      expect(html.content).toContain("<main>");
    } finally {
      delete (globalThis as unknown as Record<string, unknown>).document;
      delete (globalThis as unknown as Record<string, unknown>).window;
      delete (globalThis as unknown as Record<string, unknown>).location;
    }
  });

  it("handleConsole captures, filters, and clears console entries via store and MAIN world", async () => {
    const store = new ConsoleLogStore();
    await handleConsole(1, { tabId: 1, action: "enable" }, store);

    mock.chrome.scripting.executeScript.mockResolvedValueOnce([
      {
        result: [
          { level: "log", text: "booted", timestamp: 100 },
          { level: "error", text: "boom!", timestamp: 200 },
        ],
      },
    ]);
    const listErrors = (await handleConsole(
      1,
      { tabId: 1, action: "list", level: "error" },
      store,
    )) as { entries: Array<{ level: string; text: string }> };
    expect(listErrors.entries).toHaveLength(1);
    expect(listErrors.entries[0].text).toBe("boom!");

    await handleConsole(1, { tabId: 1, action: "clear" }, store);
    expect(store.list(1)).toHaveLength(0);
  });

  it("handles windows, cookies, storage, downloads, history, bookmarks, clipboard, intercept, and capabilities", async () => {
    const cAny = mock.chrome as unknown as Record<string, unknown>;
    cAny.windows = {
      ...mock.chrome.windows,
      getAll: vi.fn(async () => [{ id: 1, focused: true, incognito: false, state: "normal", type: "normal", tabs: [{}] }]),
      create: vi.fn(async (d) => ({ id: 2, ...d })),
      remove: vi.fn(async () => {}),
    };
    cAny.cookies = {
      getAll: vi.fn(async () => [{ name: "sid", value: "abc", domain: "example.com", path: "/", secure: true }]),
      get: vi.fn(async () => ({ name: "sid", value: "abc" })),
      set: vi.fn(async (d) => d),
      remove: vi.fn(async (d) => d),
    };
    cAny.browsingData = { remove: vi.fn(async () => {}) };
    cAny.downloads = {
      search: vi.fn(async () => [{ id: 11, filename: "report.pdf", state: "complete" }]),
      download: vi.fn(async () => 12),
    };
    cAny.history = {
      search: vi.fn(async () => [{ id: "1", url: "https://example.com", title: "Example" }]),
      addUrl: vi.fn(async () => {}),
      deleteAll: vi.fn(async () => {}),
    };
    cAny.bookmarks = {
      getTree: vi.fn(async () => [{ id: "0", title: "", children: [] }]),
      create: vi.fn(async (b) => ({ id: "9", ...b })),
    };
    cAny.declarativeNetRequest = {
      getDynamicRules: vi.fn(async () => []),
      updateDynamicRules: vi.fn(async () => {}),
    };
    cAny.extension = {
      isAllowedIncognitoAccess: vi.fn((cb: (v: boolean) => void) => cb(true)),
      isAllowedFileSchemeAccess: vi.fn((cb: (v: boolean) => void) => cb(false)),
    };
    cAny.permissions = {
      getAll: vi.fn(async () => ({ permissions: ["tabs", "cookies"], origins: ["<all_urls>"] })),
    };

    expect(((await handleWindows({ action: "list" })) as { windows: unknown[] }).windows).toHaveLength(1);
    expect(((await handleCookies({ action: "list" })) as { count: number }).count).toBe(1);
    mock.chrome.scripting.executeScript.mockResolvedValueOnce([{ result: { entries: { k: "v" }, count: 1 } }]);
    expect(((await handleStorage({ action: "get", tabId: 1 })) as { count: number }).count).toBe(1);
    expect(await handleStorage({ action: "clear_browsing_data", dataTypes: ["cache"] })).toEqual({ ok: true, clearedTypes: ["cache"] });
    expect(((await handleDownloads({ action: "download", url: "https://example.com/a.zip" })) as { downloadId: number }).downloadId).toBe(12);
    expect(((await handleHistory({ action: "search", text: "example" })) as { count: number }).count).toBe(1);
    expect(((await handleBookmarks({ action: "create", title: "Docs", url: "https://example.com" })) as { ok: boolean }).ok).toBe(true);
    mock.chrome.scripting.executeScript.mockResolvedValueOnce([{ result: { ok: true, text: "copied" } }]);
    expect(await handleClipboard({ action: "read", tabId: 1 })).toEqual({ text: "copied", ok: true });
    expect(((await handleIntercept({ action: "add_rule", urlFilter: "*ads*", ruleAction: "block" })) as { ok: boolean }).ok).toBe(true);

    const caps = await handleCapabilities();
    expect(caps.incognitoAllowed).toBe(true);
    expect(caps.fileSchemeAllowed).toBe(false);
    expect(caps.warnings.some((w) => w.includes("file://"))).toBe(true);
  });
});
