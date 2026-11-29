/**
 * Virtual List Scanner (P2) — collects deduplicated items across dynamically
 * recycled virtual lists (e.g., job feeds, reviews, chat histories) using
 * overlapping viewport scroll steps strictly in ISOLATED world (zero CDP required).
 */
import { isRestrictedUrl } from "../cdp-manager";
import { sanitizePageText } from "../perception/sanitizer";
import {
  ExtensionError,
  type ScanVirtualListArgs,
  type ScanVirtualListResult,
  type VirtualListItem,
} from "../types/protocol";

interface StepCaptureResult {
  items: Array<{
    text: string;
    href?: string;
    fields?: Record<string, string>;
  }>;
  scrollTopBefore: number;
  scrollTopAfter: number;
  atBottom: boolean;
}

export async function handleScanVirtualList(
  tabId: number,
  args: ScanVirtualListArgs,
  isCanceled?: () => boolean,
): Promise<ScanVirtualListResult> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab) {
    throw new ExtensionError("ERR_NOT_FOUND", `Tab ${tabId} not found`);
  }
  const url = tab.pendingUrl || tab.url || "";
  if (isRestrictedUrl(url)) {
    throw new ExtensionError(
      "ERR_RESTRICTED_URL",
      `Cannot scan virtual list on restricted URL: ${url}`,
    );
  }

  const maxScreens = Math.max(1, Math.min(20, Math.round(args.maxScreens ?? 5)));
  const stepRatio = Math.max(0.4, Math.min(0.95, args.stepRatio ?? 0.75));
  const itemSelector = args.itemSelector?.trim() || "";
  const dedupFields = Array.isArray(args.dedupFields) ? args.dedupFields : [];

  const seenHashes = new Set<string>();
  const collected: VirtualListItem[] = [];
  let screensScanned = 0;
  let reachedEnd = false;

  for (let step = 0; step < maxScreens; step++) {
    if (isCanceled?.()) {
      throw new ExtensionError(
        "ERR_CANCELED",
        `Virtual list scan canceled after ${screensScanned} screens`,
        { details: { screensScanned, totalUnique: collected.length } },
      );
    }

    const shouldScroll = step > 0;
    const execRes = await chrome.scripting.executeScript({
      target: { tabId },
      world: "ISOLATED",
      func: captureAndAdvanceVirtualList,
      args: [itemSelector, dedupFields, stepRatio, shouldScroll],
    });

    const data = execRes?.[0]?.result as StepCaptureResult | undefined;
    if (!data) {
      break;
    }

    screensScanned++;
    for (const rawItem of data.items) {
      const cleanText = sanitizePageText(rawItem.text);
      if (!cleanText) continue;

      const hashBasis = [
        cleanText.slice(0, 160),
        rawItem.href ?? "",
        rawItem.fields ? JSON.stringify(rawItem.fields) : "",
      ].join("|");
      const hash = fnv1aHex(hashBasis);

      if (!seenHashes.has(hash)) {
        seenHashes.add(hash);
        collected.push({
          hash,
          text: cleanText.slice(0, 500),
          ...(rawItem.href ? { href: rawItem.href } : {}),
          ...(rawItem.fields && Object.keys(rawItem.fields).length > 0
            ? { fields: rawItem.fields }
            : {}),
        });
      }
    }

    if (data.atBottom || (shouldScroll && Math.abs(data.scrollTopAfter - data.scrollTopBefore) < 2)) {
      reachedEnd = true;
      break;
    }

    if (step < maxScreens - 1) {
      await sleepMs(260);
    }
  }

  return {
    url: tab.url ?? url,
    items: collected,
    screensScanned,
    reachedEnd,
    totalUnique: collected.length,
  };
}

/** Runs inside the target page ISOLATED world. */
export function captureAndAdvanceVirtualList(
  itemSelector: string,
  dedupFields: string[],
  stepRatio: number,
  shouldScroll: boolean,
): StepCaptureResult {
  const scroller =
    (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
  const scrollTopBefore = scroller ? scroller.scrollTop : window.scrollY;

  if (shouldScroll && scroller) {
    const vpH = window.innerHeight || scroller.clientHeight || 720;
    const delta = Math.max(120, Math.round(vpH * stepRatio));
    scroller.scrollTop = scrollTopBefore + delta;
  }

  const scrollTopAfter = scroller ? scroller.scrollTop : window.scrollY;
  const scrollHeight = scroller ? scroller.scrollHeight : 0;
  const clientHeight = scroller ? scroller.clientHeight : window.innerHeight || 0;
  const atBottom = scrollHeight > 0 && scrollTopAfter + clientHeight >= scrollHeight - 4;

  let nodes: Element[] = [];
  if (itemSelector) {
    try {
      nodes = Array.from(document.querySelectorAll(itemSelector));
    } catch {
      nodes = [];
    }
  }
  if (nodes.length === 0) {
    const candidates = [
      '[role="listitem"]',
      '[role="row"]',
      "article",
      "li",
    ];
    for (const sel of candidates) {
      const found = Array.from(document.querySelectorAll(sel));
      if (found.length >= 2) {
        nodes = found;
        break;
      }
    }
  }

  const items: StepCaptureResult["items"] = [];
  for (const el of nodes) {
    const rect = el.getBoundingClientRect?.();
    if (rect && (rect.width <= 0 || rect.height <= 0)) continue;
    const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!text) continue;

    const anchor = el.tagName === "A" ? el : el.querySelector?.("a[href]");
    const href = anchor?.getAttribute?.("href") || undefined;

    const fields: Record<string, string> = {};
    for (const f of dedupFields) {
      const attrVal = el.getAttribute?.(f);
      if (attrVal) {
        fields[f] = attrVal;
      } else if (typeof el.querySelector === "function") {
        try {
          const sub = el.querySelector(f);
          if (sub?.textContent) {
            fields[f] = sub.textContent.replace(/\s+/g, " ").trim().slice(0, 120);
          }
        } catch {
          // ignore non-selector dedup hint
        }
      }
    }

    items.push({
      text,
      ...(href ? { href } : {}),
      ...(Object.keys(fields).length > 0 ? { fields } : {}),
    });
  }

  return {
    items,
    scrollTopBefore,
    scrollTopAfter,
    atBottom,
  };
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
