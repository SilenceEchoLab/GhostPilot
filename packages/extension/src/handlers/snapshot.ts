import type { CdpManager } from "../cdp-manager";
import type { SomOverlayItem } from "../content-script";
import { elementRegistry, nextSnapshotId, type ElementRegistry, type ElementTarget } from "../element-registry";
import type { NetworkMonitor } from "../network-monitor";
import {
  detectObfuscatedText,
  generateBoundaryNonce,
  isInvisibleInjectionStyle,
  redactUrl,
  sanitizePageText,
} from "../perception/sanitizer";
import type { TransientEventBuffer } from "../transient-events";
import { handleStealthSnapshot } from "./stealth";
import { ensureWindowVisibleAndFocused } from "./window-utils";
import {
  DATAPLANE_HOST,
  DATAPLANE_ROUTE_UPLOAD,
  ExtensionError,
  HEADER_REQ_ID,
  HEADER_TOKEN,
  exceedsOffloadThreshold,
  type BoundingBox,
  type NativeDataPlaneConfig,
  type ScrollableAxes,
  type SnapshotArgs,
  type SnapshotElement,
  type SnapshotResult,
  type UploadResponse,
} from "../types/protocol";

interface AXProperty {
  name?: string;
  value?: { type?: string; value?: unknown };
}

interface AXNode {
  nodeId: number | string;
  parentId?: number | string;
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: string };
  description?: { value?: string };
  ignored?: boolean;
  hidden?: boolean;
  properties?: AXProperty[];
  backendDOMNodeId?: number;
  frameId?: string;
  sessionId?: string;
  childIds?: Array<number | string>;
}

interface FrameTreeNode {
  frame?: { id?: string; parentId?: string; url?: string; name?: string };
  childFrames?: FrameTreeNode[];
}

interface LayoutMetricsResult {
  layoutViewport?: { clientWidth?: number; clientHeight?: number };
  visualViewport?: { clientWidth?: number; clientHeight?: number };
  cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
  cssVisualViewport?: { clientWidth?: number; clientHeight?: number };
}

interface DomSnapshotStyleInfo {
  box: BoundingBox;
  paintOrder: number;
  pointerEvents?: string;
  overflowX?: string;
  overflowY?: string;
  visibility?: string;
  opacity?: string;
  color?: string;
  backgroundColor?: string;
  fontSize?: string;
  fontFamily?: string;
}

interface DomSnapshotIndex {
  byBackendId: Map<number, DomSnapshotStyleInfo>;
  occluders: Array<{ box: BoundingBox; paintOrder: number; backendNodeId: number }>;
}

const SNAPSHOT_COMPUTED_STYLES = [
  "pointer-events",
  "overflow-x",
  "overflow-y",
  "visibility",
  "opacity",
  "color",
  "background-color",
  "font-size",
  "font-family",
] as const;

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "option",
  "spinbutton",
  "slider",
  "treeitem",
  "gridcell",
]);

const SKIPPED_ROLES = new Set([
  "",
  "generic",
  "none",
  "InlineTextBox",
  "RootWebArea",
]);

