import type { CdpManager } from "../cdp-manager";
import { tabAuthManager, type TabAuthManager } from "../tab-auth";
import {
  ExtensionError,
  type TabInfo,
  type TabsArgs,
  type TabsResult,
} from "../types/protocol";
import { ensureWindowVisibleAndFocused } from "./window-utils";

export async function handleTabs(
  args: TabsArgs,
  cdp?: CdpManager,
  auth: TabAuthManager = tabAuthManager,
): Promise<TabsResult> {
  switch (args?.action) {
    case "list": {
      const tabs = await chrome.tabs.query({});
      return {
        tabs: tabs.map((t) => tabToInfo(t, auth)),
      };
    }
    case "list_authorized": {
      const tabs = await chrome.tabs.query({});
      const filtered = tabs.filter((t) =>
        typeof t.id === "number" ? auth.isAuthorized(t.id) : false,
      );
      return {
        tabs: filtered.map((t) => tabToInfo(t, auth)),
      };
    }
    case "open": {
      if (!args.url || typeof args.url !== "string" || args.url.trim().length === 0) {
        throw new ExtensionError(
          "ERR_INVALID_PARAMS",
          "browser_tabs open requires a non-empty url",
        );
      }
      const tab = await chrome.tabs.create({ url: args.url });
      if (typeof tab?.id === "number") {
        await auth.authorizeTab(tab.id).catch(() => {});
      }
      return { tab: tabToInfo(tab!, auth), ok: true };
    }
    case "close": {
      if (typeof args.tabId !== "number") {
        throw new ExtensionError(
          "ERR_INVALID_PARAMS",
          "browser_tabs close requires numeric tabId",
        );
      }
      await cdp?.detach(args.tabId);
      try {
        await chrome.tabs.remove(args.tabId);
      } catch (err) {
        throw mapTabError(args.tabId, err);
      }
      return { ok: true };
    }
    case "activate": {
      if (typeof args.tabId !== "number") {
        throw new ExtensionError(
          "ERR_INVALID_PARAMS",
          "browser_tabs activate requires numeric tabId",
        );
      }
      let tab: chrome.tabs.Tab | undefined;
      try {
        tab = await chrome.tabs.update(args.tabId, { active: true });
      } catch (err) {
        throw mapTabError(args.tabId, err);
      }
      if (!tab) {
        throw new ExtensionError("ERR_NOT_FOUND", `Tab ${args.tabId} not found`);
      }
      await ensureWindowVisibleAndFocused(tab.windowId, true);
      return { tab: tabToInfo(tab, auth), ok: true };
    }
    case "navigate": {
      if (typeof args.tabId !== "number") {
        throw new ExtensionError(
          "ERR_INVALID_PARAMS",
          "browser_tabs navigate requires numeric tabId",
        );
      }
      if (!args.url || typeof args.url !== "string" || args.url.trim().length === 0) {
        throw new ExtensionError(
          "ERR_INVALID_PARAMS",
          "browser_tabs navigate requires a non-empty url",
        );
      }
      auth.assertAuthorized(args.tabId);
      let tab: chrome.tabs.Tab | undefined;
      try {
        tab = await chrome.tabs.update(args.tabId, { url: args.url });
      } catch (err) {
        throw mapTabError(args.tabId, err);
      }
      if (!tab) {
        throw new ExtensionError("ERR_NOT_FOUND", `Tab ${args.tabId} not found`);
      }
      return { tab: tabToInfo(tab, auth), ok: true };
    }
    case "back": {
      if (typeof args.tabId !== "number") {
        throw new ExtensionError(
          "ERR_INVALID_PARAMS",
          "browser_tabs back requires numeric tabId",
        );
      }
      auth.assertAuthorized(args.tabId);
      try {
        if (typeof chrome.tabs.goBack === "function") {
          await chrome.tabs.goBack(args.tabId);
        } else {
          await chrome.scripting.executeScript({
            target: { tabId: args.tabId },
            func: () => history.back(),
          });
        }
      } catch (err) {
        throw mapTabError(args.tabId, err);
      }
      const tab = await chrome.tabs.get(args.tabId).catch(() => undefined);
      return { ...(tab ? { tab: tabToInfo(tab, auth) } : {}), ok: true };
    }
    case "reload": {
      if (typeof args.tabId !== "number") {
        throw new ExtensionError(
          "ERR_INVALID_PARAMS",
          "browser_tabs reload requires numeric tabId",
        );
      }
      auth.assertAuthorized(args.tabId);
      try {
        await chrome.tabs.reload(args.tabId);
      } catch (err) {
        throw mapTabError(args.tabId, err);
      }
      const tab = await chrome.tabs.get(args.tabId).catch(() => undefined);
      return { ...(tab ? { tab: tabToInfo(tab, auth) } : {}), ok: true };
    }
    case "authorize": {
      if (typeof args.tabId !== "number") {
        throw new ExtensionError(
          "ERR_INVALID_PARAMS",
          "browser_tabs authorize requires numeric tabId",
        );
      }
      await auth.authorizeTab(args.tabId);
      const tab = await chrome.tabs.get(args.tabId).catch(() => undefined);
      return { ...(tab ? { tab: tabToInfo(tab, auth) } : {}), ok: true };
    }
    case "unauthorize": {
      if (typeof args.tabId !== "number") {
        throw new ExtensionError(
          "ERR_INVALID_PARAMS",
          "browser_tabs unauthorize requires numeric tabId",
        );
      }
      await auth.unauthorizeTab(args.tabId);
      await cdp?.detach(args.tabId);
      return { ok: true };
    }
    case "restore_closed": {
      if (typeof chrome.sessions?.restore !== "function") {
        throw new ExtensionError(
          "ERR_UNSUPPORTED",
          "chrome.sessions.restore API is unavailable in this environment",
        );
      }
      const restored = await chrome.sessions.restore(args.sessionId);
      const restoredTab = restored?.tab ?? restored?.window?.tabs?.[0];
      return {
        ...(restoredTab ? { tab: tabToInfo(restoredTab, auth) } : {}),
        ok: true,
      };
    }
    default:
      throw new ExtensionError(
        "ERR_INVALID_PARAMS",
        `Unknown tabs action: ${String((args as { action?: unknown })?.action)}`,
      );
  }
}

function mapTabError(tabId: number, err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err);
  if (/no tab|not found|invalid tab/i.test(msg)) {
    return new ExtensionError("ERR_NOT_FOUND", msg || `Tab ${tabId} not found`);
  }
  return err instanceof Error ? err : new Error(msg);
}

function tabToInfo(tab: chrome.tabs.Tab, auth: TabAuthManager): TabInfo {
  const id = tab.id ?? 0;
  const groupId = typeof tab.groupId === "number" && tab.groupId >= 0 ? tab.groupId : undefined;
  return {
    tabId: id,
    url: tab.url ?? "",
    title: tab.title ?? "",
    active: tab.active ?? false,
    ...(auth.getMode() === "workspace_only" ? { authorized: auth.isAuthorized(id) } : {}),
    ...(groupId !== undefined ? { groupId } : {}),
  };
}
