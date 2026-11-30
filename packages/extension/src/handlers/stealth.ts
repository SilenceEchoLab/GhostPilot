/**
 * Zero-CDP Stealth Mode Handlers (Service Worker side).
 *
 * STRICT INVARIANT: This module MUST NEVER import CdpManager or call `chrome.debugger.*`.
 * All perception, coordinate resolution, and DOM diffing happen via the Content Script
 * in its ISOLATED world + standard `chrome.tabs` / `chrome.windows` APIs.
 */
import { emptyDiff } from "../action-diff";
import { isRestrictedUrl } from "../cdp-manager";
import type { StealthResolveOutput, StealthSnapshotOutput } from "../stealth/dom-perception";
import { ensureWindowVisibleAndFocused } from "./window-utils";
import {
  DATAPLANE_HOST,
  DATAPLANE_ROUTE_UPLOAD,
  DOM_STABILIZE_MAX_MS,
  DOM_STABILIZE_QUIET_MS,
  ExtensionError,
  HEADER_REQ_ID,
  HEADER_TOKEN,
  exceedsOffloadThreshold,
  type ActionDiff,
  type DOMDiff,
  type NativeDataPlaneConfig,
  type SnapshotArgs,
  type SnapshotResult,
  type StealthDiffArgs,
  type StealthResolveArgs,
  type StealthResolveResult,
  type UploadResponse,
} from "../types/protocol";

async function getValidatedTab(tabId: number): Promise<chrome.tabs.Tab> {
  let tab: chrome.tabs.Tab | undefined;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ExtensionError("ERR_NOT_FOUND", msg || `Tab ${tabId} not found`);
  }
  if (!tab) {
    throw new ExtensionError("ERR_NOT_FOUND", `Tab ${tabId} not found`);
  }
  const url = tab.pendingUrl || tab.url || "";
  if (isRestrictedUrl(url)) {
    throw new ExtensionError(
      "ERR_RESTRICTED_URL",
      `Cannot run stealth operation on restricted URL: ${url}`,
    );
  }
  return tab;
}

export async function handleStealthSnapshot(
  tabId: number,
  args: SnapshotArgs,
  dataplane: NativeDataPlaneConfig | null = null,
  reqId?: string,
): Promise<SnapshotResult> {
  if (args.som === true && args.includeScreenshot !== true) {
    throw new ExtensionError(
      "ERR_INVALID_PARAMS",
      "browser_snapshot som=true requires includeScreenshot=true",
    );
  }

  const tab = await getValidatedTab(tabId);

  let csResp: StealthSnapshotOutput | undefined;
  try {
    csResp = (await chrome.tabs.sendMessage(tabId, {
      type: "wb_stealth_snapshot",
      tabId,
      viewportOnly: args.viewportOnly !== false,
      sanitize: args.sanitize === true,
    })) as StealthSnapshotOutput | undefined;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ExtensionError(
      "ERR_INTERNAL",
      `Stealth content script unavailable on tab ${tabId}: ${msg}`,
    );
  }

  if (!csResp || typeof csResp.elements !== "string") {
    throw new ExtensionError(
      "ERR_INTERNAL",
      `Stealth snapshot returned invalid payload for tab ${tabId}`,
    );
  }

  const result: SnapshotResult = {
    url: csResp.url || tab.url || "",
    title: csResp.title || tab.title || "",
    elements: csResp.elements,
    elementMap: csResp.elementMap ?? [],
    network: [],
    mode: "stealth",
    ...(csResp.unreliableTextCount && csResp.unreliableTextCount > 0
      ? { unreliableTextCount: csResp.unreliableTextCount }
      : {}),
    ...(csResp.dataBoundaryNonce ? { dataBoundaryNonce: csResp.dataBoundaryNonce } : {}),
  };

  if (args.includeScreenshot) {
    try {
      await chrome.tabs.update(tabId, { active: true });
    } catch {
      // Best-effort tab activation before captureVisibleTab
    }
    await ensureWindowVisibleAndFocused(tab.windowId, true);
    const somItems = (csResp.elementMap ?? [])
      .filter((el) => el.box !== undefined)
      .map((el) => ({ id: el.id, box: el.box! }));

    if (args.som) {
      await chrome.tabs
        .sendMessage(tabId, { type: "wb_render_som", elements: somItems })
        .catch(() => {});
    }

    const capFormat = args.format === "jpeg" ? "jpeg" : "png";
    const capQuality =
      capFormat === "jpeg" && typeof args.quality === "number"
        ? Math.max(1, Math.min(100, Math.round(args.quality)))
        : undefined;

    let base64Data = "";
    try {
      const dataUrl = await captureVisibleTabImage(tab.windowId, capFormat, capQuality);
      base64Data = stripDataUrlPrefix(dataUrl);
    } finally {
      if (args.som) {
        await chrome.tabs.sendMessage(tabId, { type: "wb_remove_som" }).catch(() => {});
      }
    }

    const byteLen = new TextEncoder().encode(base64Data).byteLength;
    if (exceedsOffloadThreshold(byteLen)) {
      result.uploadId = await uploadStealthScreenshot(tabId, base64Data, dataplane, reqId);
    } else {
      result.screenshot = base64Data;
    }
  }

  return result;
}

