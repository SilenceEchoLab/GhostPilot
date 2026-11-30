import type { CdpManager } from "../cdp-manager";
import { elementRegistry, type ElementRegistry, type ElementTarget } from "../element-registry";
import type { NetworkMonitor } from "../network-monitor";
import type { TransientEventBuffer } from "../transient-events";
import {
  ExtensionError,
  MAX_BATCH_ACTIONS,
  isExtensionError,
  type InteractArgs,
  type InteractOp,
  type InteractResult,
  type InteractStep,
  type NativeDataPlaneConfig,
  type Point,
} from "../types/protocol";
import { startActionDiff, waitForActionDiff } from "../action-diff";
import { boxFromQuad, handleSnapshot } from "./snapshot";
import { handleWaitFor } from "./wait";
import { ensureWindowVisibleAndFocused } from "./window-utils";

const VALID_OPS = new Set<InteractOp>([
  "click",
  "double_click",
  "right_click",
  "hover",
  "type",
  "clear_and_type",
  "select_option",
  "scroll",
  "scroll_into_view",
  "drag",
  "press_key",
  "handle_dialog",
  "wait_ms",
  "wait_for",
]);

export interface InteractHandlerOptions {
  transientBuffer?: TransientEventBuffer;
  dataplane?: NativeDataPlaneConfig | null;
  reqId?: string;
  isCanceled?: () => boolean;
}

