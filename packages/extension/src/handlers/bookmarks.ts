/**
 * Browser Bookmarks Handler (`browser_bookmarks`) — read tree, search, create,
 * update, and remove bookmarks via chrome.bookmarks.
 */
import { ExtensionError, type BookmarksArgs } from "../types/protocol";
import { requireApi, requireString, runChromeCall } from "./api-helpers";

export async function handleBookmarks(args: BookmarksArgs): Promise<unknown> {
  const api = requireApi(chrome.bookmarks, "chrome.bookmarks");

  switch (args?.action) {
    case "get_tree": {
      const tree = await runChromeCall("bookmarks.getTree", () => api.getTree());
      return { tree };
    }
    case "search": {
      const results = await runChromeCall("bookmarks.search", () =>
        api.search(args.query ?? (args.url ? { url: args.url } : "")),
      );
      return { bookmarks: results, count: results.length };
    }
    case "create": {
      const title = requireString(args.title, "title", "browser_bookmarks create");
      const bookmark = await runChromeCall("bookmarks.create", () =>
        api.create({
          title,
          ...(args.url ? { url: args.url } : {}),
          ...(args.parentId ? { parentId: args.parentId } : {}),
          ...(typeof args.index === "number" ? { index: args.index } : {}),
        }),
      );
      return { bookmark, ok: true };
    }
    case "update": {
      const id = requireString(args.id, "id", "browser_bookmarks update");
      const bookmark = await runChromeCall("bookmarks.update", () =>
        api.update(id, {
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.url !== undefined ? { url: args.url } : {}),
        }),
      );
      return { bookmark, ok: true };
    }
    case "remove": {
      const id = requireString(args.id, "id", "browser_bookmarks remove");
      await runChromeCall("bookmarks.removeTree", () => api.removeTree(id));
      return { ok: true };
    }
    default:
      throw new ExtensionError(
        "ERR_INVALID_PARAMS",
        `Unknown bookmarks action: ${String((args as { action?: unknown })?.action)}`,
      );
  }
}