export async function handleStealthResolve(
  tabId: number,
  args: StealthResolveArgs,
): Promise<StealthResolveResult> {
  const tab = await getValidatedTab(tabId);

  // Ensure target tab and its browser window are restored/focused before OS-level input
  if (args.focusTab !== false) {
    try {
      await chrome.tabs.update(tabId, { active: true });
    } catch {
      // Best-effort tab activation
    }
    await ensureWindowVisibleAndFocused(tab.windowId, true);
  }

  let csResp: StealthResolveOutput | undefined;
  try {
    csResp = (await chrome.tabs.sendMessage(tabId, {
      type: "wb_stealth_resolve",
      elementId: args.elementId,
      targetElementId: args.targetElementId,
      scrollIntoView: args.scrollIntoView ?? true,
      startDiff: args.startDiff ?? true,
    })) as StealthResolveOutput | undefined;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ExtensionError(
      "ERR_INTERNAL",
      `Stealth resolve failed on tab ${tabId}: ${msg}`,
    );
  }

  if (!csResp) {
    throw new ExtensionError(
      "ERR_INTERNAL",
      `Stealth resolve returned empty response for tab ${tabId}`,
    );
  }

  if (!csResp.ok) {
    throw new ExtensionError(
      csResp.errorCode ?? "ERR_STALE_ELEMENT",
      csResp.errorMessage ?? `Stealth element resolution failed on tab ${tabId}`,
    );
  }

  if (csResp.metrics.outerWidth <= 0 || csResp.metrics.outerHeight <= 0) {
    throw new ExtensionError(
      "ERR_INTERNAL",
      `Browser window for tab ${tabId} has invalid/minimized dimensions (${csResp.metrics.outerWidth}x${csResp.metrics.outerHeight}); cannot compute OS input coordinates`,
    );
  }

  const diffId = args.startDiff !== false ? `sdiff-${tabId}-${Date.now()}` : undefined;

  return {
    ...(csResp.rect ? { rect: csResp.rect } : {}),
    ...(csResp.targetRect ? { targetRect: csResp.targetRect } : {}),
    metrics: csResp.metrics,
    url: csResp.url || tab.url || "",
    ...(diffId ? { diffId } : {}),
  };
}