export async function handleSnapshot(
  tabId: number,
  args: SnapshotArgs,
  cdp: CdpManager,
  network: NetworkMonitor,
  dataplane: NativeDataPlaneConfig | null = null,
  reqId?: string,
  registry: ElementRegistry = elementRegistry,
  transientBuffer?: TransientEventBuffer,
): Promise<SnapshotResult> {
  // Phase 2 Stealth Mode: zero-CDP isolated-world DOM snapshot (NEVER attaches chrome.debugger)
  if (args.mode === "stealth") {
    return handleStealthSnapshot(tabId, args, dataplane, reqId);
  }

  // F12 validation: som=true requires includeScreenshot=true
  if (args.som === true && args.includeScreenshot !== true) {
    throw new ExtensionError(
      "ERR_INVALID_PARAMS",
      "browser_snapshot som=true requires includeScreenshot=true",
    );
  }

  // Ensure CDP attached (also runs F8 restricted URL check) & network monitoring active
  await cdp.attach(tabId);
  await network.enableForTab(tabId);
  await cdp.ensureOOPIFAutoAttach(tabId);

  const tab = await chrome.tabs.get(tabId);
  const url = tab.url ?? "";
  const title = tab.title ?? "";
  const viewportOnly = args.viewportOnly !== false;
  const shouldSanitize = args.sanitize === true;

  // Collect frames via Page.getFrameTree
  const frameIds = await collectFrameIds(cdp, tabId);

  // Collect viewport bounds via Page.getLayoutMetrics
  const viewport = await getViewportBounds(cdp, tabId);

  // Fast-path: attempt single-call DOMSnapshot.captureSnapshot for bounds, paintOrder & styles
  const domSnap = await captureDomSnapshotIndex(cdp, tabId);

  // Collect AXTree across main frames + attached OOPIF child target sessions
  const axNodes = await collectAXNodes(cdp, tabId, frameIds);

  const targets: ElementTarget[] = [];
  const elementMap: SnapshotElement[] = [];
  const seenBackendIds = new Set<string>();
  const emittedNodeKeys = new Set<string>();
  const axNodeByKey = new Map<string, AXNode>();
  for (const node of axNodes) {
    if (node.nodeId !== undefined) {
      const fKey = `${node.sessionId ?? ""}:${node.frameId ?? ""}`;
      axNodeByKey.set(`${fKey}:${String(node.nodeId)}`, node);
    }
  }
  const lines: string[] = [`[Tab ${tabId}] ${title} (${url})`];

  let elementId = 0;
  let unreliableTextCount = 0;
  let obscuredCount = 0;

  for (const node of axNodes) {
    if (node.ignored) continue;
    if (isNodeHidden(node)) continue;

    const role = node.role?.value ?? "";
    if (SKIPPED_ROLES.has(role)) continue;

    const rawName = node.name?.value ?? node.description?.value ?? "";
    const name = shouldSanitize ? sanitizePageText(rawName) : rawName.trim();
    const rawValue = node.value?.value ?? "";
    const value = shouldSanitize ? sanitizePageText(rawValue) : rawValue;
    if (!INTERACTIVE_ROLES.has(role) && !name) continue;

    const frameKey = `${node.sessionId ?? ""}:${node.frameId ?? ""}`;
    if (role === "StaticText" && hasEmittedAncestor(node, frameKey, axNodeByKey, emittedNodeKeys)) {
      continue;
    }

    const backendNodeId = node.backendDOMNodeId;
    if (typeof backendNodeId !== "number" || backendNodeId <= 0) continue;
    const dedupKey = `${node.sessionId ?? ""}:${backendNodeId}`;
    if (seenBackendIds.has(dedupKey)) continue;

    // Resolve box & style info: fast-path DOMSnapshot first, fallback to DOM.getBoxModel/getContentQuads
    const snapInfo = !node.sessionId ? domSnap?.byBackendId.get(backendNodeId) : undefined;
    if (snapInfo) {
      if (snapInfo.pointerEvents === "none" && INTERACTIVE_ROLES.has(role)) {
        continue;
      }
      if (
        shouldSanitize &&
        isInvisibleInjectionStyle({
          fontSize: snapInfo.fontSize,
          opacity: snapInfo.opacity,
          color: snapInfo.color,
          backgroundColor: snapInfo.backgroundColor,
          visibility: snapInfo.visibility,
        })
      ) {
        continue;
      }
    }

    const box = snapInfo?.box ?? (await getElementBox(cdp, tabId, backendNodeId, node.sessionId));
    if (!box) continue;
    if (box.width <= 0 || box.height <= 0) continue;
    if (viewportOnly && isOffscreen(box, viewport.width, viewport.height)) continue;

    // Paint-order hit-test occlusion detection when DOMSnapshot is available
    let obscuredBy: string | undefined;
    if (snapInfo && domSnap && INTERACTIVE_ROLES.has(role)) {
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      const occluder = findOccluder(cx, cy, snapInfo.paintOrder, backendNodeId, domSnap.occluders);
      if (occluder) {
        obscuredBy = `overlay#${occluder.backendNodeId}`;
        obscuredCount++;
      }
    }

    const scrollable = inferScrollable(snapInfo);
    const unreliableText = detectObfuscatedText(name || value, snapInfo?.fontFamily);
    if (unreliableText) {
      unreliableTextCount++;
    }

    seenBackendIds.add(dedupKey);
    if (node.nodeId !== undefined) {
      emittedNodeKeys.add(`${frameKey}:${String(node.nodeId)}`);
    }
    elementId++;

    const frameId = node.frameId ?? frameIds[0];
    const placeholder = extractPropertyString(node.properties, "placeholder");
    const tag = extractPropertyString(node.properties, "tag");
    const disabled = extractPropertyBool(node.properties, "disabled");
    const checked = extractPropertyBool(node.properties, "checked");
    const selected = extractPropertyBool(node.properties, "selected");
    const expanded = extractPropertyTriStateBool(node.properties, "expanded");
    const roundedBox: BoundingBox = {
      x: round2(box.x),
      y: round2(box.y),
      width: round2(box.width),
      height: round2(box.height),
    };
    const center = {
      x: round2(roundedBox.x + roundedBox.width / 2),
      y: round2(roundedBox.y + roundedBox.height / 2),
    };

    const target: ElementTarget = {
      id: elementId,
      backendNodeId,
      box: roundedBox,
      center,
      role,
      ...(frameId ? { frameId } : {}),
      ...(node.sessionId ? { sessionId: node.sessionId } : {}),
      ...(name ? { name } : {}),
      ...(tag ? { tag } : {}),
      ...(scrollable ? { scrollable } : {}),
      ...(unreliableText ? { unreliableText: true } : {}),
      ...(obscuredBy ? { obscuredBy } : {}),
    };
    targets.push(target);

    const snapEl: SnapshotElement = {
      id: elementId,
      role,
      ...(name ? { name } : {}),
      ...(tag ? { tag } : {}),
      ...(value ? { value } : {}),
      ...(placeholder ? { placeholder } : {}),
      ...(disabled ? { disabled: true } : {}),
      ...(checked ? { checked: true } : {}),
      ...(selected ? { selected: true } : {}),
      ...(expanded !== undefined ? { expanded } : {}),
      ...(frameId ? { frameId } : {}),
      ...(node.sessionId ? { sessionId: node.sessionId } : {}),
      box: roundedBox,
      ...(scrollable ? { scrollable } : {}),
      ...(unreliableText ? { unreliableText: true } : {}),
      ...(obscuredBy ? { obscuredBy } : {}),
    };
    elementMap.push(snapEl);

    let line = `[${elementId}] ${role}`;
    if (name) line += ` "${name}"`;
    if (value) line += ` value="${value}"`;
    if (disabled) line += ` [disabled]`;
    if (checked) line += ` [checked]`;
    if (selected) line += ` [selected]`;
    if (expanded !== undefined) line += expanded ? ` [expanded]` : ` [collapsed]`;
    if (scrollable) {
      const axes = [scrollable.x ? "x" : "", scrollable.y ? "y" : ""].filter(Boolean).join(",");
      line += ` [scrollable:${axes}]`;
    }
    if (unreliableText) {
      line += ` [unreliable_text]`;
    }
    if (obscuredBy) {
      line += ` [obscured_by:${obscuredBy}]`;
    }
    lines.push(line);
  }

  // Update SW LRU ElementRegistry for tab with a fresh snapshotId
  const snapshotId = registry.setTabElements(tabId, targets, nextSnapshotId(tabId));

  // Sync content-script WeakMap<Element, number> & Map<number, WeakRef<Element>>
  await syncContentScriptElementMap(tabId, cdp, targets);

  const elementsText = lines.join("\n");
  const networkEntries = network.getEntries(tabId);
  const transientEvents = transientBuffer?.drain(tabId) ?? [];
  const pendingDialog = transientBuffer?.getPendingDialog(tabId);

  const result: SnapshotResult = {
    snapshotId,
    url,
    title,
    elements: elementsText,
    elementMap,
    network: networkEntries.map((e) => ({
      requestId: e.requestId,
      method: e.method,
      url: shouldSanitize ? redactUrl(e.url) : e.url,
      status: e.status,
      durationMs: e.durationMs,
    })),
    mode: "turbo",
    ...(unreliableTextCount > 0 ? { unreliableTextCount } : {}),
    ...(obscuredCount > 0 ? { obscuredCount } : {}),
    ...(pendingDialog ? { pendingDialog } : {}),
    ...(transientEvents.length > 0 ? { eventsSinceLastStep: transientEvents } : {}),
    ...(shouldSanitize ? { dataBoundaryNonce: generateBoundaryNonce() } : {}),
  };

  // F12 + P1: Screenshot (PNG/WebP/JPEG + optional local DPR clip) + Set-of-Mark + >512KB offload
  if (args.includeScreenshot) {
    await ensureWindowVisibleAndFocused(tab.windowId, false);
    const somItems: SomOverlayItem[] = targets
      .filter((t) => !t.obscuredBy)
      .map((t) => ({ id: t.id, box: t.box }));

    if (args.som) {
      await renderSomOverlay(tabId, somItems);
    }

    const format = args.format ?? "png";
    const captureParams: Record<string, unknown> = { format };
    if (args.fullPage) {
      captureParams.captureBeyondViewport = true;
    }
    if (format === "webp" || format === "jpeg") {
      const quality =
        typeof args.quality === "number" && args.quality >= 1 && args.quality <= 100
          ? Math.round(args.quality)
          : 80;
      captureParams.quality = quality;
    }
    if (
      args.clip &&
      args.clip.width > 0 &&
      args.clip.height > 0
    ) {
      captureParams.clip = {
        x: args.clip.x,
        y: args.clip.y,
        width: args.clip.width,
        height: args.clip.height,
        scale: args.clip.scale && args.clip.scale > 0 ? args.clip.scale : 1,
      };
    }

    let base64Data = "";
    try {
      const shot = await cdp.send<{ data?: string }>(
        tabId,
        "Page.captureScreenshot",
        captureParams,
      );
      base64Data = shot?.data ?? "";
    } finally {
      if (args.som) {
        await removeSomOverlay(tabId);
      }
    }

    if (format !== "png") {
      result.screenshotFormat = format;
    }

    const byteLen = new TextEncoder().encode(base64Data).byteLength;
    if (exceedsOffloadThreshold(byteLen)) {
      const uploadId = await uploadScreenshotToDataPlane(
        tabId,
        base64Data,
        dataplane,
        reqId,
      );
      result.uploadId = uploadId;
    } else {
      result.screenshot = base64Data;
    }
  }

  return result;
}

