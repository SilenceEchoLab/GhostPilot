/**
 * Content script — injected into every page in ISOLATED world.
 * Maintains WeakMap<Element, number> & Map<number, WeakRef<Element>> for elementId <-> Element resolution,
 * Set-of-Mark (#__wb-som-overlay) rendering/removal, and pre/post DOM MutationObserver helpers.
 * Strictly runs in isolated world: no MAIN-world pollution.
 */
import { detectRiskInDocument } from "./risk/rules";
import { getScreenMetrics, stealthRegistry } from "./stealth/dom-perception";
import {
  DOM_STABILIZE_MAX_MS,
  DOM_STABILIZE_QUIET_MS,
  type BoundingBox,
  type DOMDiff,
} from "./types/protocol";

export interface SomOverlayItem {
  id: number;
  box: BoundingBox;
}

interface DiffState {
  added: number;
  removed: number;
  attributesChanged: number;
  textChanged: number;
  observer: MutationObserver | null;
}

const SOM_OVERLAY_ID = "__wb-som-overlay";

let elementToId = new WeakMap<Element, number>();
const idToElement = new Map<number, WeakRef<Element>>();
let activeDiffState: DiffState | null = null;

function registerElement(id: number, el: Element): void {
  idToElement.set(id, new WeakRef(el));
  elementToId.set(el, id);
}

function getElementById(id: number): Element | undefined {
  return idToElement.get(id)?.deref();
}

function getElementId(el: Element): number | undefined {
  return elementToId.get(el);
}

function clearElementMaps(): void {
  idToElement.clear();
  elementToId = new WeakMap<Element, number>();
}

export function renderSomOverlayInDocument(
  doc: Document,
  items: SomOverlayItem[],
): void {
  removeSomOverlayInDocument(doc);
  const root = doc.body ?? doc.documentElement;
  if (!root) return;

  const container = doc.createElement("div");
  container.id = SOM_OVERLAY_ID;
  container.style.position = "fixed";
  container.style.inset = "0";
  container.style.pointerEvents = "none";
  container.style.zIndex = "2147483647";
  container.style.margin = "0";
  container.style.padding = "0";

  for (const item of items) {
    const boxEl = doc.createElement("div");
    boxEl.setAttribute("data-wb-som-id", String(item.id));
    boxEl.style.position = "fixed";
    boxEl.style.left = `${item.box.x}px`;
    boxEl.style.top = `${item.box.y}px`;
    boxEl.style.width = `${Math.max(1, item.box.width)}px`;
    boxEl.style.height = `${Math.max(1, item.box.height)}px`;
    boxEl.style.border = "2px solid #ef4444";
    boxEl.style.boxSizing = "border-box";
    boxEl.style.pointerEvents = "none";

    const badge = doc.createElement("span");
    badge.textContent = String(item.id);
    badge.style.position = "absolute";
    badge.style.left = "0";
    badge.style.top = "0";
    badge.style.background = "#ef4444";
    badge.style.color = "#ffffff";
    badge.style.fontSize = "11px";
    badge.style.fontWeight = "700";
    badge.style.fontFamily = "monospace";
    badge.style.lineHeight = "1";
    badge.style.padding = "2px 4px";
    badge.style.borderRadius = "2px";
    badge.style.pointerEvents = "none";

    boxEl.appendChild(badge);
    container.appendChild(boxEl);
  }

  root.appendChild(container);
}

export function removeSomOverlayInDocument(doc: Document): void {
  const existing = doc.getElementById(SOM_OVERLAY_ID);
  if (existing) {
    existing.remove();
  }
}

function waitForPaint(): Promise<void> {
  if (typeof requestAnimationFrame === "function") {
    return new Promise((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => resolve());
      });
    });
  }
  return Promise.resolve();
}

function startDiffObserverInContent(): void {
  if (activeDiffState?.observer) {
    activeDiffState.observer.disconnect();
  }
  const state: DiffState = {
    added: 0,
    removed: 0,
    attributesChanged: 0,
    textChanged: 0,
    observer: null,
  };
  if (typeof document !== "undefined" && document.documentElement && typeof MutationObserver === "function") {
    const observer = new MutationObserver((records) => {
      for (const rec of records) {
        state.added += rec.addedNodes.length;
        state.removed += rec.removedNodes.length;
        if (rec.type === "attributes") state.attributesChanged++;
        if (rec.type === "characterData") state.textChanged++;
      }
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    });
    state.observer = observer;
  }
  activeDiffState = state;
}

