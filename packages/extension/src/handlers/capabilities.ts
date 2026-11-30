/**
 * Extension Capabilities & Browser Boundary Diagnostics (`browser://capabilities`).
 */
import { RESTRICTED_URL_PREFIXES } from "../cdp-manager";
import type { CapabilitiesResult } from "../types/protocol";

function queryExtensionFlag(
  fn: ((cb: (allowed: boolean) => void) => void) | undefined,
): Promise<boolean> {
  if (typeof fn !== "function") return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    try {
      const maybePromise = fn((allowed) => resolve(Boolean(allowed))) as unknown;
      if (
        maybePromise !== null &&
        typeof maybePromise === "object" &&
        typeof (maybePromise as Promise<boolean>).then === "function"
      ) {
        (maybePromise as Promise<boolean>).then(
          (v) => resolve(Boolean(v)),
          () => resolve(false),
        );
      }
    } catch {
      resolve(false);
    }
  });
}

export async function handleCapabilities(): Promise<CapabilitiesResult> {
  const manifest = chrome.runtime?.getManifest?.();
  const [incognitoAllowed, fileSchemeAllowed, perms] = await Promise.all([
    queryExtensionFlag(chrome.extension?.isAllowedIncognitoAccess),
    queryExtensionFlag(chrome.extension?.isAllowedFileSchemeAccess),
    chrome.permissions?.getAll?.().catch(() => undefined),
  ]);

  const warnings: string[] = [];
  if (!incognitoAllowed) {
    warnings.push("Incognito access disabled: enable 'Allow in Incognito' in chrome://extensions.");
  }
  if (!fileSchemeAllowed) {
    warnings.push("file:// access disabled: enable 'Allow access to file URLs' in chrome://extensions.");
  }

  return {
    extensionId: chrome.runtime?.id ?? "",
    version: manifest?.version ?? "0.0.0",
    incognitoAllowed,
    fileSchemeAllowed,
    permissions: perms?.permissions ?? (manifest?.permissions ?? []),
    hostPermissions: perms?.origins ?? (manifest?.host_permissions ?? []),
    chromeRestrictedPrefixes: RESTRICTED_URL_PREFIXES,
    warnings,
  };
}