async function captureDomSnapshotIndex(
  cdp: CdpManager,
  tabId: number,
): Promise<DomSnapshotIndex | null> {
  try {
    const raw = await cdp.send<{
      documents?: Array<{
        nodes?: { backendNodeId?: number[] };
        layout?: {
          nodeIndex?: number[];
          bounds?: number[][];
          paintOrders?: number[];
          styles?: number[][];
        };
      }>;
      strings?: string[];
    }>(tabId, "DOMSnapshot.captureSnapshot", {
      computedStyles: [...SNAPSHOT_COMPUTED_STYLES],
      includePaintOrder: true,
      includeDOMRects: true,
    });

    if (!raw?.documents?.length || !Array.isArray(raw.strings)) {
      return null;
    }

    const strings = raw.strings;
    const byBackendId = new Map<number, DomSnapshotStyleInfo>();
    const occluders: Array<{ box: BoundingBox; paintOrder: number; backendNodeId: number }> = [];

    const doc = raw.documents[0];
    const backendIds = doc.nodes?.backendNodeId ?? [];
    const layout = doc.layout;
    const nodeIndices = layout?.nodeIndex ?? [];
    const bounds = layout?.bounds ?? [];
    const paintOrders = layout?.paintOrders ?? [];
    const styles = layout?.styles ?? [];

    const strAt = (idx: number | undefined): string | undefined => {
      if (typeof idx !== "number" || idx < 0 || idx >= strings.length) return undefined;
      return strings[idx];
    };

    for (let i = 0; i < nodeIndices.length; i++) {
      const nodeIdx = nodeIndices[i];
      const backendNodeId = backendIds[nodeIdx];
      const rect = bounds[i];
      if (typeof backendNodeId !== "number" || backendNodeId <= 0 || !Array.isArray(rect) || rect.length < 4) {
        continue;
      }

      const box: BoundingBox = {
        x: rect[0],
        y: rect[1],
        width: rect[2],
        height: rect[3],
      };
      const paintOrder = typeof paintOrders[i] === "number" ? paintOrders[i] : i;
      const styleRow = styles[i] ?? [];

      const info: DomSnapshotStyleInfo = {
        box,
        paintOrder,
        pointerEvents: strAt(styleRow[0]),
        overflowX: strAt(styleRow[1]),
        overflowY: strAt(styleRow[2]),
        visibility: strAt(styleRow[3]),
        opacity: strAt(styleRow[4]),
        color: strAt(styleRow[5]),
        backgroundColor: strAt(styleRow[6]),
        fontSize: strAt(styleRow[7]),
        fontFamily: strAt(styleRow[8]),
      };
      byBackendId.set(backendNodeId, info);

      // Track opaque, pointer-capturing surfaces that may occlude lower elements (modals, backdrops, sticky headers)
      const bg = info.backgroundColor ?? "";
      const isOpaqueBg = bg !== "" && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent";
      const op = info.opacity ? parseFloat(info.opacity) : 1;
      if (
        info.pointerEvents !== "none" &&
        info.visibility !== "hidden" &&
        op > 0.05 &&
        isOpaqueBg &&
        box.width >= 40 &&
        box.height >= 24
      ) {
        occluders.push({ box, paintOrder, backendNodeId });
      }
    }

    if (byBackendId.size === 0) return null;
    return { byBackendId, occluders };
  } catch {
    return null;
  }
}

