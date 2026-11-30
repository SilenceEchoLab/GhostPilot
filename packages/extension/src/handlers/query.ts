/**
 * Enhanced DOM Query Handler (`browser_query`) — shadow-DOM piercing CSS and text
 * search returning matched elements, attributes, computed styles, and optional outerHTML.
 * Runs in ISOLATED world with zero CDP required.
 */
import { isRestrictedUrl } from "../cdp-manager";
import {
  ExtensionError,
  type QueryArgs,
  type QueryElementInfo,
  type QueryResult,
} from "../types/protocol";

export async function handleQuery(
  tabId: number,
  args: QueryArgs,
): Promise<QueryResult> {
  const selector = args?.selector?.trim() || undefined;
  const text = args?.text?.trim() || undefined;
  if (!selector && !text) {
    throw new ExtensionError(
      "ERR_INVALID_PARAMS",
      "browser_query requires at least selector or text",
    );
  }

  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab) {
    throw new ExtensionError("ERR_NOT_FOUND", `Tab ${tabId} not found`);
  }
  const url = tab.pendingUrl || tab.url || "";
  if (isRestrictedUrl(url)) {
    throw new ExtensionError("ERR_RESTRICTED_URL", `Cannot query restricted URL: ${url}`);
  }

  const limit = Math.max(1, Math.min(200, Math.round(args.limit ?? 20)));
  const computedStyles = Array.isArray(args.computedStyles)
    ? args.computedStyles.filter((s): s is string => typeof s === "string" && s.length > 0).slice(0, 32)
    : [];
  const includeHtml = args.includeHtml === true;

  const execRes = await chrome.scripting.executeScript({
    target: { tabId },
    world: "ISOLATED",
    func: queryDomInPage,
    args: [selector ?? null, text ?? null, limit, computedStyles, includeHtml],
  });

  const payload = execRes?.[0]?.result as
    | { url: string; totalMatched: number; elements: QueryElementInfo[] }
    | undefined;
  if (!payload) {
    throw new ExtensionError("ERR_INTERNAL", `browser_query returned empty result for tab ${tabId}`);
  }

  return {
    url: payload.url || url,
    totalMatched: payload.totalMatched,
    elements: payload.elements,
  };
}

/** Runs inside target page ISOLATED world. */
export function queryDomInPage(
  selector: string | null,
  text: string | null,
  limit: number,
  computedStyles: string[],
  includeHtml: boolean,
): { url: string; totalMatched: number; elements: QueryElementInfo[] } {
  const url = typeof location !== "undefined" ? location.href : "";
  if (typeof document === "undefined") {
    return { url, totalMatched: 0, elements: [] };
  }

  const lowerText = text ? text.toLowerCase() : null;
  const collected: Element[] = [];
  const seen = new Set<Element>();

  const addCandidate = (el: Element) => {
    if (seen.has(el)) return;
    seen.add(el);
    if (lowerText) {
      const content = (el.textContent ?? "").toLowerCase();
      if (!content.includes(lowerText)) return;
    }
    collected.push(el);
  };

  const traverseRoots = (root: Document | ShadowRoot) => {
    if (selector) {
      try {
        const found = root.querySelectorAll(selector);
        for (let i = 0; i < found.length; i++) {
          addCandidate(found[i]);
        }
      } catch {
        // Invalid selector inside root
      }
      const all = root.querySelectorAll("*");
      for (let i = 0; i < all.length; i++) {
        if (all[i].shadowRoot) {
          traverseRoots(all[i].shadowRoot!);
        }
      }
    } else {
      const all = root.querySelectorAll("*");
      for (let i = 0; i < all.length; i++) {
        const el = all[i];
        // Prefer deepest elements or elements matching text directly when no selector supplied
        if (el.children.length === 0 || el.tagName === "A" || el.tagName === "BUTTON") {
          addCandidate(el);
        }
        if (el.shadowRoot) {
          traverseRoots(el.shadowRoot);
        }
      }
    }
  };

  traverseRoots(document);

  const elements: QueryElementInfo[] = collected.slice(0, limit).map((el, index) => {
    const attrs: Record<string, string> = {};
    if (el.attributes) {
      for (let i = 0; i < el.attributes.length; i++) {
        const a = el.attributes[i];
        attrs[a.name] = a.value;
      }
    }

    let styleObj: CSSStyleDeclaration | null = null;
    try {
      styleObj = window.getComputedStyle(el);
    } catch {
      styleObj = null;
    }

    const styles: Record<string, string> | undefined =
      computedStyles.length > 0 && styleObj
        ? Object.fromEntries(
            computedStyles.map((prop) => [
              prop,
              styleObj!.getPropertyValue?.(prop) ||
                (styleObj as unknown as Record<string, string>)[prop] ||
                "",
            ]),
          )
        : undefined;

    const rawRect = el.getBoundingClientRect?.();
    const visible =
      !el.hasAttribute?.("hidden") &&
      (!styleObj || (styleObj.display !== "none" && styleObj.visibility !== "hidden" && parseFloat(styleObj.opacity) !== 0)) &&
      Boolean(rawRect && rawRect.width > 0 && rawRect.height > 0);

    const role = el.getAttribute?.("role")?.trim() || undefined;
    const rawVal = (el as HTMLInputElement).value;
    const value = typeof rawVal === "string" && rawVal.length > 0 ? rawVal.slice(0, 300) : undefined;
    const href = (el as HTMLAnchorElement).href || el.getAttribute?.("href") || undefined;

    return {
      index,
      tag: (el.tagName ?? "").toLowerCase(),
      ...(el.id ? { id: el.id } : {}),
      ...(typeof el.className === "string" && el.className.trim()
        ? { className: el.className.trim() }
        : {}),
      ...(role ? { role } : {}),
      text: (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 500),
      ...(value ? { value } : {}),
      ...(href ? { href } : {}),
      ...(rawRect
        ? {
            rect: {
              x: Math.round(rawRect.left * 100) / 100,
              y: Math.round(rawRect.top * 100) / 100,
              width: Math.round(rawRect.width * 100) / 100,
              height: Math.round(rawRect.height * 100) / 100,
            },
          }
        : {}),
      visible,
      attributes: attrs,
      ...(styles ? { styles } : {}),
      ...(includeHtml ? { outerHTML: el.outerHTML.slice(0, 4000) } : {}),
    };
  });

  return {
    url,
    totalMatched: collected.length,
    elements,
  };
}