export async function handleInteract(
  tabId: number,
  args: InteractArgs,
  cdp: CdpManager,
  network: NetworkMonitor,
  timeoutMs: number,
  registry: ElementRegistry = elementRegistry,
  options: InteractHandlerOptions = {},
): Promise<InteractResult> {
  if (!args) {
    throw new ExtensionError("ERR_INVALID_PARAMS", "browser_interact requires args");
  }

  if (
    args.timeoutMs !== undefined &&
    (typeof args.timeoutMs !== "number" || !Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0)
  ) {
    throw new ExtensionError(
      "ERR_INVALID_PARAMS",
      `Invalid timeoutMs: ${String(args.timeoutMs)}`,
    );
  }

  // Validate snapshotId optimistic lock if explicitly supplied
  if (args.snapshotId && !registry.hasSnapshot(tabId, args.snapshotId)) {
    throw new ExtensionError(
      "ERR_STALE_ELEMENT",
      `Snapshot '${args.snapshotId}' has expired or does not exist for tab ${tabId}`,
      { details: { snapshotId: args.snapshotId, tabId } },
    );
  }

  // Normalize either single op or batch actions[1..10] into a unified step list
  const isBatch = Array.isArray(args.actions) && args.actions.length > 0;
  let steps: InteractStep[];
  if (isBatch) {
    if (args.actions!.length > MAX_BATCH_ACTIONS) {
      throw new ExtensionError(
        "ERR_INVALID_PARAMS",
        `browser_interact actions exceeds max batch size (${MAX_BATCH_ACTIONS})`,
      );
    }
    steps = args.actions!;
  } else {
    if (typeof args.op !== "string" || !VALID_OPS.has(args.op)) {
      throw new ExtensionError(
        "ERR_INVALID_PARAMS",
        `Unsupported interact op: ${String((args as { op?: unknown })?.op)}`,
      );
    }
    steps = [
      {
        op: args.op,
        elementId: args.elementId,
        point: args.point,
        text: args.text,
        value: args.value,
        key: args.key,
        modifiers: args.modifiers,
        deltaX: args.deltaX,
        deltaY: args.deltaY,
        targetElementId: args.targetElementId,
        targetPoint: args.targetPoint,
        accept: args.accept,
        promptText: args.promptText,
        durationMs: args.durationMs,
      },
    ];
  }

  // Validate all steps up front before touching the page
  for (let i = 0; i < steps.length; i++) {
    validateStep(steps[i], i, isBatch);
  }

  await cdp.attach(tabId);
  await network.enableForTab(tabId);

  const tabBefore = await chrome.tabs.get(tabId);
  await ensureWindowVisibleAndFocused(tabBefore.windowId, false);
  const urlBefore = tabBefore.url ?? "";
  const netWatermark = network.getWatermark(tabId);

  // For single-step interactions, resolve coordinates before arming observer (fail fast)
  let preResolvedSingle: { primary: Point | null; dragTarget: Point | null; target?: ElementTarget } | null = null;
  if (!isBatch) {
    preResolvedSingle = await resolveStepTargets(
      tabId,
      steps[0],
      args.snapshotId,
      cdp,
      registry,
    );
  }

  // Arm pre-action MutationObserver & focus tracker before executing CDP input
  await startActionDiff(tabId);

  let completedCount = 0;
  for (let i = 0; i < steps.length; i++) {
    if (options.isCanceled?.()) {
      throw new ExtensionError(
        "ERR_CANCELED",
        `Interaction canceled at step ${i}/${steps.length}`,
        { details: { completedCount, failedIndex: i } },
      );
    }

    const step = steps[i];
    try {
      const resolved =
        i === 0 && preResolvedSingle
          ? preResolvedSingle
          : await resolveStepTargets(tabId, step, args.snapshotId, cdp, registry);

      await executeSingleStep(tabId, step, resolved.primary, resolved.dragTarget, resolved.target, cdp, options.transientBuffer);
      completedCount++;

      // Brief natural pacing pause between batch steps (40ms)
      if (isBatch && i < steps.length - 1 && step.op !== "wait_ms") {
        await sleepMs(40);
      }
    } catch (err) {
      if (!isBatch) {
        throw err;
      }
      const code = isExtensionError(err) ? err.code : "ERR_INTERNAL";
      const msg = err instanceof Error ? err.message : String(err);
      throw new ExtensionError(
        code,
        `Batch failed at step ${i} (${step.op}): ${msg}`,
        {
          details: {
            completedCount,
            failedIndex: i,
            failedOp: step.op,
          },
        },
      );
    }
  }

  const stability = await waitForActionDiff(tabId, urlBefore, timeoutMs);
  const urlAfter = (await chrome.tabs.get(tabId)).url ?? "";
  const newNetwork = network.getEntriesSince(tabId, netWatermark);
  const transientEvents = options.transientBuffer?.drain(tabId) ?? [];

  const urlChanged = urlBefore !== urlAfter;
  const hasObservableEffect =
    stability.dom.mutated ||
    urlChanged ||
    newNetwork.length > 0 ||
    Boolean(stability.focusChanged) ||
    transientEvents.length > 0 ||
    steps.some((s) => s.op === "type" || s.op === "clear_and_type" || s.op === "select_option" || s.op === "handle_dialog");

  let refreshedSnapshot;
  if (args.returnSnapshot) {
    refreshedSnapshot = await handleSnapshot(
      tabId,
      { tabId, mode: "turbo" },
      cdp,
      network,
      options.dataplane ?? null,
      options.reqId,
      registry,
      options.transientBuffer,
    );
  }

  return {
    ok: true,
    op: isBatch ? "batch" : steps[0].op,
    mode: "turbo",
    ...(isBatch ? { completedCount, totalActions: steps.length } : {}),
    diff: {
      dom: stability.dom,
      network: newNetwork.map((e) => ({
        requestId: e.requestId,
        method: e.method,
        url: e.url,
        status: e.status,
        durationMs: e.durationMs,
      })),
      urlBefore,
      urlAfter,
      urlChanged,
      stabilized: !stability.timedOut,
      timedOut: stability.timedOut,
      ...(stability.focusChanged ? { focusChanged: true } : {}),
      ...(stability.activeElement ? { activeElement: stability.activeElement } : {}),
      ...(stability.actualValue !== undefined ? { actualValue: stability.actualValue } : {}),
      effect: hasObservableEffect ? "changed" : "no_observable_change",
      ...(transientEvents.length > 0 ? { eventsSinceLastStep: transientEvents } : {}),
    },
    ...(refreshedSnapshot ? { snapshot: refreshedSnapshot } : {}),
  };
}