export async function handleStealthDiff(
  tabId: number,
  args: StealthDiffArgs,
  timeoutMs: number,
): Promise<ActionDiff> {
  const tabBefore = await getValidatedTab(tabId);
  const urlBefore = args.urlBefore ?? tabBefore.url ?? "";

  const effectiveMaxMs = Math.max(
    1,
    Math.min(args.maxMs ?? DOM_STABILIZE_MAX_MS, timeoutMs),
  );
  const effectiveQuietMs = Math.max(
    1,
    Math.min(args.quietMs ?? DOM_STABILIZE_QUIET_MS, effectiveMaxMs),
  );
  const scriptGuardMs = Math.min(timeoutMs, effectiveMaxMs + 350);
  const navBudgetMs = timeoutMs > 1_000 ? timeoutMs - 400 : timeoutMs;
  const deadline = Date.now() + navBudgetMs;

  let dom: DOMDiff = emptyDiff();
  let timedOut = false;
  let raceTimer: ReturnType<typeof setTimeout> | null = null;
  let timedOutByRace = false;

  try {
    const res = await Promise.race([
      chrome.tabs.sendMessage(tabId, {
        type: "wb_finish_diff",
        quietMs: effectiveQuietMs,
        maxMs: effectiveMaxMs,
      }) as Promise<{ dom?: DOMDiff; timedOut?: boolean }>,
      new Promise<never>((_, reject) => {
        raceTimer = setTimeout(() => {
          timedOutByRace = true;
          reject(new Error("stealth diff timeout"));
        }, scriptGuardMs);
      }),
    ]);

    if (res?.dom) {
      dom = res.dom;
      timedOut = Boolean(res.timedOut);
    }
  } catch {
    let liveTab: chrome.tabs.Tab | undefined;
    try {
      liveTab = await chrome.tabs.get(tabId);
    } catch {
      throw new ExtensionError(
        "ERR_NOT_FOUND",
        `Tab ${tabId} was closed during interaction`,
      );
    }

    if (liveTab) {
      const currentUrl = liveTab.url ?? "";
      const urlChanged = currentUrl !== "" && currentUrl !== urlBefore;
      if (liveTab.status === "complete" && urlChanged) {
        dom = { ...emptyDiff(), mutated: true, summary: "navigated" };
        timedOut = false;
      } else if (liveTab.status === "loading" || urlChanged) {
        const remainingMs = Math.max(1, deadline - Date.now());
        const completed = await waitForTabComplete(tabId, remainingMs);
        dom = {
          ...emptyDiff(),
          mutated: true,
          summary: completed ? "navigated" : "timeout",
        };
        timedOut = !completed;
      } else if (timedOutByRace) {
        dom = { ...emptyDiff(), summary: "timeout" };
        timedOut = true;
      }
    }
  } finally {
    if (raceTimer) {
      clearTimeout(raceTimer);
    }
  }

  let urlAfter = urlBefore;
  try {
    const afterTab = await chrome.tabs.get(tabId);
    urlAfter = afterTab.url ?? urlBefore;
  } catch {
    // keep urlBefore if tab closed
  }

  return {
    dom,
    network: [],
    urlBefore,
    urlAfter,
    urlChanged: urlBefore !== urlAfter,
    stabilized: !timedOut,
    timedOut,
  };
}

export async function handleStealthSelectOption(
  tabId: number,
  args: { elementId?: number; value?: string; text?: string },
): Promise<{ ok: true }> {
  await getValidatedTab(tabId);
  if (typeof args.elementId !== "number") {
    throw new ExtensionError("ERR_INVALID_PARAMS", "stealth_select_option requires numeric elementId");
  }
  const desired = args.value ?? args.text ?? "";
  let resp: { ok?: boolean; errorCode?: string; errorMessage?: string } | undefined;
  try {
    resp = (await chrome.tabs.sendMessage(tabId, {
      type: "wb_stealth_select_option",
      elementId: args.elementId,
      desired,
    })) as { ok?: boolean; errorCode?: string; errorMessage?: string } | undefined;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ExtensionError("ERR_INTERNAL", `Stealth select_option failed on tab ${tabId}: ${msg}`);
  }
  if (!resp?.ok) {
    throw new ExtensionError(
      (resp?.errorCode as ExtensionError["code"]) ?? "ERR_STALE_ELEMENT",
      resp?.errorMessage ?? "Stealth select_option failed",
    );
  }
  return { ok: true };
}

