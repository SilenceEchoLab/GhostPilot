/**
 * Browser Cookies Handler (`browser_cookies`) — full read/write/delete/clear access
 * across browser cookie stores via chrome.cookies.
 */
import { ExtensionError, type CookiesArgs } from "../types/protocol";
import { requireApi, requireString, runChromeCall } from "./api-helpers";

export async function handleCookies(args: CookiesArgs): Promise<unknown> {
  const api = requireApi(chrome.cookies, "chrome.cookies");

  switch (args?.action) {
    case "list": {
      const details: chrome.cookies.GetAllDetails = {
        ...(args.url ? { url: args.url } : {}),
        ...(args.domain ? { domain: args.domain } : {}),
        ...(args.name ? { name: args.name } : {}),
        ...(args.storeId ? { storeId: args.storeId } : {}),
      };
      const cookies = await runChromeCall("cookies.getAll", () => api.getAll(details));
      return { cookies, count: cookies.length };
    }
    case "get": {
      const url = requireString(args.url, "url", "browser_cookies get");
      const name = requireString(args.name, "name", "browser_cookies get");
      const cookie = await runChromeCall("cookies.get", () =>
        api.get({ url, name, ...(args.storeId ? { storeId: args.storeId } : {}) }),
      );
      return { cookie: cookie ?? null };
    }
    case "set": {
      const url = requireString(args.url, "url", "browser_cookies set");
      const name = requireString(args.name, "name", "browser_cookies set");
      const details: chrome.cookies.SetDetails = {
        url,
        name,
        value: args.value ?? "",
        ...(args.domain ? { domain: args.domain } : {}),
        ...(args.path ? { path: args.path } : {}),
        ...(typeof args.secure === "boolean" ? { secure: args.secure } : {}),
        ...(typeof args.httpOnly === "boolean" ? { httpOnly: args.httpOnly } : {}),
        ...(args.sameSite ? { sameSite: args.sameSite } : {}),
        ...(typeof args.expirationDate === "number" ? { expirationDate: args.expirationDate } : {}),
        ...(args.storeId ? { storeId: args.storeId } : {}),
      };
      const cookie = await runChromeCall("cookies.set", () => api.set(details));
      return { cookie, ok: true };
    }
    case "remove": {
      const url = requireString(args.url, "url", "browser_cookies remove");
      const name = requireString(args.name, "name", "browser_cookies remove");
      const removed = await runChromeCall("cookies.remove", () =>
        api.remove({ url, name, ...(args.storeId ? { storeId: args.storeId } : {}) }),
      );
      return { removed, ok: true };
    }
    case "clear": {
      const matches = await runChromeCall("cookies.getAll", () =>
        api.getAll({
          ...(args.url ? { url: args.url } : {}),
          ...(args.domain ? { domain: args.domain } : {}),
          ...(args.storeId ? { storeId: args.storeId } : {}),
        }),
      );
      let cleared = 0;
      for (const c of matches) {
        const cleanDomain = c.domain.startsWith(".") ? c.domain.slice(1) : c.domain;
        const cookieUrl = args.url || `${c.secure ? "https" : "http"}://${cleanDomain}${c.path || "/"}`;
        await api.remove({ url: cookieUrl, name: c.name, storeId: c.storeId }).catch(() => null);
        cleared++;
      }
      return { cleared, ok: true };
    }
    default:
      throw new ExtensionError(
        "ERR_INVALID_PARAMS",
        `Unknown cookies action: ${String((args as { action?: unknown })?.action)}`,
      );
  }
}
