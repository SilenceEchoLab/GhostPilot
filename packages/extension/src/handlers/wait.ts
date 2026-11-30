/**
 * Shared Wait-For Condition Handler — works in both Turbo and Stealth modes
 * using chrome.tabs + chrome.scripting (ISOLATED world) or content script registry.
 */
import { isRestrictedUrl } from "../cdp-manager";
import { ExtensionError, type InteractWaitState } from "../types/protocol";

export interface WaitForParams {
  elementId?: number;
  selector?: string;
  waitText?: string;
  waitState?: InteractWaitState;
  urlContains?: string;
  timeoutMs?: number;
}

export interface WaitForResult {
  ok: true;
  matched: string;
  elapsedMs: number;
}

export async function handleWaitFor(
  tabId: number,
  params: WaitForParams,
): Promise<WaitForResult> {
  const selector = params.selector?.trim() || undefined;
  const waitText = params.waitText?.trim() || undefined;
  const urlContains = params.urlContains?.trim() || undefined;
  const waitState: InteractWaitState = params.waitState ?? "visible";

  if (!selector && !waitText && !urlContains && params.elementId === undefined) {
    throw new ExtensionError(
      "ERR_INVALID_PARAMS",
      "wait_for requires at least one condition: selector, waitText, urlContains, or elementId",
    );
  }

  const timeoutMs = Math.max(100, Math.min(60_000, Math.round(params.timeoutMs ?? 10_000)));
  const start = Date.now();
  const deadline = start + timeoutMs;

  while (true) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab) {
      throw new ExtensionError("ERR_NOT_FOUND", `Tab ${tabId} not found`);
    }
    const url = tab.pendingUrl || tab.url || "";
    if (isRestrictedUrl(url)) {
      throw new ExtensionError("ERR_RESTRICTED_URL", `Cannot wait_for on restricted URL: ${url}`);
    }

    const urlMatched = !urlContains || url.includes(urlContains);
    let domMatched = !selector && !waitText && params.elementId === undefined;

    if (urlMatched && !domMatched) {
      if (params.elementId !== undefined && !selector && !waitText) {
        const res = (await chrome.tabs
          .sendMessage(tabId, {
            type: "wb_stealth_resolve",
            elementId: params.elementId,
            scrollIntoView: false,
            startDiff: false,
          })
          .catch(() => undefined)) as { ok?: boolean } | undefined;
        const present = res?.ok === true;
        domMatched =
          waitState === "detached" || waitState === "hidden" ? !present : present;
      } else {
        const execRes = await chrome.scripting
          .executeScript({
            target: { tabId },
            world: "ISOLATED",
            func: evaluateWaitConditionInPage,
            args: [selector ?? null, waitText ?? null, waitState],
          })
          .catch(() => undefined);
        domMatched = execRes?.[0]?.result === true;
      }
    }

    if (urlMatched && domMatched) {
      return {
        ok: true,
        matched: [urlContains && `url:${urlContains}`, selector && `selector:${selector}`, waitText && `text:${waitText}`]
          .filter(Boolean)
          .join(", ") || "elementId",
        elapsedMs: Date.now() - start,
      };
    }

    if (Date.now() >= deadline) {
      throw new ExtensionError(
        "ERR_TIMEOUT",
        `wait_for timed out after ${timeoutMs}ms waiting for ${[
          urlContains ? `url contains "${urlContains}"` : "",
          selector ? `selector "${selector}" (${waitState})` : "",
          waitText ? `text "${waitText}" (${waitState})` : "",
        ]
          .filter(Boolean)
          .join(" & ")}`,
      );
    }

    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Runs inside target page ISOLATED world. */
export function evaluateWaitConditionInPage(
  selector: string | null,
  waitText: string | null,
  waitState: InteractWaitState,
): boolean {
  if (typeof document === "undefined") return false;

  const isVisible = (el: Element): boolean => {
    if (el.hasAttribute?.("hidden")) return false;
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      try {
        const s = window.getComputedStyle(el);
        if (s.display === "none" || s.visibility === "hidden" || parseFloat(s.opacity) === 0) {
          return false;
        }
      } catch {
        // ignore
      }
    }
    const rect = el.getBoundingClientRect?.();
    return Boolean(rect && rect.width > 0 && rect.height > 0);
  };

  const queryShadowAll = (sel: string): Element[] => {
    const out: Element[] = [];
    const visit = (root: Document | ShadowRoot) => {
      try {
        out.push(...Array.from(root.querySelectorAll(sel)));
      } catch {
        // ignore invalid selector inside nested root
      }
      const all = root.querySelectorAll("*");
      for (let i = 0; i < all.length; i++) {
        if (all[i].shadowRoot) {
          visit(all[i].shadowRoot!);
        }
      }
    };
    visit(document);
    return out;
  };

  if (selector) {
    const matches = queryShadowAll(selector).filter((el) =>
      waitText ? (el.textContent ?? "").includes(waitText) : true,
    );
    switch (waitState) {
      case "attached":
        return matches.length > 0;
      case "detached":
        return matches.length === 0;
      case "hidden":
        return matches.length === 0 || matches.every((el) => !isVisible(el));
      case "visible":
      default:
        return matches.some((el) => isVisible(el));
    }
  }

  if (waitText) {
    const bodyText = document.body?.innerText ?? document.documentElement?.textContent ?? "";
    const found = bodyText.includes(waitText);
    return waitState === "hidden" || waitState === "detached" ? !found : found;
  }

  return false;
}