function validateStep(step: InteractStep, index: number, isBatch: boolean): void {
  const prefix = isBatch ? `actions[${index}] ` : "browser_interact ";
  if (!step || typeof step.op !== "string" || !VALID_OPS.has(step.op)) {
    throw new ExtensionError(
      "ERR_INVALID_PARAMS",
      `Unsupported interact op: ${String((step as { op?: unknown })?.op)}`,
    );
  }

  if (step.point !== undefined && step.elementId !== undefined) {
    throw new ExtensionError(
      "ERR_INVALID_PARAMS",
      `${prefix}accepts either elementId or point, not both`,
    );
  }

  if (step.targetPoint !== undefined && step.targetElementId !== undefined) {
    throw new ExtensionError(
      "ERR_INVALID_PARAMS",
      `${prefix}drag accepts either targetElementId or targetPoint, not both`,
    );
  }

  if ((step.op === "type" || step.op === "clear_and_type") && typeof step.text !== "string") {
    throw new ExtensionError(
      "ERR_INVALID_PARAMS",
      `${prefix}${step.op} requires text string`,
    );
  }

  if (step.op === "press_key" && (typeof step.key !== "string" || step.key.length === 0)) {
    throw new ExtensionError(
      "ERR_INVALID_PARAMS",
      `${prefix}press_key requires non-empty key string`,
    );
  }

  if (step.op === "select_option" && typeof step.value !== "string" && typeof step.text !== "string") {
    throw new ExtensionError(
      "ERR_INVALID_PARAMS",
      `${prefix}select_option requires value or text`,
    );
  }
}

async function resolveStepTargets(
  tabId: number,
  step: InteractStep,
  snapshotId: string | undefined,
  cdp: CdpManager,
  registry: ElementRegistry,
): Promise<{ primary: Point | null; dragTarget: Point | null; target?: ElementTarget }> {
  let primary: Point | null = null;
  let dragTarget: Point | null = null;
  const target =
    step.elementId !== undefined
      ? registry.getElement(tabId, step.elementId, snapshotId)
      : undefined;

  switch (step.op) {
    case "click":
    case "double_click":
    case "right_click":
    case "hover":
      primary = await resolveRequiredPoint(
        tabId,
        step.point,
        step.elementId,
        snapshotId,
        cdp,
        registry,
        step.op,
      );
      break;
    case "type":
    case "clear_and_type":
      if (step.point !== undefined || step.elementId !== undefined) {
        primary = await resolveRequiredPoint(
          tabId,
          step.point,
          step.elementId,
          snapshotId,
          cdp,
          registry,
          step.op,
        );
      }
      break;
    case "select_option":
      if (step.elementId === undefined) {
        throw new ExtensionError(
          "ERR_INVALID_PARAMS",
          "select_option requires elementId",
        );
      }
      primary = await resolveRequiredPoint(
        tabId,
        undefined,
        step.elementId,
        snapshotId,
        cdp,
        registry,
        "select_option",
      );
      break;
    case "scroll":
      if (step.point !== undefined || step.elementId !== undefined) {
        primary = await resolveRequiredPoint(
          tabId,
          step.point,
          step.elementId,
          snapshotId,
          cdp,
          registry,
          "scroll",
        );
      } else {
        primary = { x: 100, y: 100 };
      }
      break;
    case "drag":
      primary = await resolveRequiredPoint(
        tabId,
        step.point,
        step.elementId,
        snapshotId,
        cdp,
        registry,
        "drag source",
      );
      dragTarget = await resolveRequiredPoint(
        tabId,
        step.targetPoint,
        step.targetElementId,
        snapshotId,
        cdp,
        registry,
        "drag target",
      );
      break;
    case "scroll_into_view":
      if (step.elementId === undefined) {
        throw new ExtensionError(
          "ERR_INVALID_PARAMS",
          "scroll_into_view requires elementId",
        );
      }
      if (!target) {
        throw new ExtensionError(
          "ERR_STALE_ELEMENT",
          `Element ${step.elementId} not found or stale for scroll_into_view`,
        );
      }
      break;
    case "press_key":
    case "handle_dialog":
    case "wait_ms":
    case "wait_for":
      break;
  }

  return { primary, dragTarget, target };
}

