/**
 * Chrome Windows Management Handler (`browser_windows`) — list, inspect, create
 * (including incognito/popup/dimensions), update, and close browser windows.
 */
import { ExtensionError, type WindowsArgs } from "../types/protocol";
import { requireApi, requireNumber, runChromeCall } from "./api-helpers";

export async function handleWindows(args: WindowsArgs): Promise<unknown> {
  const api = requireApi(chrome.windows, "chrome.windows");

  switch (args?.action) {
    case "list": {
      const windows = await runChromeCall("windows.getAll", () =>
        api.getAll({ populate: true }),
      );
      return {
        windows: windows.map((w) => ({
          id: w.id,
          focused: w.focused,
          incognito: w.incognito,
          state: w.state,
          type: w.type,
          left: w.left,
          top: w.top,
          width: w.width,
          height: w.height,
          tabCount: w.tabs?.length ?? 0,
        })),
      };
    }
    case "get": {
      const windowId = requireNumber(args.windowId, "windowId", "browser_windows get");
      const w = await runChromeCall("windows.get", () => api.get(windowId, { populate: true }));
      return { window: w };
    }
    case "create": {
      const createData: chrome.windows.CreateData = {
        ...(args.urls ? { url: args.urls } : args.url ? { url: args.url } : {}),
        ...(typeof args.incognito === "boolean" ? { incognito: args.incognito } : {}),
        ...(args.state ? { state: args.state } : {}),
        ...(args.type ? { type: args.type } : {}),
        ...(typeof args.focused === "boolean" ? { focused: args.focused } : {}),
        ...(typeof args.left === "number" ? { left: args.left } : {}),
        ...(typeof args.top === "number" ? { top: args.top } : {}),
        ...(typeof args.width === "number" ? { width: args.width } : {}),
        ...(typeof args.height === "number" ? { height: args.height } : {}),
      };
      const w = await runChromeCall("windows.create", () => api.create(createData));
      return { window: w, ok: true };
    }
    case "update": {
      const windowId = requireNumber(args.windowId, "windowId", "browser_windows update");
      const updateInfo: chrome.windows.UpdateInfo = {
        ...(args.state ? { state: args.state } : {}),
        ...(typeof args.focused === "boolean" ? { focused: args.focused } : {}),
        ...(typeof args.left === "number" ? { left: args.left } : {}),
        ...(typeof args.top === "number" ? { top: args.top } : {}),
        ...(typeof args.width === "number" ? { width: args.width } : {}),
        ...(typeof args.height === "number" ? { height: args.height } : {}),
      };
      const w = await runChromeCall("windows.update", () => api.update(windowId, updateInfo));
      return { window: w, ok: true };
    }
    case "close": {
      const windowId = requireNumber(args.windowId, "windowId", "browser_windows close");
      await runChromeCall("windows.remove", () => api.remove(windowId));
      return { ok: true };
    }
    default:
      throw new ExtensionError(
        "ERR_INVALID_PARAMS",
        `Unknown windows action: ${String((args as { action?: unknown })?.action)}`,
      );
  }
}