function findOccluder(
  cx: number,
  cy: number,
  targetPaintOrder: number,
  targetBackendNodeId: number,
  occluders: Array<{ box: BoundingBox; paintOrder: number; backendNodeId: number }>,
): { backendNodeId: number } | null {
  for (const occ of occluders) {
    if (occ.backendNodeId === targetBackendNodeId) continue;
    // Require a clear paint-order gap (>1) to avoid flagging a button's own text/background wrapper
    if (occ.paintOrder <= targetPaintOrder + 1) continue;
    if (
      cx >= occ.box.x &&
      cx <= occ.box.x + occ.box.width &&
      cy >= occ.box.y &&
      cy <= occ.box.y + occ.box.height
    ) {
      return { backendNodeId: occ.backendNodeId };
    }
  }
  return null;
}

function inferScrollable(info: DomSnapshotStyleInfo | undefined): ScrollableAxes | undefined {
  if (!info) return undefined;
  const sx = info.overflowX === "auto" || info.overflowX === "scroll";
  const sy = info.overflowY === "auto" || info.overflowY === "scroll";
  if (!sx && !sy) return undefined;
  return { x: sx, y: sy };
}

async function collectFrameIds(cdp: CdpManager, tabId: number): Promise<string[]> {
  const frameIds: string[] = [];
  try {
    const res = await cdp.send<{ frameTree?: FrameTreeNode }>(
      tabId,
      "Page.getFrameTree",
    );
    const walk = (node?: FrameTreeNode) => {
      if (!node) return;
      if (node.frame?.id) frameIds.push(node.frame.id);
      for (const child of node.childFrames ?? []) {
        walk(child);
      }
    };
    walk(res?.frameTree);
  } catch {
    // Graceful fallback if Page.getFrameTree is unavailable
  }
  return frameIds;
}