async function executeSingleStep(
  tabId: number,
  step: InteractStep,
  primaryPoint: Point | null,
  dragTargetPoint: Point | null,
  target: ElementTarget | undefined,
  cdp: CdpManager,
  transientBuffer?: TransientEventBuffer,
): Promise<void> {
  const modifiers = computeModifierBitmask(step.modifiers);

  switch (step.op) {
    case "click": {
      const { x, y } = primaryPoint!;
      await dispatchMouseClick(tabId, cdp, x, y, "left", 1, modifiers);
      break;
    }
    case "double_click": {
      const { x, y } = primaryPoint!;
      await dispatchMouseClick(tabId, cdp, x, y, "left", 1, modifiers);
      await dispatchMouseClick(tabId, cdp, x, y, "left", 2, modifiers);
      break;
    }
    case "right_click": {
      const { x, y } = primaryPoint!;
      await dispatchMouseClick(tabId, cdp, x, y, "right", 1, modifiers);
      break;
    }
    case "hover": {
      const { x, y } = primaryPoint!;
      await cdp.send(tabId, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x,
        y,
        ...(modifiers ? { modifiers } : {}),
      });
      break;
    }
    case "type": {
      if (primaryPoint) {
        await dispatchMouseClick(tabId, cdp, primaryPoint.x, primaryPoint.y, "left", 1, modifiers);
      }
      await typeTextViaCdp(tabId, cdp, step.text ?? "", modifiers);
      break;
    }
    case "clear_and_type": {
      if (primaryPoint) {
        await dispatchMouseClick(tabId, cdp, primaryPoint.x, primaryPoint.y, "left", 1, modifiers);
      }
      // Select all via Ctrl+A then Backspace
      await dispatchKeyCombo(tabId, cdp, "a", 2);
      await dispatchKeyCombo(tabId, cdp, "Backspace", 0);
      if (step.text) {
        await cdp.send(tabId, "Input.insertText", { text: step.text });
      }
      break;
    }
    case "select_option": {
      if (!target) {
        throw new ExtensionError("ERR_STALE_ELEMENT", "select_option target element not found");
      }
      await cdp.ensureRuntimeEnabled(tabId);
      const resolved = await cdp.send<{ object?: { objectId?: string } }>(
        tabId,
        "DOM.resolveNode",
        { backendNodeId: target.backendNodeId },
      );
      const objectId = resolved?.object?.objectId;
      if (!objectId) {
        throw new ExtensionError("ERR_STALE_ELEMENT", "Cannot resolve <select> remote object");
      }
      const desired = step.value ?? step.text ?? "";
      const res = await cdp.send<{ result?: { value?: boolean } }>(
        tabId,
        "Runtime.callFunctionOn",
        {
          objectId,
          returnByValue: true,
          functionDeclaration: `function(desired) {
            if (this.tagName !== 'SELECT') return false;
            const opts = Array.from(this.options || []);
            const match = opts.find(o => o.value === desired || (o.textContent || '').trim() === desired);
            if (!match) return false;
            this.value = match.value;
            this.dispatchEvent(new Event('input', { bubbles: true }));
            this.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          }`,
          arguments: [{ value: desired }],
        },
      );
      if (res?.result?.value === false) {
        throw new ExtensionError("ERR_NOT_FOUND", `Option "${desired}" not found in <select>`);
      }
      break;
    }
    case "scroll": {
      const { x, y } = primaryPoint!;
      await cdp.send(tabId, "Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x,
        y,
        deltaX: step.deltaX ?? 0,
        deltaY: step.deltaY ?? 300,
        ...(modifiers ? { modifiers } : {}),
      });
      break;
    }
    case "scroll_into_view": {
      if (!target) {
        throw new ExtensionError("ERR_STALE_ELEMENT", "scroll_into_view target element not found");
      }
      const sendCmd = <T>(method: string, params: object): Promise<T> =>
        target.sessionId
          ? cdp.sendToSession<T>(tabId, target.sessionId, method, params)
          : cdp.send<T>(tabId, method, params);
      try {
        await sendCmd("DOM.scrollIntoViewIfNeeded", {
          backendNodeId: target.backendNodeId,
        });
      } catch {
        await cdp.ensureRuntimeEnabled(tabId);
        const resolved = await sendCmd<{ object?: { objectId?: string } }>(
          "DOM.resolveNode",
          { backendNodeId: target.backendNodeId },
        );
        if (!resolved?.object?.objectId) {
          throw new ExtensionError("ERR_STALE_ELEMENT", "Cannot resolve element for scroll_into_view");
        }
        await sendCmd("Runtime.callFunctionOn", {
          objectId: resolved.object.objectId,
          functionDeclaration:
            "function() { this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); }",
        });
      }
      break;
    }
    case "press_key": {
      await dispatchKeyCombo(tabId, cdp, step.key!, modifiers);
      break;
    }
    case "drag": {
      const from = primaryPoint!;
      const to = dragTargetPoint!;
      await cdp.send(tabId, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: from.x,
        y: from.y,
        button: "left",
        clickCount: 1,
        ...(modifiers ? { modifiers } : {}),
      });
      // Smooth multi-frame interpolation (10 steps) ending exactly at `to`
      const interpSteps = 10;
      for (let s = 1; s <= interpSteps; s++) {
        const t = s / interpSteps;
        const ix = s === interpSteps ? to.x : Math.round((from.x + (to.x - from.x) * t) * 100) / 100;
        const iy = s === interpSteps ? to.y : Math.round((from.y + (to.y - from.y) * t) * 100) / 100;
        await cdp.send(tabId, "Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: ix,
          y: iy,
          buttons: 1,
          ...(modifiers ? { modifiers } : {}),
        });
      }
      await cdp.send(tabId, "Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: to.x,
        y: to.y,
        button: "left",
        clickCount: 1,
        ...(modifiers ? { modifiers } : {}),
      });
      break;
    }
    case "handle_dialog": {
      await cdp.send(tabId, "Page.handleJavaScriptDialog", {
        accept: step.accept !== false,
        ...(step.promptText !== undefined ? { promptText: step.promptText } : {}),
      });
      transientBuffer?.clearPendingDialog(tabId);
      break;
    }
    case "wait_ms": {
      const dur = Math.max(0, Math.min(step.durationMs ?? 500, 5000));
      if (dur > 0) {
        await sleepMs(dur);
      }
      break;
    }
    case "wait_for": {
      await handleWaitFor(tabId, {
        elementId: step.elementId,
        selector: step.selector,
        waitText: step.waitText,
        waitState: step.waitState,
        urlContains: step.urlContains,
        timeoutMs: step.durationMs,
      });
      break;
    }
  }
}