function finishDiffObserverInContent(
  quietMs: number,
  maxMs: number,
): Promise<{ dom: DOMDiff; timedOut: boolean }> {
  return new Promise((resolve) => {
    const state: DiffState = activeDiffState ?? {
      added: 0,
      removed: 0,
      attributesChanged: 0,
      textChanged: 0,
      observer: null,
    };
    if (state.observer) {
      state.observer.disconnect();
      state.observer = null;
    }
    activeDiffState = null;

    let quietTimer: ReturnType<typeof setTimeout> | null = null;
    let maxTimer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;
    let observer: MutationObserver | null = null;

    const finish = (timedOut: boolean) => {
      if (settled) return;
      settled = true;
      observer?.disconnect();
      if (quietTimer) clearTimeout(quietTimer);
      if (maxTimer) clearTimeout(maxTimer);
      const mutated =
        state.added + state.removed + state.attributesChanged + state.textChanged > 0;
      const baseSummary = mutated
        ? `+${state.added}/-${state.removed} nodes, ${state.attributesChanged} attr, ${state.textChanged} text`
        : timedOut
          ? "timeout"
          : "stable";
      const summary = timedOut && mutated ? `${baseSummary} (timeout)` : baseSummary;
      resolve({
        dom: {
          mutated,
          added: state.added,
          removed: state.removed,
          attributesChanged: state.attributesChanged,
          textChanged: state.textChanged,
          summary,
        },
        timedOut,
      });
    };

    const resetQuiet = () => {
      if (quietTimer) clearTimeout(quietTimer);
      quietTimer = setTimeout(() => finish(false), quietMs);
    };

    if (typeof document !== "undefined" && document.documentElement && typeof MutationObserver === "function") {
      observer = new MutationObserver((records) => {
        for (const rec of records) {
          state.added += rec.addedNodes.length;
          state.removed += rec.removedNodes.length;
          if (rec.type === "attributes") state.attributesChanged++;
          if (rec.type === "characterData") state.textChanged++;
        }
        resetQuiet();
      });
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      });
    }

    maxTimer = setTimeout(() => finish(true), maxMs);
    resetQuiet();
  });
}

if (typeof document !== "undefined" && !("__wbGetElement" in document)) {
  Object.defineProperty(document, "__wbGetElement", {
    value: (id: number): Element | undefined => getElementById(id),
    writable: false,
    enumerable: false,
    configurable: false,
  });
}

if (typeof window !== "undefined" && !("__wbElementMap" in window)) {
  Object.defineProperty(window, "__wbElementMap", {
    value: {
      get: (id: number) => getElementById(id),
      set: (id: number, el: Element) => registerElement(id, el),
      getId: (el: Element) => getElementId(el),
      clear: () => clearElementMaps(),
    },
    writable: false,
    enumerable: false,
    configurable: false,
  });
}

if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((msg: unknown, _sender, sendResponse) => {
    if (typeof msg !== "object" || msg === null) return false;
    const m = msg as Record<string, unknown>;

    if (m.type === "wb_clear_element_map") {
      clearElementMaps();
      sendResponse({ ok: true });
      return false;
    }

    if (m.type === "wb_register_element") {
      const id = m.id as number;
      const selector = m.selector as string;
      const el = typeof document !== "undefined" ? document.querySelector(selector) : null;
      if (el) {
        registerElement(id, el);
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false });
      }
      return false;
    }

    if (m.type === "wb_render_som") {
      const items = Array.isArray(m.elements) ? (m.elements as SomOverlayItem[]) : [];
      if (typeof document !== "undefined") {
        renderSomOverlayInDocument(document, items);
      }
      void waitForPaint().then(() => {
        sendResponse({ ok: true });
      });
      return true;
    }

    if (m.type === "wb_remove_som") {
      if (typeof document !== "undefined") {
        removeSomOverlayInDocument(document);
      }
      sendResponse({ ok: true });
      return false;
    }

    if (m.type === "wb_start_diff") {
      startDiffObserverInContent();
      sendResponse({ ok: true });
      return false;
    }

    if (m.type === "wb_finish_diff") {
      const quietMs =
        typeof m.quietMs === "number" ? m.quietMs : DOM_STABILIZE_QUIET_MS;
      const maxMs = typeof m.maxMs === "number" ? m.maxMs : DOM_STABILIZE_MAX_MS;
      void finishDiffObserverInContent(quietMs, maxMs).then((res) => {
        sendResponse(res);
      });
      return true;
    }

    if (m.type === "wb_scan_risk") {
      const reason = detectRiskReason();
      if (reason) {
        reportRisk(reason, false);
      }
      sendResponse({ ok: true, reason });
      return false;
    }

    if (m.type === "wb_get_shared_context") {
      const url = typeof location !== "undefined" && location?.href ? location.href : "";
      const title = typeof document !== "undefined" ? document.title : "";
      const selection =
        typeof window !== "undefined" && typeof window.getSelection === "function"
          ? (window.getSelection()?.toString() ?? "").trim().slice(0, 4000)
          : "";
      sendResponse({ ok: true, url, title, selection });
      return false;
    }

    if (m.type === "wb_stealth_snapshot") {
      const tabId = typeof m.tabId === "number" ? m.tabId : 0;
      if (typeof document === "undefined" || typeof window === "undefined") {
        sendResponse({
          url: "",
          title: "",
          elements: "",
          elementMap: [],
          metrics: {
            screenX: 0,
            screenY: 0,
            outerWidth: 0,
            outerHeight: 0,
            innerWidth: 0,
            innerHeight: 0,
            devicePixelRatio: 1,
          },
        });
        return false;
      }
      const snapshot = stealthRegistry.captureSnapshot(document, window, tabId);
      sendResponse(snapshot);
      return false;
    }

    if (m.type === "wb_stealth_resolve") {
      const scrollIntoView = m.scrollIntoView !== false;
      const shouldStartDiff = m.startDiff !== false;
      const metrics =
        typeof window !== "undefined"
          ? getScreenMetrics(window)
          : {
              screenX: 0,
              screenY: 0,
              outerWidth: 0,
              outerHeight: 0,
              innerWidth: 0,
              innerHeight: 0,
              devicePixelRatio: 1,
            };
      const url = typeof location !== "undefined" && location?.href ? location.href : "";

      let rect: BoundingBox | undefined;
      if (typeof m.elementId === "number") {
        const resolved = stealthRegistry.resolveElement(m.elementId, { scrollIntoView });
        if (!resolved.ok) {
          sendResponse({
            ok: false,
            metrics,
            url,
            errorCode: "ERR_STALE_ELEMENT",
            errorMessage: resolved.message,
          });
          return false;
        }
        rect = resolved.rect;
      }

      let targetRect: BoundingBox | undefined;
      if (typeof m.targetElementId === "number") {
        const resolvedTarget = stealthRegistry.resolveElement(m.targetElementId, {
          scrollIntoView,
        });
        if (!resolvedTarget.ok) {
          sendResponse({
            ok: false,
            metrics,
            url,
            errorCode: "ERR_STALE_ELEMENT",
            errorMessage: resolvedTarget.message,
          });
          return false;
        }
        targetRect = resolvedTarget.rect;
      }

      if (shouldStartDiff) {
        startDiffObserverInContent();
      }

      sendResponse({
        ok: true,
        ...(rect ? { rect } : {}),
        ...(targetRect ? { targetRect } : {}),
        metrics,
        url,
      });
      return false;
    }

    return false;
  });
}