function captureVisibleTabImage(
  windowId?: number,
  format: "png" | "jpeg" = "png",
  quality?: number,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (typeof chrome === "undefined" || typeof chrome.tabs?.captureVisibleTab !== "function") {
      reject(new ExtensionError("ERR_INTERNAL", "chrome.tabs.captureVisibleTab is unavailable"));
      return;
    }

    const opts: { format: "png" | "jpeg"; quality?: number } = {
      format,
      ...(quality !== undefined ? { quality } : {}),
    };

    let settled = false;
    const done = (err: unknown, dataUrl?: string) => {
      if (settled) return;
      settled = true;
      if (err) {
        reject(err);
      } else {
        resolve(dataUrl ?? "");
      }
    };

    try {
      const maybePromise = (
        windowId !== undefined
          ? chrome.tabs.captureVisibleTab(windowId, opts, (url: string) => {
              if (chrome.runtime?.lastError) {
                done(new Error(chrome.runtime.lastError.message ?? "captureVisibleTab failed"));
              } else {
                done(null, url);
              }
            })
          : chrome.tabs.captureVisibleTab(opts, (url: string) => {
              if (chrome.runtime?.lastError) {
                done(new Error(chrome.runtime.lastError.message ?? "captureVisibleTab failed"));
              } else {
                done(null, url);
              }
            })
      ) as unknown;

      if (
        maybePromise !== null &&
        typeof maybePromise === "object" &&
        typeof (maybePromise as Promise<string>).then === "function"
      ) {
        (maybePromise as Promise<string>).then(
          (url) => done(null, url),
          (err) => done(err),
        );
      }
    } catch (err) {
      done(err);
    }
  });
}

function stripDataUrlPrefix(dataUrl: string): string {
  const idx = dataUrl.indexOf("base64,");
  if (idx >= 0) {
    return dataUrl.slice(idx + "base64,".length);
  }
  return dataUrl;
}

function waitForTabComplete(tabId: number, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (typeof chrome !== "undefined") {
        chrome.tabs?.onUpdated?.removeListener(onUpdated);
      }
    };

    const finish = (completed: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(completed);
    };

    const onUpdated = (
      updatedTabId: number,
      changeInfo: chrome.tabs.OnUpdatedInfo,
    ) => {
      if (updatedTabId === tabId && changeInfo.status === "complete") {
        finish(true);
      }
    };

    if (typeof chrome !== "undefined" && chrome.tabs?.onUpdated) {
      chrome.tabs.onUpdated.addListener(onUpdated);
    }

    timer = setTimeout(() => finish(false), timeoutMs);
  });
}

async function uploadStealthScreenshot(
  tabId: number,
  base64Data: string,
  dataplane: NativeDataPlaneConfig | null,
  reqId?: string,
): Promise<string> {
  if (!dataplane) {
    throw new ExtensionError(
      "ERR_UPLOAD_FAILED",
      "Screenshot exceeds 512KB offload threshold but data plane is not configured",
    );
  }

  const uploadReqId = reqId || `stealth-snap-${tabId}-${Date.now()}`;
  const url = `http://${DATAPLANE_HOST}:${dataplane.port}${DATAPLANE_ROUTE_UPLOAD}`;

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${dataplane.token}`,
        [HEADER_TOKEN]: dataplane.token,
        [HEADER_REQ_ID]: uploadReqId,
      },
      body: JSON.stringify({ reqId: uploadReqId, data: base64Data }),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ExtensionError("ERR_UPLOAD_FAILED", `Data plane upload failed: ${msg}`);
  }

  if (!response.ok) {
    throw new ExtensionError(
      "ERR_UPLOAD_FAILED",
      `Data plane upload failed with HTTP ${response.status}`,
    );
  }

  let body: Partial<UploadResponse>;
  try {
    body = (await response.json()) as Partial<UploadResponse>;
  } catch {
    throw new ExtensionError(
      "ERR_UPLOAD_FAILED",
      "Data plane upload returned invalid JSON",
    );
  }

  if (!body?.ok || typeof body.uploadId !== "string" || body.uploadId.length === 0) {
    throw new ExtensionError(
      "ERR_UPLOAD_FAILED",
      "Data plane upload response missing uploadId",
    );
  }

  return body.uploadId;
}