async function dispatchMouseClick(
  tabId: number,
  cdp: CdpManager,
  x: number,
  y: number,
  button: "left" | "right",
  clickCount: number,
  modifiers: number,
): Promise<void> {
  await cdp.send(tabId, "Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button,
    clickCount,
    ...(modifiers ? { modifiers } : {}),
  });
  await cdp.send(tabId, "Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button,
    clickCount,
    ...(modifiers ? { modifiers } : {}),
  });
}

async function dispatchKeyCombo(
  tabId: number,
  cdp: CdpManager,
  key: string,
  modifiers: number,
): Promise<void> {
  const keyMeta = resolveKeyMeta(key);
  await cdp.send(tabId, "Input.dispatchKeyEvent", {
    type: "keyDown",
    key: keyMeta.key,
    ...(keyMeta.code ? { code: keyMeta.code } : {}),
    ...(keyMeta.keyCode ? { windowsVirtualKeyCode: keyMeta.keyCode, nativeVirtualKeyCode: keyMeta.keyCode } : {}),
    ...(keyMeta.text ? { text: keyMeta.text, unmodifiedText: keyMeta.text } : {}),
    ...(modifiers ? { modifiers } : {}),
  });
  await cdp.send(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp",
    key: keyMeta.key,
    ...(keyMeta.code ? { code: keyMeta.code } : {}),
    ...(keyMeta.keyCode ? { windowsVirtualKeyCode: keyMeta.keyCode, nativeVirtualKeyCode: keyMeta.keyCode } : {}),
    ...(modifiers ? { modifiers } : {}),
  });
}

/**
 * Inputs text via CDP: coalesces contiguous non-ASCII (CJK/emoji/rich text) runs
 * into a single Input.insertText call (IME commit) for high speed and rich-editor
 * compatibility, while preserving per-char dispatchKeyEvent when ASCII modifiers apply.
 */