const reportedRisks = new Set<string>();

function detectRiskReason(): string | null {
  if (typeof document === "undefined") {
    return null;
  }
  const url = typeof location !== "undefined" && location?.href ? location.href : "";
  const match = detectRiskInDocument(document, url);
  return match ? match.reason : null;
}

function reportRisk(reason: string, force = false): void {
  const url = typeof location !== "undefined" && location?.href ? location.href : "";
  const key = `${url}::${reason}`;
  if (!force && reportedRisks.has(key)) return;

  if (typeof chrome !== "undefined" && typeof chrome.runtime?.sendMessage === "function") {
    try {
      const maybePromise = chrome.runtime.sendMessage({
        type: "wb_risk_detected",
        reason,
        url,
      }) as unknown;
      if (
        maybePromise !== null &&
        typeof maybePromise === "object" &&
        typeof (maybePromise as Promise<{ forwarded?: boolean }>).then === "function"
      ) {
        (maybePromise as Promise<{ forwarded?: boolean }>).then(
          (res) => {
            if (res?.forwarded !== false) {
              reportedRisks.add(key);
            }
          },
          () => {},
        );
      } else {
        reportedRisks.add(key);
      }
    } catch {
      // ignore if extension context invalidated
    }
  }
}

if (typeof document !== "undefined") {
  const initialReason = detectRiskReason();
  if (initialReason) {
    reportRisk(initialReason);
  }
  if (document.documentElement && typeof MutationObserver === "function") {
    try {
      let riskScanTimer: ReturnType<typeof setTimeout> | null = null;
      const riskObserver = new MutationObserver((records) => {
        // Capture ephemeral role="alert" / role="status" toast messages
        if (typeof chrome !== "undefined" && typeof chrome.runtime?.sendMessage === "function") {
          for (const rec of records) {
            for (let i = 0; i < rec.addedNodes.length; i++) {
              const node = rec.addedNodes[i];
              if (node && node.nodeType === 1) {
                const el = node as Element;
                const role = el.getAttribute?.("role")?.toLowerCase();
                if (role === "alert" || role === "status") {
                  const text = (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
                  if (text) {
                    try {
                      void chrome.runtime.sendMessage({
                        type: "wb_transient_event",
                        kind: "toast",
                        message: text,
                      });
                    } catch {
                      // ignore
                    }
                  }
                }
              }
            }
          }
        }
        if (riskScanTimer !== null) return;
        riskScanTimer = setTimeout(() => {
          riskScanTimer = null;
          const reason = detectRiskReason();
          if (reason) {
            reportRisk(reason);
          }
        }, 120);
      });
      riskObserver.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-wb-risk", "class", "style", "src", "hidden"],
      });
    } catch {
      // ignore on minimal mock DOMs
    }
  }
}