async function getViewportBounds(
  cdp: CdpManager,
  tabId: number,
): Promise<{ width: number; height: number }> {
  try {
    const metrics = await cdp.send<LayoutMetricsResult>(
      tabId,
      "Page.getLayoutMetrics",
    );
    const width =
      metrics?.cssVisualViewport?.clientWidth ??
      metrics?.cssLayoutViewport?.clientWidth ??
      metrics?.visualViewport?.clientWidth ??
      metrics?.layoutViewport?.clientWidth ??
      0;
    const height =
      metrics?.cssVisualViewport?.clientHeight ??
      metrics?.cssLayoutViewport?.clientHeight ??
      metrics?.visualViewport?.clientHeight ??
      metrics?.layoutViewport?.clientHeight ??
      0;
    return { width, height };
  } catch {
    return { width: 0, height: 0 };
  }
}

async function collectAXNodes(
  cdp: CdpManager,
  tabId: number,
  frameIds: string[],
): Promise<AXNode[]> {
  const allNodes: AXNode[] = [];

  if (frameIds.length <= 1) {
    const res = await cdp.send<{ nodes?: AXNode[] }>(
      tabId,
      "Accessibility.getFullAXTree",
    );
    const nodes = res?.nodes ?? [];
    for (const n of nodes) {
      allNodes.push(frameIds[0] && !n.frameId ? { ...n, frameId: frameIds[0] } : n);
    }
  } else {
    for (const frameId of frameIds) {
      try {
        const res = await cdp.send<{ nodes?: AXNode[] }>(
          tabId,
          "Accessibility.getFullAXTree",
          { frameId },
        );
        for (const node of res?.nodes ?? []) {
          allNodes.push(node.frameId ? node : { ...node, frameId });
        }
      } catch {
        // Cross-origin frame — handled below via attached OOPIF sessions
      }
    }

    if (allNodes.length === 0) {
      const res = await cdp.send<{ nodes?: AXNode[] }>(
        tabId,
        "Accessibility.getFullAXTree",
      );
      for (const n of res?.nodes ?? []) {
        allNodes.push(n);
      }
    }
  }

  // Aggregate attached cross-origin OOPIF child target AXTree sessions
  const childSessions = cdp.getChildSessions(tabId);
  for (const child of childSessions) {
    try {
      await cdp.sendToSession(tabId, child.sessionId, "Accessibility.enable").catch(() => {});
      const res = await cdp.sendToSession<{ nodes?: AXNode[] }>(
        tabId,
        child.sessionId,
        "Accessibility.getFullAXTree",
      );
      for (const node of res?.nodes ?? []) {
        allNodes.push({
          ...node,
          frameId: node.frameId ?? child.targetId,
          sessionId: child.sessionId,
        });
      }
    } catch {
      // Child session detached mid-snapshot — continue gracefully
    }
  }

  return allNodes;
}

