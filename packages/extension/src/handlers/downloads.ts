/**
 * Browser Downloads Handler (`browser_downloads`) — start, list, pause, resume,
 * cancel, open, show in folder, erase history entry, or delete downloaded file.
 */
import { ExtensionError, type DownloadsArgs } from "../types/protocol";
import { requireApi, requireNumber, requireString, runChromeCall } from "./api-helpers";

export async function handleDownloads(args: DownloadsArgs): Promise<unknown> {
  const api = requireApi(chrome.downloads, "chrome.downloads");

  switch (args?.action) {
    case "list": {
      const limit = Math.max(1, Math.min(200, Math.round(args.limit ?? 20)));
      const items = await runChromeCall("downloads.search", () =>
        api.search({ limit, orderBy: ["-startTime"] }),
      );
      return { downloads: items, count: items.length };
    }
    case "download": {
      const url = requireString(args.url, "url", "browser_downloads download");
      const downloadId = await runChromeCall("downloads.download", () =>
        api.download({
          url,
          ...(args.filename ? { filename: args.filename } : {}),
          ...(args.conflictAction ? { conflictAction: args.conflictAction } : {}),
          ...(typeof args.saveAs === "boolean" ? { saveAs: args.saveAs } : {}),
        }),
      );
      return { downloadId, ok: true };
    }
    case "pause": {
      const id = requireNumber(args.downloadId, "downloadId", "browser_downloads pause");
      await runChromeCall("downloads.pause", () => api.pause(id));
      return { ok: true };
    }
    case "resume": {
      const id = requireNumber(args.downloadId, "downloadId", "browser_downloads resume");
      await runChromeCall("downloads.resume", () => api.resume(id));
      return { ok: true };
    }
    case "cancel": {
      const id = requireNumber(args.downloadId, "downloadId", "browser_downloads cancel");
      await runChromeCall("downloads.cancel", () => api.cancel(id));
      return { ok: true };
    }
    case "open": {
      const id = requireNumber(args.downloadId, "downloadId", "browser_downloads open");
      await runChromeCall("downloads.open", () => Promise.resolve(api.open(id)));
      return { ok: true };
    }
    case "show": {
      const id = requireNumber(args.downloadId, "downloadId", "browser_downloads show");
      await runChromeCall("downloads.show", () => Promise.resolve(api.show(id)));
      return { ok: true };
    }
    case "erase": {
      const id = requireNumber(args.downloadId, "downloadId", "browser_downloads erase");
      const erased = await runChromeCall("downloads.erase", () => api.erase({ id }));
      return { erased, ok: true };
    }
    case "remove_file": {
      const id = requireNumber(args.downloadId, "downloadId", "browser_downloads remove_file");
      await runChromeCall("downloads.removeFile", () => api.removeFile(id));
      return { ok: true };
    }
    default:
      throw new ExtensionError(
        "ERR_INVALID_PARAMS",
        `Unknown downloads action: ${String((args as { action?: unknown })?.action)}`,
      );
  }
}
