/**
 * Action diff — observes DOM mutations, focus transitions, input value readback,
 * and navigation across an interaction, waiting for the page to stabilize
 * (300ms quiet window, max 1200ms).
 */
import {
  DOM_STABILIZE_MAX_MS,
  DOM_STABILIZE_QUIET_MS,
  ExtensionError,
  type ActionDiff,
  type DOMDiff,
  type NetworkEntry,
} from "./types/protocol";

export type { ActionDiff, DOMDiff, NetworkEntry };

export interface StabilityResult {
  dom: DOMDiff;
  timedOut: boolean;
  focusChanged?: boolean;
  activeElement?: string;
  actualValue?: string;
}

interface PreDiffState {
  added: number;
  removed: number;
  attributesChanged: number;
  textChanged: number;
  activeBefore: string;
  observer: MutationObserver | null;
}

/** Arm a MutationObserver & record focus state in the tab's ISOLATED world before executing an action. */
export async function startActionDiff(tabId: number): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: "ISOLATED",
      func: armPreActionObserver,
    });
  } catch {
    // Non-fatal: page may not support scripting yet or may navigate immediately
  }
}

/** Injected before action; runs in ISOLATED world. */
export function armPreActionObserver(): void {
  const describeEl = (el: Element | null | undefined): string => {
    if (!el) return "";
    const tag = (el.tagName ?? "").toLowerCase();
    const id = el.getAttribute?.("id");
    const role = el.getAttribute?.("role");
    const name = el.getAttribute?.("name");
    return [tag, id ? `#${id}` : "", role ? `[role=${role}]` : "", name ? `[name=${name}]` : ""]
      .filter(Boolean)
      .join("");
  };

  const g = globalThis as unknown as { __wbDiffState?: PreDiffState };
  if (g.__wbDiffState?.observer) {
    g.__wbDiffState.observer.disconnect();
  }
  const state: PreDiffState = {
    added: 0,
    removed: 0,
    attributesChanged: 0,
    textChanged: 0,
    activeBefore: typeof document !== "undefined" ? describeEl(document.activeElement) : "",
    observer: null,
  };
  if (
    typeof document !== "undefined" &&
    document.documentElement &&
    typeof MutationObserver === "function"
  ) {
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
  g.__wbDiffState = state;
}

/** Wait for DOM stability in a content-script context via chrome.scripting. */
export async function waitForStability(
  tabId: number,
  quietMs: number = DOM_STABILIZE_QUIET_MS,
  maxMs: number = DOM_STABILIZE_MAX_MS,
): Promise<StabilityResult> {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "ISOLATED",
    func: observeStability,
    args: [quietMs, maxMs],
  });
  const res = results?.[0]?.result as StabilityResult | undefined;
  if (!res || !res.dom) {
    throw new Error("Stability observation returned empty result");
  }
  return res;
}

/**
 * Wait for action diff with navigation resilience and outer timeout guard.
 * Handles executeScript interruptions caused by page navigations by waiting
 * for chrome.tabs.onUpdated status === "complete".
 */
export async function waitForActionDiff(
  tabId: number,
  urlBefore: string,
  timeoutMs: number,
): Promise<StabilityResult> {
  const effectiveMaxMs = Math.max(1, Math.min(DOM_STABILIZE_MAX_MS, timeoutMs));
  const effectiveQuietMs = Math.max(1, Math.min(DOM_STABILIZE_QUIET_MS, effectiveMaxMs));
  // Cap outer guard for executeScript at effectiveMaxMs + 350ms so an orphaned
  // executeScript callback during page unload never races wb-bridge's request timeout.
  const scriptGuardMs = Math.min(timeoutMs, effectiveMaxMs + 350);
  const navBudgetMs = timeoutMs > 1_000 ? timeoutMs - 400 : timeoutMs;
  const deadline = Date.now() + navBudgetMs;

  let raceTimer: ReturnType<typeof setTimeout> | null = null;
  let timedOutByRace = false;

  try {
    const result = await Promise.race([
      waitForStability(tabId, effectiveQuietMs, effectiveMaxMs),
      new Promise<never>((_, reject) => {
        raceTimer = setTimeout(() => {
          timedOutByRace = true;
          reject(new Error("stability timeout"));
        }, scriptGuardMs);
      }),
    ]);
    return result;
  } catch (err) {
    // executeScript failed or hit scriptGuardMs — inspect live tab state first
    // so navigations that unloaded the old frame resolve cleanly instead of timing out.
    let tab: chrome.tabs.Tab | undefined;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      if (timedOutByRace) {
        return {
          dom: { ...emptyDiff(), summary: "timeout" },
          timedOut: true,
        };
      }
      throw new ExtensionError("ERR_NOT_FOUND", `Tab ${tabId} was closed during interaction`);
    }

    const currentUrl = tab?.url ?? "";
    const urlChanged = currentUrl !== "" && currentUrl !== urlBefore;

    if (tab?.status === "complete" && urlChanged) {
      return {
        dom: {
          mutated: true,
          added: 0,
          removed: 0,
          attributesChanged: 0,
          textChanged: 0,
          summary: "navigated",
        },
        timedOut: false,
      };
    }

    if (tab?.status === "loading" || urlChanged) {
      const remainingMs = Math.max(1, deadline - Date.now());
      const completed = await waitForTabComplete(tabId, remainingMs);
      return {
        dom: {
          mutated: true,
          added: 0,
          removed: 0,
          attributesChanged: 0,
          textChanged: 0,
          summary: completed ? "navigated" : "timeout",
        },
        timedOut: !completed,
      };
    }

    if (timedOutByRace) {
      return {
        dom: { ...emptyDiff(), summary: "timeout" },
        timedOut: true,
      };
    }

    const msg = err instanceof Error ? err.message : String(err);
    if (/context|frame|navigat|detached|script/i.test(msg)) {
      return {
        dom: emptyDiff(),
        timedOut: false,
      };
    }

    return {
      dom: { ...emptyDiff(), summary: "timeout" },
      timedOut: true,
    };
  } finally {
    if (raceTimer) {
      clearTimeout(raceTimer);
    }
  }
}