function isNodeHidden(node: AXNode): boolean {
  if (node.hidden === true) return true;
  if (!Array.isArray(node.properties)) return false;
  return node.properties.some(
    (p) => p.name === "hidden" && p.value?.value === true,
  );
}

function extractPropertyString(
  props: AXProperty[] | undefined,
  propName: string,
): string | undefined {
  if (!Array.isArray(props)) return undefined;
  const found = props.find((p) => p.name === propName);
  const val = found?.value?.value;
  if (typeof val === "string" && val.length > 0) return val;
  return undefined;
}

function extractPropertyBool(
  props: AXProperty[] | undefined,
  propName: string,
): boolean {
  if (!Array.isArray(props)) return false;
  const found = props.find((p) => p.name === propName);
  const val = found?.value?.value;
  return val === true || val === "true";
}

function extractPropertyTriStateBool(
  props: AXProperty[] | undefined,
  propName: string,
): boolean | undefined {
  if (!Array.isArray(props)) return undefined;
  const found = props.find((p) => p.name === propName);
  const val = found?.value?.value;
  if (val === true || val === "true") return true;
  if (val === false || val === "false") return false;
  return undefined;
}

export function boxFromQuad(quad: number[] | undefined): BoundingBox | null {
  if (!Array.isArray(quad) || quad.length < 8) return null;
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const width = maxX - minX;
  const height = maxY - minY;
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  return { x: minX, y: minY, width, height };
}

async function getElementBox(
  cdp: CdpManager,
  tabId: number,
  backendNodeId: number,
  sessionId?: string,
): Promise<BoundingBox | null> {
  const sendCmd = <T>(method: string, params: object): Promise<T> =>
    sessionId
      ? cdp.sendToSession<T>(tabId, sessionId, method, params)
      : cdp.send<T>(tabId, method, params);

  try {
    const res = await sendCmd<{
      model?: { border?: number[]; content?: number[]; width?: number; height?: number };
    }>("DOM.getBoxModel", { backendNodeId });
    const box = boxFromQuad(res?.model?.border ?? res?.model?.content);
    if (box) return box;
  } catch {
    // Fall back to DOM.getContentQuads
  }

  try {
    const quadsRes = await sendCmd<{ quads?: number[][] }>(
      "DOM.getContentQuads",
      { backendNodeId },
    );
    const quad = quadsRes?.quads?.[0];
    return boxFromQuad(quad);
  } catch {
    return null;
  }
}

