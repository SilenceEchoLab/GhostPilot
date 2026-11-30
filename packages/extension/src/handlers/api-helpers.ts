/**
 * Shared parameter-validation and Chrome-API wrapper helpers for extension handlers.
 */
import { isRestrictedUrl } from "../cdp-manager";
import { ExtensionError, isExtensionError } from "../types/protocol";

export function requireApi<T>(api: T | undefined, apiName: string): T {
  if (!api) {
    throw new ExtensionError("ERR_UNSUPPORTED", `${apiName} API is unavailable`);
  }
  return api;
}

export function requireNumber(val: unknown, field: string, action: string): number {
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new ExtensionError("ERR_INVALID_PARAMS", `${action} requires numeric ${field}`);
  }
  return val;
}

export function requireString(val: unknown, field: string, action: string): string {
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new ExtensionError("ERR_INVALID_PARAMS", `${action} requires non-empty string ${field}`);
  }
  return val;
}

export async function runChromeCall<T>(label: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isExtensionError(err)) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (/not found|no window|no tab|no bookmark|no rule|invalid/i.test(msg)) {
      throw new ExtensionError("ERR_NOT_FOUND", msg || `${label} failed`);
    }
    throw new ExtensionError("ERR_INTERNAL", msg || `${label} failed`);
  }
}

export async function requireValidTab(tabId: number, actionLabel: string): Promise<chrome.tabs.Tab> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab) {
    throw new ExtensionError("ERR_NOT_FOUND", `Tab ${tabId} not found`);
  }
  const url = tab.pendingUrl || tab.url || "";
  if (isRestrictedUrl(url)) {
    throw new ExtensionError(
      "ERR_RESTRICTED_URL",
      `Cannot run ${actionLabel} on restricted URL: ${url}`,
    );
  }
  return tab;
}