function waitForTabComplete(tabId: number, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (typeof chrome !== "undefined") {
        chrome.tabs?.onUpdated?.removeListener(onUpdated);
      }
    };

    const finish = (completed: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(completed);
    };

    const onUpdated = (
      updatedTabId: number,
      changeInfo: chrome.tabs.OnUpdatedInfo,
    ) => {
      if (updatedTabId === tabId && changeInfo.status === "complete") {
        finish(true);
      }
    };

    if (typeof chrome !== "undefined" && chrome.tabs?.onUpdated) {
      chrome.tabs.onUpdated.addListener(onUpdated);
    }

    timer = setTimeout(() => finish(false), timeoutMs);
  });
}

/** Injected into the page; runs in ISOLATED world. */
export function observeStability(
  quietMs: number,
  maxMs: number,
): Promise<StabilityResult> {
  return new Promise((resolve) => {
    const describeEl = (el: Element | null | undefined): string => {
      if (!el) return "";
      const tag = (el.tagName ?? "").toLowerCase();
      const id = el.getAttribute?.("id");
      const role = el.getAttribute?.("role");
      const name = el.getAttribute?.("name");
      return [tag, id ? `#${id}` : "", role ? `[role=${role}]` : "", name ? `[name=${name}]` : ""]
        .filter(Boolean)
        .join("");
    };

    const readActiveValue = (el: Element | null | undefined): string | undefined => {
      if (!el) return undefined;
      const tag = (el.tagName ?? "").toUpperCase();
      if (tag === "INPUT") {
        const type = (el.getAttribute?.("type") ?? "text").toLowerCase();
        if (type === "password") return "***";
        return String((el as HTMLInputElement).value ?? "");
      }
      if (tag === "TEXTAREA") {
        return String((el as HTMLTextAreaElement).value ?? "");
      }
      if (tag === "SELECT") {
        return String((el as HTMLSelectElement).value ?? "");
      }
      if (
        el.getAttribute?.("contenteditable") === "" ||
        el.getAttribute?.("contenteditable") === "true"
      ) {
        return String(el.textContent ?? "").slice(0, 200);
      }
      return undefined;
    };

    const g = globalThis as unknown as { __wbDiffState?: PreDiffState };
    const pre = g.__wbDiffState;
    if (pre?.observer) {
      pre.observer.disconnect();
      pre.observer = null;
    }
    delete g.__wbDiffState;

    const activeBefore = pre?.activeBefore ?? "";
    let added = pre?.added ?? 0;
    let removed = pre?.removed ?? 0;
    let attributesChanged = pre?.attributesChanged ?? 0;
    let textChanged = pre?.textChanged ?? 0;
    let quietTimer: ReturnType<typeof setTimeout> | null = null;
    let maxTimer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;
    let observer: MutationObserver | null = null;

    function finish(timedOut = false): void {
      if (settled) return;
      settled = true;
      observer?.disconnect();
      if (quietTimer) clearTimeout(quietTimer);
      if (maxTimer) clearTimeout(maxTimer);
      const mutated = added + removed + attributesChanged + textChanged > 0;
      const baseSummary = mutated
        ? `+${added}/-${removed} nodes, ${attributesChanged} attr, ${textChanged} text`
        : timedOut
          ? "timeout"
          : "stable";
      const summary = timedOut && mutated ? `${baseSummary} (timeout)` : baseSummary;

      const activeEl = typeof document !== "undefined" ? document.activeElement : null;
      const activeAfter = describeEl(activeEl);
      const focusChanged = activeBefore !== "" && activeAfter !== "" && activeAfter !== activeBefore;
      const actualValue = readActiveValue(activeEl);

      resolve({
        dom: {
          mutated,
          added,
          removed,
          attributesChanged,
          textChanged,
          summary,
        },
        timedOut,
        ...(focusChanged ? { focusChanged: true } : {}),
        ...(activeAfter ? { activeElement: activeAfter } : {}),
        ...(actualValue !== undefined ? { actualValue } : {}),
      });
    }

    function resetQuiet(): void {
      if (quietTimer) clearTimeout(quietTimer);
      quietTimer = setTimeout(() => finish(false), quietMs);
    }

    if (
      typeof document !== "undefined" &&
      document.documentElement &&
      typeof MutationObserver === "function"
    ) {
      observer = new MutationObserver((records) => {
        for (const rec of records) {
          added += rec.addedNodes.length;
          removed += rec.removedNodes.length;
          if (rec.type === "attributes") attributesChanged++;
          if (rec.type === "characterData") textChanged++;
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

export function emptyDiff(): DOMDiff {
  return {
    mutated: false,
    added: 0,
    removed: 0,
    attributesChanged: 0,
    textChanged: 0,
    summary: "stable",
  };
}
