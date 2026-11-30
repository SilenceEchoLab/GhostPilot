/**
 * Browser History Handler (`browser_history`) — search, add, and delete browser history.
 */
import { ExtensionError, type HistoryArgs } from "../types/protocol";
import { requireApi, requireNumber, requireString, runChromeCall } from "./api-helpers";

export async function handleHistory(args: HistoryArgs): Promise<unknown> {
  const api = requireApi(chrome.history, "chrome.history");

  switch (args?.action) {
    case "search": {
      const items = await runChromeCall("history.search", () =>
        api.search({
          text: args.text ?? "",
          ...(typeof args.startTime === "number" ? { startTime: args.startTime } : {}),
          ...(typeof args.endTime === "number" ? { endTime: args.endTime } : {}),
          maxResults: Math.max(1, Math.min(500, Math.round(args.maxResults ?? 50))),
        }),
      );
      return { items, count: items.length };
    }
    case "add": {
      const url = requireString(args.url, "url", "browser_history add");
      await runChromeCall("history.addUrl", () => api.addUrl({ url }));
      return { ok: true };
    }
    case "delete_url": {
      const url = requireString(args.url, "url", "browser_history delete_url");
      await runChromeCall("history.deleteUrl", () => api.deleteUrl({ url }));
      return { ok: true };
    }
    case "delete_range": {
      const startTime = requireNumber(args.startTime, "startTime", "browser_history delete_range");
      const endTime = requireNumber(args.endTime, "endTime", "browser_history delete_range");
      await runChromeCall("history.deleteRange", () => api.deleteRange({ startTime, endTime }));
      return { ok: true };
    }
    case "delete_all": {
      await runChromeCall("history.deleteAll", () => api.deleteAll());
      return { ok: true };
    }
    default:
      throw new ExtensionError(
        "ERR_INVALID_PARAMS",
        `Unknown history action: ${String((args as { action?: unknown })?.action)}`,
      );
  }
}
