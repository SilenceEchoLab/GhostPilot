/**
 * Browser Storage & Browsing Data Handler (`browser_storage`) — inspect/mutate
 * page localStorage & sessionStorage plus clear origin caches via chrome.browsingData.
 */
import { ExtensionError, type StorageArgs } from "../types/protocol";
import { requireApi, requireNumber, requireString, requireValidTab, runChromeCall } from "./api-helpers";

export async function handleStorage(args: StorageArgs): Promise<unknown> {
  if (args?.action === "clear_browsing_data") {
    const browsingData = requireApi(chrome.browsingData, "chrome.browsingData");
    const since =
      typeof args.sinceMs === "number" && args.sinceMs > 0
        ? Date.now() - args.sinceMs
        : 0;
    const dataToRemove: chrome.browsingData.DataTypeSet = {};
    const requested = Array.isArray(args.dataTypes) && args.dataTypes.length > 0
      ? args.dataTypes
      : ["cache", "cookies", "localStorage", "indexedDB"];
    for (const dt of requested) {
      (dataToRemove as Record<string, boolean>)[dt] = true;
    }
    await runChromeCall("browsingData.remove", () =>
      browsingData.remove(
        {
          since,
          ...(Array.isArray(args.origins) && args.origins.length > 0
            ? { origins: args.origins as [string, ...string[]] }
            : {}),
        },
        dataToRemove,
      ),
    );
    return { ok: true, clearedTypes: requested };
  }

  const tabId = requireNumber(args?.tabId, "tabId", `browser_storage ${String(args?.action)}`);
  await requireValidTab(tabId, "browser_storage");
  const storageType = args.storageType === "session" ? "session" : "local";

  switch (args?.action) {
    case "get": {
      const execRes = await chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: (st: "local" | "session", k: string | null) => {
          const store = st === "session" ? window.sessionStorage : window.localStorage;
          if (k !== null) {
            return { key: k, value: store.getItem(k) };
          }
          const entries: Record<string, string> = {};
          for (let i = 0; i < store.length; i++) {
            const key = store.key(i);
            if (key !== null) {
              entries[key] = store.getItem(key) ?? "";
            }
          }
          return { entries, count: store.length };
        },
        args: [storageType, args.key ?? null],
      });
      return execRes?.[0]?.result ?? { entries: {}, count: 0 };
    }
    case "set": {
      const key = requireString(args.key, "key", "browser_storage set");
      await chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: (st: "local" | "session", k: string, v: string) => {
          const store = st === "session" ? window.sessionStorage : window.localStorage;
          store.setItem(k, v);
        },
        args: [storageType, key, args.value ?? ""],
      });
      return { ok: true };
    }
    case "remove": {
      const key = requireString(args.key, "key", "browser_storage remove");
      await chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: (st: "local" | "session", k: string) => {
          const store = st === "session" ? window.sessionStorage : window.localStorage;
          store.removeItem(k);
        },
        args: [storageType, key],
      });
      return { ok: true };
    }
    case "clear": {
      await chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: (st: "local" | "session") => {
          const store = st === "session" ? window.sessionStorage : window.localStorage;
          store.clear();
        },
        args: [storageType],
      });
      return { ok: true };
    }
    default:
      throw new ExtensionError(
        "ERR_INVALID_PARAMS",
        `Unknown storage action: ${String((args as { action?: unknown })?.action)}`,
      );
  }
}