function isOffscreen(
  box: BoundingBox,
  vpWidth: number,
  vpHeight: number,
): boolean {
  if (vpWidth <= 0 || vpHeight <= 0) return false;
  return (
    box.x + box.width <= 0 ||
    box.y + box.height <= 0 ||
    box.x >= vpWidth ||
    box.y >= vpHeight
  );
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

async function syncContentScriptElementMap(
  tabId: number,
  cdp: CdpManager,
  targets: ElementTarget[],
): Promise<void> {
  try {
    if (typeof chrome !== "undefined" && chrome.tabs?.sendMessage) {
      await chrome.tabs.sendMessage(tabId, { type: "wb_clear_element_map" }).catch(() => {});
    }
  } catch {
    // ignore if content script is not ready
  }

  for (const target of targets) {
    if (target.sessionId) continue;
    const executionContextId = cdp.getIsolatedContextId(tabId, target.frameId);
    if (executionContextId === undefined) continue;

    try {
      const resolved = await cdp.send<{ object?: { objectId?: string } }>(
        tabId,
        "DOM.resolveNode",
        { backendNodeId: target.backendNodeId, executionContextId },
      );
      const objectId = resolved?.object?.objectId;
      if (!objectId) continue;

      await cdp.send(tabId, "Runtime.callFunctionOn", {
        objectId,
        functionDeclaration:
          "function(id) { if (window.__wbElementMap) window.__wbElementMap.set(id, this); }",
        arguments: [{ value: target.id }],
      });
    } catch {
      // Cross-origin frame or transient node error — skip gracefully
    }
  }
}

async function renderSomOverlay(
  tabId: number,
  elements: SomOverlayItem[],
): Promise<void> {
  try {
    if (typeof chrome !== "undefined" && chrome.tabs?.sendMessage) {
      await chrome.tabs.sendMessage(tabId, { type: "wb_render_som", elements });
      return;
    }
  } catch {
    // Fallback to scripting.executeScript if content script listener isn't active
  }

  if (typeof chrome !== "undefined" && chrome.scripting?.executeScript) {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: "ISOLATED",
      func: (items: SomOverlayItem[]) => {
        if (typeof document === "undefined") return;
        const overlayId = "__wb-som-overlay";
        document.getElementById(overlayId)?.remove();
        const root = document.body ?? document.documentElement;
        if (!root) return;
        const container = document.createElement("div");
        container.id = overlayId;
        container.style.position = "fixed";
        container.style.inset = "0";
        container.style.pointerEvents = "none";
        container.style.zIndex = "2147483647";
        for (const item of items) {
          const boxEl = document.createElement("div");
          boxEl.setAttribute("data-wb-som-id", String(item.id));
          boxEl.style.position = "fixed";
          boxEl.style.left = `${item.box.x}px`;
          boxEl.style.top = `${item.box.y}px`;
          boxEl.style.width = `${Math.max(1, item.box.width)}px`;
          boxEl.style.height = `${Math.max(1, item.box.height)}px`;
          boxEl.style.border = "2px solid #ef4444";
          boxEl.style.boxSizing = "border-box";
          boxEl.style.pointerEvents = "none";
          const badge = document.createElement("span");
          badge.textContent = String(item.id);
          badge.style.position = "absolute";
          badge.style.left = "0";
          badge.style.top = "0";
          badge.style.background = "#ef4444";
          badge.style.color = "#ffffff";
          badge.style.fontSize = "11px";
          badge.style.fontWeight = "700";
          badge.style.padding = "2px 4px";
          boxEl.appendChild(badge);
          container.appendChild(boxEl);
        }
        root.appendChild(container);
      },
      args: [elements],
    });
  }
}

async function removeSomOverlay(tabId: number): Promise<void> {
  try {
    if (typeof chrome !== "undefined" && chrome.tabs?.sendMessage) {
      await chrome.tabs.sendMessage(tabId, { type: "wb_remove_som" });
      return;
    }
  } catch {
    // Fallback to scripting.executeScript
  }

  try {
    if (typeof chrome !== "undefined" && chrome.scripting?.executeScript) {
      await chrome.scripting.executeScript({
        target: { tabId },
        world: "ISOLATED",
        func: () => {
          if (typeof document !== "undefined") {
            document.getElementById("__wb-som-overlay")?.remove();
          }
        },
      });
    }
  } catch {
    // Best-effort cleanup
  }
}

async function uploadScreenshotToDataPlane(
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

  const uploadReqId = reqId || `snap-${tabId}-${Date.now()}`;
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

function hasEmittedAncestor(
  node: AXNode,
  frameKey: string,
  axNodeByKey: Map<string, AXNode>,
  emittedNodeKeys: Set<string>,
): boolean {
  let current: AXNode | undefined = node;
  let hops = 0;
  const visited = new Set<string>();
  while (current?.parentId !== undefined && hops < 16) {
    hops++;
    const parentKey = `${frameKey}:${String(current.parentId)}`;
    if (visited.has(parentKey)) break;
    visited.add(parentKey);
    if (emittedNodeKeys.has(parentKey)) {
      return true;
    }
    current = axNodeByKey.get(parentKey);
  }
  return false;
}