async function typeTextViaCdp(
  tabId: number,
  cdp: CdpManager,
  text: string,
  modifiers: number,
): Promise<void> {
  if (!text) return;

  // Fast-path: pure non-ASCII or long text without modifiers -> single Input.insertText commit
  if (!modifiers && text.length > 16) {
    await cdp.send(tabId, "Input.insertText", { text });
    return;
  }

  let nonAsciiBuf = "";
  const flushNonAscii = async () => {
    if (nonAsciiBuf.length > 0) {
      await cdp.send(tabId, "Input.insertText", { text: nonAsciiBuf });
      nonAsciiBuf = "";
    }
  };

  for (const char of text) {
    const cp = char.codePointAt(0) ?? 0;
    if (cp > 127) {
      nonAsciiBuf += char;
    } else {
      await flushNonAscii();
      await cdp.send(tabId, "Input.dispatchKeyEvent", {
        type: "char",
        text: char,
        ...(modifiers ? { modifiers } : {}),
      });
    }
  }
  await flushNonAscii();
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function resolveRequiredPoint(
  tabId: number,
  point: Point | undefined,
  elementId: number | undefined,
  snapshotId: string | undefined,
  cdp: CdpManager,
  registry: ElementRegistry,
  label: string,
): Promise<Point> {
  if (point !== undefined) {
    if (
      typeof point.x !== "number" ||
      typeof point.y !== "number" ||
      !Number.isFinite(point.x) ||
      !Number.isFinite(point.y)
    ) {
      throw new ExtensionError(
        "ERR_INVALID_PARAMS",
        `Invalid point coordinates for ${label}`,
      );
    }
    return point;
  }

  if (elementId !== undefined) {
    return resolveElementPoint(tabId, elementId, cdp, registry, snapshotId);
  }

  throw new ExtensionError(
    "ERR_INVALID_PARAMS",
    `interact ${label} requires elementId or point`,
  );
}

export async function resolveElementPoint(
  tabId: number,
  elementId: number,
  cdp: CdpManager,
  registry: ElementRegistry = elementRegistry,
  snapshotId?: string,
): Promise<Point> {
  const target = registry.getElement(tabId, elementId, snapshotId);
  if (!target) {
    throw new ExtensionError(
      "ERR_STALE_ELEMENT",
      `Element ${elementId} not found in snapshot registry for tab ${tabId}`,
    );
  }

  const box = await resolveLiveBox(tabId, target.backendNodeId, elementId, cdp, target.sessionId);
  return {
    x: box.x + box.width / 2,
    y: box.y + box.height / 2,
  };
}

async function resolveLiveBox(
  tabId: number,
  backendNodeId: number,
  elementId: number,
  cdp: CdpManager,
  sessionId?: string,
) {
  let lastErr: unknown = null;
  const sendCmd = <T>(method: string, params: object): Promise<T> =>
    sessionId
      ? cdp.sendToSession<T>(tabId, sessionId, method, params)
      : cdp.send<T>(tabId, method, params);

  try {
    const res = await sendCmd<{
      model?: { border?: number[]; content?: number[] };
    }>("DOM.getBoxModel", { backendNodeId });
    const box = boxFromQuad(res?.model?.border ?? res?.model?.content);
    if (box && box.width > 0 && box.height > 0) {
      return box;
    }
  } catch (err) {
    if (isExtensionError(err)) throw err;
    lastErr = err;
  }

  try {
    const quadsRes = await sendCmd<{ quads?: number[][] }>(
      "DOM.getContentQuads",
      { backendNodeId },
    );
    const box = boxFromQuad(quadsRes?.quads?.[0]);
    if (box && box.width > 0 && box.height > 0) {
      return box;
    }
  } catch (err) {
    if (isExtensionError(err)) throw err;
    lastErr = err;
  }

  const detail = lastErr instanceof Error ? `: ${lastErr.message}` : "";
  throw new ExtensionError(
    "ERR_STALE_ELEMENT",
    `Element ${elementId} is detached or has no visible bounding box${detail}`,
  );
}

export function computeModifierBitmask(modifiers?: string[]): number {
  if (!Array.isArray(modifiers) || modifiers.length === 0) return 0;
  let mask = 0;
  for (const mod of modifiers) {
    switch (mod.toLowerCase()) {
      case "alt":
        mask |= 1;
        break;
      case "ctrl":
      case "control":
        mask |= 2;
        break;
      case "meta":
      case "command":
      case "cmd":
        mask |= 4;
        break;
      case "shift":
        mask |= 8;
        break;
    }
  }
  return mask;
}

interface KeyMeta {
  key: string;
  code?: string;
  keyCode?: number;
  text?: string;
}

const KEY_TABLE: Record<string, KeyMeta> = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  " ": { key: " ", code: "Space", keyCode: 32, text: " " },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};

function resolveKeyMeta(key: string): KeyMeta {
  const known = KEY_TABLE[key];
  if (known) return known;
  if (key.length === 1) {
    const upper = key.toUpperCase();
    const code =
      upper >= "A" && upper <= "Z"
        ? `Key${upper}`
        : upper >= "0" && upper <= "9"
          ? `Digit${upper}`
          : undefined;
    return {
      key,
      ...(code ? { code } : {}),
      keyCode: upper.charCodeAt(0),
      text: key,
    };
  }
  return { key };
}
