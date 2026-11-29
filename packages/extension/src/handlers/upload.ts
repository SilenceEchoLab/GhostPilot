import type { CdpManager } from "../cdp-manager";
import { elementRegistry, type ElementRegistry } from "../element-registry";
import {
  ExtensionError,
  isExtensionError,
  type UploadArgs,
  type UploadResult,
} from "../types/protocol";

export async function handleUpload(
  tabId: number,
  args: UploadArgs,
  cdp: CdpManager,
  registry: ElementRegistry = elementRegistry,
): Promise<UploadResult> {
  if (
    !args ||
    typeof args.elementId !== "number" ||
    !Array.isArray(args.filePaths) ||
    args.filePaths.length === 0 ||
    args.filePaths.some((p) => typeof p !== "string" || p.trim().length === 0)
  ) {
    throw new ExtensionError(
      "ERR_INVALID_PARAMS",
      "browser_upload requires numeric elementId and a non-empty filePaths string array",
    );
  }

  await cdp.attach(tabId);

  const target = registry.getElement(tabId, args.elementId);
  if (!target) {
    throw new ExtensionError(
      "ERR_STALE_ELEMENT",
      `Element ${args.elementId} not found in snapshot registry for tab ${tabId}`,
    );
  }

  let objectId: string | undefined;
  try {
    const resolved = await cdp.send<{ object?: { objectId?: string } }>(
      tabId,
      "DOM.resolveNode",
      { backendNodeId: target.backendNodeId },
    );
    objectId = resolved?.object?.objectId;
  } catch (err) {
    if (isExtensionError(err)) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new ExtensionError(
      "ERR_STALE_ELEMENT",
      `Element ${args.elementId} is detached or stale: ${msg}`,
    );
  }

  if (!objectId) {
    throw new ExtensionError(
      "ERR_STALE_ELEMENT",
      `Cannot resolve remote object for element ${args.elementId}`,
    );
  }

  try {
    await cdp.send(tabId, "DOM.setFileInputFiles", {
      files: args.filePaths,
      objectId,
    });
  } catch (err) {
    if (isExtensionError(err)) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (/no node|could not find node|stale|detached/i.test(msg)) {
      throw new ExtensionError("ERR_STALE_ELEMENT", msg);
    }
    if (/not a file input/i.test(msg)) {
      throw new ExtensionError("ERR_INVALID_PARAMS", msg);
    }
    throw new ExtensionError("ERR_UPLOAD_FAILED", msg);
  }

  return { ok: true, count: args.filePaths.length };
}
