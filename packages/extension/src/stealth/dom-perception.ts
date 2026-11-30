/**
 * Zero-CDP Stealth DOM Perception — runs strictly in Content Script ISOLATED world.
 *
 * Stealth Invariants:
 *  - ZERO `chrome.debugger` usage
 *  - ZERO `window` or `document` property attachments
 *  - ZERO `data-wb-*` or any other DOM attribute mutations
 *  - Element mappings live strictly in closure WeakMap<Element, number> / Map<number, WeakRef<Element>>
 */
import {
  detectObfuscatedText,
  generateBoundaryNonce,
  isInvisibleInjectionStyle,
  sanitizePageText,
} from "../perception/sanitizer";
import type {
  BoundingBox,
  ScreenMetrics,
  SnapshotElement,
  TargetRect,
} from "../types/protocol";

export interface StealthSnapshotOutput {
  url: string;
  title: string;
  elements: string;
  elementMap: SnapshotElement[];
  metrics: ScreenMetrics;
  unreliableTextCount?: number;
  dataBoundaryNonce?: string;
}

export interface StealthResolveOutput {
  ok: boolean;
  rect?: TargetRect;
  targetRect?: TargetRect;
  metrics: ScreenMetrics;
  url: string;
  errorCode?: "ERR_STALE_ELEMENT";
  errorMessage?: string;
}

export interface CaptureStealthOptions {
  viewportOnly?: boolean;
  sanitize?: boolean;
}

export interface StealthRegistry {
  captureSnapshot: (
    doc: Document,
    win: Window,
    tabId: number,
    options?: CaptureStealthOptions,
  ) => StealthSnapshotOutput;
  resolveElement: (
    elementId: number,
    options?: { scrollIntoView?: boolean },
  ) => { ok: true; rect: TargetRect } | { ok: false; message: string };
  selectOption: (
    elementId: number,
    desired: string,
  ) =>
    | { ok: true }
    | {
        ok: false;
        errorCode: "ERR_STALE_ELEMENT" | "ERR_NOT_FOUND" | "ERR_INVALID_PARAMS";
        message: string;
      };
  getElement: (elementId: number) => Element | undefined;
  getElementId: (el: Element) => number | undefined;
  clear: () => void;
}

const SKIPPED_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "META",
  "LINK",
  "HEAD",
  "TITLE",
  "TEMPLATE",
  "BR",
  "WBR",
  "BASE",
  "PARAM",
  "SOURCE",
  "TRACK",
]);

const SVG_CHILD_TAGS = new Set([
  "PATH",
  "G",
  "CIRCLE",
  "RECT",
  "LINE",
  "POLYLINE",
  "POLYGON",
  "ELLIPSE",
  "DEFS",
  "CLIPPATH",
  "LINEARGRADIENT",
  "RADIALGRADIENT",
  "STOP",
  "USE",
  "SYMBOL",
  "MASK",
]);

const NATIVE_INTERACTIVE_TAGS = new Set([
  "A",
  "BUTTON",
  "INPUT",
  "TEXTAREA",
  "SELECT",
  "OPTION",
  "SUMMARY",
  "DETAILS",
]);

const INTERACTIVE_ARIA_ROLES = new Set([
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

const HEADING_TAGS = new Set(["H1", "H2", "H3", "H4", "H5", "H6"]);

const MAX_ELEMENTS = 300;
const MAX_NAME_LEN = 120;
const MAX_VALUE_LEN = 120;
const MAX_HREF_LEN = 160;
const MAX_IFRAME_DEPTH = 4;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function collapseText(raw: string | null | undefined, maxLen = MAX_NAME_LEN): string {
  if (!raw) return "";
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

function safeNumber(val: unknown, fallback: number): number {
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

export function getScreenMetrics(win: Window): ScreenMetrics {
  const dpr = safeNumber(win.devicePixelRatio, 1);
  return {
    screenX: safeNumber(win.screenX ?? win.screenLeft, 0),
    screenY: safeNumber(win.screenY ?? win.screenTop, 0),
    outerWidth: safeNumber(win.outerWidth, safeNumber(win.innerWidth, 0)),
    outerHeight: safeNumber(win.outerHeight, safeNumber(win.innerHeight, 0)),
    innerWidth: safeNumber(win.innerWidth, 0),
    innerHeight: safeNumber(win.innerHeight, 0),
    devicePixelRatio: dpr > 0 ? dpr : 1,
  };
}

function getComputedStyleSafe(el: Element, win: Window): CSSStyleDeclaration | null {
  try {
    const view = el.ownerDocument?.defaultView ?? win;
    if (view && typeof view.getComputedStyle === "function") {
      return view.getComputedStyle(el);
    }
  } catch {
    // ignore style errors on detached/cross-origin elements
  }
  return null;
}

function isElementVisible(
  el: Element,
  style: CSSStyleDeclaration | null,
): { visible: boolean; skipSubtree: boolean } {
  if (el.hasAttribute?.("hidden")) {
    return { visible: false, skipSubtree: true };
  }
  if (style) {
    if (style.display === "none") {
      return { visible: false, skipSubtree: true };
    }
    if (style.visibility === "hidden" || style.visibility === "collapse") {
      // Children may override visibility: visible, so don't skip entire subtree
      return { visible: false, skipSubtree: false };
    }
    if (style.opacity !== "" && parseFloat(style.opacity) === 0) {
      return { visible: false, skipSubtree: true };
    }
  }
  return { visible: true, skipSubtree: false };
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

function getIframeContentOffset(
  iframe: Element,
  win: Window,
): { dx: number; dy: number } | null {
  try {
    const rect = iframe.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    const style = getComputedStyleSafe(iframe, win);
    const borderLeft = style ? parseFloat(style.borderLeftWidth) || 0 : 0;
    const borderTop = style ? parseFloat(style.borderTopWidth) || 0 : 0;
    const paddingLeft = style ? parseFloat(style.paddingLeft) || 0 : 0;
    const paddingTop = style ? parseFloat(style.paddingTop) || 0 : 0;
    return {
      dx: rect.left + borderLeft + paddingLeft,
      dy: rect.top + borderTop + paddingTop,
    };
  } catch {
    return null;
  }
}

function inferRole(el: Element, isCursorPointer: boolean): string {
  const explicitRole = el.getAttribute?.("role")?.trim().toLowerCase();
  if (explicitRole && explicitRole !== "presentation" && explicitRole !== "none") {
    return explicitRole;
  }

  const tag = (el.tagName ?? "").toUpperCase();
  switch (tag) {
    case "A":
      return el.hasAttribute?.("href") ? "link" : isCursorPointer ? "button" : "generic";
    case "BUTTON":
      return "button";
    case "INPUT": {
      const type = (el.getAttribute?.("type") ?? "text").toLowerCase();
      if (type === "hidden") return "hidden";
      if (type === "submit" || type === "button" || type === "reset" || type === "image") {
        return "button";
      }
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "search") return "searchbox";
      if (type === "range") return "slider";
      if (type === "number") return "spinbutton";
      return "textbox";
    }
    case "TEXTAREA":
      return "textbox";
    case "SELECT":
      return "combobox";
    case "OPTION":
      return "option";
    case "SUMMARY":
      return "button";
    case "IMG":
      return "img";
    case "LI":
      return isCursorPointer ? "listitem" : "generic";
    default:
      if (HEADING_TAGS.has(tag)) return "heading";
      if (
        el.getAttribute?.("contenteditable") === "" ||
        el.getAttribute?.("contenteditable") === "true"
      ) {
        return "textbox";
      }
      if (isCursorPointer) return "button";
      return "generic";
  }
}

function isNativeInteractive(el: Element): boolean {
  const tag = (el.tagName ?? "").toUpperCase();
  if (tag === "A") return el.hasAttribute?.("href") === true;
  if (tag === "INPUT") {
    return (el.getAttribute?.("type") ?? "text").toLowerCase() !== "hidden";
  }
  return NATIVE_INTERACTIVE_TAGS.has(tag);
}

function hasPositiveTabIndex(el: Element): boolean {
  const raw = el.getAttribute?.("tabindex");
  if (raw === null || raw === undefined || raw === "") return false;
  const num = Number.parseInt(raw, 10);
  return Number.isFinite(num) && num >= 0;
}

function isInteractiveElement(
  el: Element,
  style: CSSStyleDeclaration | null,
): { interactive: boolean; isNativeOrAria: boolean } {
  if (isNativeInteractive(el)) {
    return { interactive: true, isNativeOrAria: true };
  }
  const explicitRole = el.getAttribute?.("role")?.trim().toLowerCase() ?? "";
  if (INTERACTIVE_ARIA_ROLES.has(explicitRole)) {
    return { interactive: true, isNativeOrAria: true };
  }
  const ce = el.getAttribute?.("contenteditable");
  if (ce === "" || ce === "true") {
    return { interactive: true, isNativeOrAria: true };
  }
  if (hasPositiveTabIndex(el)) {
    return { interactive: true, isNativeOrAria: true };
  }
  if (el.hasAttribute?.("onclick") || el.hasAttribute?.("ka") || style?.cursor === "pointer") {
    return { interactive: true, isNativeOrAria: false };
  }
  return { interactive: false, isNativeOrAria: false };
}

function extractLabelledByText(el: Element, doc: Document): string {
  const ids = el.getAttribute?.("aria-labelledby")?.trim();
  if (!ids) return "";
  const parts: string[] = [];
  for (const id of ids.split(/\s+/)) {
    const target = doc.getElementById?.(id);
    if (target?.textContent) {
      parts.push(target.textContent);
    }
  }
  return collapseText(parts.join(" "));
}

function extractAssociatedLabel(el: Element, doc: Document): string {
  const id = el.getAttribute?.("id");
  if (id && typeof doc.querySelector === "function") {
    try {
      const escaped = id.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const label = doc.querySelector(`label[for="${escaped}"]`);
      if (label?.textContent) {
        return collapseText(label.textContent);
      }
    } catch {
      // ignore selector issues
    }
  }
  const parentLabel = el.closest?.("label");
  if (parentLabel && parentLabel !== el && parentLabel.textContent) {
    return collapseText(parentLabel.textContent);
  }
  return "";
}

function extractElementName(el: Element, doc: Document): string {
  const ariaLabel = collapseText(el.getAttribute?.("aria-label"));
  if (ariaLabel) return ariaLabel;

  const labelledBy = extractLabelledByText(el, doc);
  if (labelledBy) return labelledBy;

  const tag = (el.tagName ?? "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    const label = extractAssociatedLabel(el, doc);
    if (label) return label;
    const placeholder = collapseText(el.getAttribute?.("placeholder"));
    if (placeholder) return placeholder;
    if (tag === "INPUT") {
      const type = (el.getAttribute?.("type") ?? "text").toLowerCase();
      if (type === "submit" || type === "button" || type === "reset") {
        const val = collapseText((el as HTMLInputElement).value);
        if (val) return val;
      }
    }
    const nameAttr = collapseText(el.getAttribute?.("name"));
    if (nameAttr) return nameAttr;
    return "";
  }

  if (tag === "IMG") {
    return collapseText(el.getAttribute?.("alt") || el.getAttribute?.("title"));
  }

  const titleAttr = collapseText(el.getAttribute?.("title"));
  const text = collapseText(el.textContent);
  if (text) return text;
  if (titleAttr) return titleAttr;

  // Fallback: check child img alt inside a link/button
  if (typeof el.querySelector === "function") {
    const img = el.querySelector("img[alt]");
    const alt = collapseText(img?.getAttribute?.("alt"));
    if (alt) return alt;
  }

  return "";
}

function extractElementValue(el: Element): string {
  const tag = (el.tagName ?? "").toUpperCase();
  if (tag === "INPUT") {
    const type = (el.getAttribute?.("type") ?? "text").toLowerCase();
    if (type === "submit" || type === "button" || type === "reset") return "";
    if (type === "checkbox" || type === "radio") {
      return (el as HTMLInputElement).checked ? "checked" : "";
    }
    const raw = (el as HTMLInputElement).value ?? "";
    if (!raw) return "";
    if (type === "password") return "***";
    return collapseText(raw, MAX_VALUE_LEN);
  }
  if (tag === "TEXTAREA") {
    return collapseText((el as HTMLTextAreaElement).value, MAX_VALUE_LEN);
  }
  if (tag === "SELECT") {
    const sel = el as HTMLSelectElement;
    const opt = sel.options?.[sel.selectedIndex];
    return collapseText(opt?.textContent || sel.value, MAX_VALUE_LEN);
  }
  return "";
}

function extractHref(el: Element): string | undefined {
  const tag = (el.tagName ?? "").toUpperCase();
  if (tag !== "A") return undefined;
  const raw = el.getAttribute?.("href")?.trim();
  if (!raw || raw === "#" || raw.toLowerCase().startsWith("javascript:")) {
    return undefined;
  }
  if (raw.length <= MAX_HREF_LEN) return raw;
  return `${raw.slice(0, MAX_HREF_LEN - 1)}…`;
}

function isBoxSimilar(a: BoundingBox, b: BoundingBox): boolean {
  return (
    Math.abs(a.x - b.x) <= 4 &&
    Math.abs(a.y - b.y) <= 4 &&
    Math.abs(a.width - b.width) <= 8 &&
    Math.abs(a.height - b.height) <= 8
  );
}

function boxesOverlap(a: BoundingBox, b: BoundingBox): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

function isOverlappingLabelDuplicate(
  box: BoundingBox,
  role: string,
  name: string,
  existing: readonly SnapshotElement[],
): boolean {
  if (!name) return false;
  for (let i = existing.length - 1; i >= 0; i--) {
    const prev = existing[i];
    if (prev.role === role && prev.name === name && prev.box && boxesOverlap(box, prev.box)) {
      return true;
    }
  }
  return false;
}

function hasObfuscatedElementText(
  el: Element,
  win: Window,
  ownStyle: CSSStyleDeclaration | null,
  text: string,
): boolean {
  if (detectObfuscatedText(text, ownStyle?.fontFamily)) {
    return true;
  }
  // Bound subtree font inspection to 12 descendants so composite cards (e.g. BOSS直聘 job cards
  // with <span class="salary"> using custom webfonts) are flagged with negligible overhead.
  const queue: Element[] = [];
  const children = el.children;
  if (children) {
    for (let i = 0; i < children.length && queue.length < 12; i++) {
      queue.push(children[i]);
    }
  }
  for (let i = 0; i < queue.length && i < 12; i++) {
    const child = queue[i];
    const childStyle = getComputedStyleSafe(child, win);
    if (childStyle?.fontFamily && detectObfuscatedText(child.textContent ?? "", childStyle.fontFamily)) {
      return true;
    }
    const nested = child.children;
    if (nested) {
      for (let j = 0; j < nested.length && queue.length < 12; j++) {
        queue.push(nested[j]);
      }
    }
  }
  return false;
}

export function createStealthRegistry(): StealthRegistry {
  let elementToId = new WeakMap<Element, number>();
  const idToElement = new Map<number, WeakRef<Element>>();
  const idToFrameChain = new Map<number, WeakRef<Element>[]>();

  function clear(): void {
    idToElement.clear();
    idToFrameChain.clear();
    elementToId = new WeakMap<Element, number>();
  }

  function register(id: number, el: Element, frameChain: Element[]): void {
    idToElement.set(id, new WeakRef(el));
    elementToId.set(el, id);
    if (frameChain.length > 0) {
      idToFrameChain.set(
        id,
        frameChain.map((f) => new WeakRef(f)),
      );
    }
  }

  function getElement(elementId: number): Element | undefined {
    return idToElement.get(elementId)?.deref();
  }

  function getElementId(el: Element): number | undefined {
    return elementToId.get(el);
  }

function isElementHiddenOrClipped(
  box: BoundingBox,
  clipRect: BoundingBox | null,
): boolean {
  if (!clipRect) return false;
  const x1 = Math.max(box.x, clipRect.x);
  const y1 = Math.max(box.y, clipRect.y);
  const x2 = Math.min(box.x + box.width, clipRect.x + clipRect.width);
  const y2 = Math.min(box.y + box.height, clipRect.y + clipRect.height);
  return x2 - x1 <= 0 || y2 - y1 <= 0;
}

function intersectRects(a: BoundingBox | null, b: BoundingBox): BoundingBox {
  if (!a) return b;
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return {
    x,
    y,
    width: Math.max(0, right - x),
    height: Math.max(0, bottom - y),
  };
}

function isOverflowClip(val: string | undefined): boolean {
  return val === "hidden" || val === "clip" || val === "scroll" || val === "auto";
}

function inferScrollableAxes(
  el: Element,
  style: CSSStyleDeclaration | null,
): { x: boolean; y: boolean } | undefined {
  if (!style) return undefined;
  const ox = style.overflowX || style.overflow;
  const oy = style.overflowY || style.overflow;
  const sx = ox === "scroll" || (ox === "auto" && (el.scrollWidth ?? 0) > (el.clientWidth ?? 0) + 1);
  const sy = oy === "scroll" || (oy === "auto" && (el.scrollHeight ?? 0) > (el.clientHeight ?? 0) + 1);
  if (!sx && !sy) return undefined;
  return { x: sx, y: sy };
}

function captureSnapshot(
    doc: Document,
    win: Window,
    tabId: number,
    options: CaptureStealthOptions = {},
  ): StealthSnapshotOutput {
    clear();

    const viewportOnly = options.viewportOnly !== false;
    const shouldSanitize = options.sanitize === true;
    const metrics = getScreenMetrics(win);
    const vpWidth = metrics.innerWidth;
    const vpHeight = metrics.innerHeight;
    const url = doc.location?.href ?? win.location?.href ?? "";
    const title = doc.title ?? "";

    const elementMap: SnapshotElement[] = [];
    const lines: string[] = [`[Tab ${tabId}] ${title} (${url})`];
    let nextId = 0;
    let unreliableTextCount = 0;

    interface AncestorRecord {
      box: BoundingBox;
      name: string;
      isNativeOrAria: boolean;
    }

    const walkElement = (
      el: Element,
      currentDoc: Document,
      currentWin: Window,
      offsetX: number,
      offsetY: number,
      frameChain: Element[],
      frameDepth: number,
      capturedAncestor: AncestorRecord | null,
      clipRect: BoundingBox | null,
    ): void => {
      if (nextId >= MAX_ELEMENTS) return;

      const tag = (el.tagName ?? "").toUpperCase();
      if (!tag || SKIPPED_TAGS.has(tag) || SVG_CHILD_TAGS.has(tag)) return;

      // Skip WorkBuddy SoM overlay if ever present
      if (el.id === "__wb-som-overlay") return;

      const style = getComputedStyleSafe(el, currentWin);
      const vis = isElementVisible(el, style);
      if (vis.skipSubtree) return;
      if (
        shouldSanitize &&
        style &&
        isInvisibleInjectionStyle({
          fontSize: style.fontSize,
          opacity: style.opacity,
          color: style.color,
          backgroundColor: style.backgroundColor,
          visibility: style.visibility,
        })
      ) {
        return;
      }

      // Recurse into same-origin iframes
      if ((tag === "IFRAME" || tag === "FRAME") && frameDepth < MAX_IFRAME_DEPTH) {
        if (vis.visible) {
          const offset = getIframeContentOffset(el, currentWin);
          if (offset) {
            try {
              const iframeEl = el as HTMLIFrameElement;
              const childDoc = iframeEl.contentDocument;
              const childWin = iframeEl.contentWindow;
              const childRoot = childDoc?.body ?? childDoc?.documentElement;
              if (childDoc && childWin && childRoot) {
                walkElement(
                  childRoot,
                  childDoc,
                  childWin,
                  offsetX + offset.dx,
                  offsetY + offset.dy,
                  [...frameChain, el],
                  frameDepth + 1,
                  null,
                  null,
                );
              }
            } catch {
              // Cross-origin iframe — skip gracefully
            }
          }
        }
        return;
      }

      let nextCapturedAncestor = capturedAncestor;
      let childClipRect = clipRect;
      if (
        style &&
        (isOverflowClip(style.overflowX || style.overflow) ||
          isOverflowClip(style.overflowY || style.overflow))
      ) {
        const ancRect = el.getBoundingClientRect?.();
        if (ancRect && ancRect.width > 0 && ancRect.height > 0) {
          childClipRect = intersectRects(clipRect, {
            x: round2(ancRect.left + offsetX),
            y: round2(ancRect.top + offsetY),
            width: round2(ancRect.width),
            height: round2(ancRect.height),
          });
        }
      }

      if (vis.visible) {
        const isCursorPointer =
          style?.cursor === "pointer" ||
          el.hasAttribute?.("onclick") === true ||
          el.hasAttribute?.("ka") === true;
        const role = inferRole(el, isCursorPointer);

        if (role !== "hidden") {
          const { interactive, isNativeOrAria } = isInteractiveElement(el, style);
          const isSemanticNonInteractive =
            !interactive && (HEADING_TAGS.has(tag) || tag === "IMG");
          const scrollable = inferScrollableAxes(el, style);

          if (interactive || isSemanticNonInteractive) {
            const rawRect = el.getBoundingClientRect?.();
            if (rawRect && rawRect.width > 0 && rawRect.height > 0) {
              const box: BoundingBox = {
                x: round2(rawRect.left + offsetX),
                y: round2(rawRect.top + offsetY),
                width: round2(rawRect.width),
                height: round2(rawRect.height),
              };

              const clippedOut = isElementHiddenOrClipped(box, clipRect);
              const offscreen = viewportOnly && isOffscreen(box, vpWidth, vpHeight);
              if (!clippedOut && !offscreen) {
                const rawName = extractElementName(el, currentDoc);
                const name = shouldSanitize ? sanitizePageText(rawName) : rawName;
                const rawVal = extractElementValue(el);
                const value = shouldSanitize ? sanitizePageText(rawVal) : rawVal;
                const placeholder = collapseText(el.getAttribute?.("placeholder")) || undefined;
                const href = extractHref(el);
                const disabled =
                  Boolean((el as HTMLButtonElement).disabled) ||
                  el.getAttribute?.("aria-disabled") === "true";
                const checked =
                  (tag === "INPUT" && Boolean((el as HTMLInputElement).checked)) ||
                  el.getAttribute?.("aria-checked") === "true";
                const selected =
                  el.getAttribute?.("aria-selected") === "true" ||
                  (tag === "OPTION" && Boolean((el as HTMLOptionElement).selected));
                const rawExpanded = el.getAttribute?.("aria-expanded");
                const expanded =
                  rawExpanded === "true"
                    ? true
                    : rawExpanded === "false"
                      ? false
                      : undefined;

                // Deduplicate noisy non-native cursor:pointer children or overlapping
                // sibling overlays with identical role + label (e.g. Geetest / SPA widgets)
                const isRedundantChild =
                  !isNativeOrAria &&
                  ((capturedAncestor !== null &&
                    (isBoxSimilar(box, capturedAncestor.box) ||
                      (name.length > 0 && capturedAncestor.name.includes(name)))) ||
                    isOverlappingLabelDuplicate(box, role, name, elementMap));

                // Skip empty non-native clickable wrappers (e.g. decorative divs with cursor:pointer)
                const isEmptyWrapper =
                  !isNativeOrAria && !name && !value && !placeholder && !href;

                // Skip semantic headings/imgs with no name
                const isEmptySemantic = isSemanticNonInteractive && !name;

                if (!isRedundantChild && !isEmptyWrapper && !isEmptySemantic) {
                  nextId++;
                  register(nextId, el, frameChain);

                  const frameId =
                    frameChain.length > 0 ? `iframe-${frameChain.length}` : undefined;
                  const unreliableText = hasObfuscatedElementText(
                    el,
                    currentWin,
                    style,
                    name || value,
                  );
                  if (unreliableText) {
                    unreliableTextCount++;
                  }

                  const snapEl: SnapshotElement = {
                    id: nextId,
                    role,
                    ...(name ? { name } : {}),
                    tag: tag.toLowerCase(),
                    ...(value ? { value } : {}),
                    ...(placeholder ? { placeholder } : {}),
                    ...(href ? { href } : {}),
                    ...(disabled ? { disabled: true } : {}),
                    ...(checked ? { checked: true } : {}),
                    ...(selected ? { selected: true } : {}),
                    ...(expanded !== undefined ? { expanded } : {}),
                    ...(scrollable ? { scrollable } : {}),
                    ...(frameId ? { frameId } : {}),
                    box,
                    ...(unreliableText ? { unreliableText: true } : {}),
                  };
                  elementMap.push(snapEl);

                  let line = `[${nextId}] ${role}`;
                  if (name) line += ` "${name}"`;
                  if (value) line += ` value="${value}"`;
                  if (placeholder && placeholder !== name) {
                    line += ` placeholder="${placeholder}"`;
                  }
                  if (href) line += ` href="${href}"`;
                  if (disabled) line += ` [disabled]`;
                  if (checked) line += ` [checked]`;
                  if (selected) line += ` [selected]`;
                  if (expanded !== undefined) {
                    line += expanded ? ` [expanded]` : ` [collapsed]`;
                  }
                  if (scrollable) {
                    const axes = [scrollable.x ? "x" : "", scrollable.y ? "y" : ""]
                      .filter(Boolean)
                      .join(",");
                    line += ` [scrollable:${axes}]`;
                  }
                  if (unreliableText) {
                    line += ` [unreliable_text]`;
                  }
                  lines.push(line);

                  if (interactive) {
                    nextCapturedAncestor = { box, name, isNativeOrAria };
                  }
                }
              }
            }
          }
        }
      }

      // Walk open Shadow DOM children if present
      const shadowChildren = el.shadowRoot?.children;
      if (shadowChildren) {
        for (let i = 0; i < shadowChildren.length; i++) {
          if (nextId >= MAX_ELEMENTS) break;
          walkElement(
            shadowChildren[i],
            currentDoc,
            currentWin,
            offsetX,
            offsetY,
            frameChain,
            frameDepth,
            nextCapturedAncestor,
            childClipRect,
          );
        }
      }

      const children = el.children;
      if (children) {
        for (let i = 0; i < children.length; i++) {
          if (nextId >= MAX_ELEMENTS) break;
          walkElement(
            children[i],
            currentDoc,
            currentWin,
            offsetX,
            offsetY,
            frameChain,
            frameDepth,
            nextCapturedAncestor,
            childClipRect,
          );
        }
      }
    };

    const root = doc.body ?? doc.documentElement;
    if (root) {
      walkElement(root, doc, win, 0, 0, [], 0, null, null);
    }

    return {
      url,
      title,
      elements: lines.join("\n"),
      elementMap,
      metrics,
      ...(unreliableTextCount > 0 ? { unreliableTextCount } : {}),
      ...(shouldSanitize ? { dataBoundaryNonce: generateBoundaryNonce() } : {}),
    };
  }

  function resolveElement(
    elementId: number,
    options: { scrollIntoView?: boolean } = {},
  ): { ok: true; rect: TargetRect } | { ok: false; message: string } {
    const el = idToElement.get(elementId)?.deref();
    if (!el || el.isConnected === false) {
      return {
        ok: false,
        message: `Stealth element ${elementId} not found or detached from DOM`,
      };
    }

    const frameRefs = idToFrameChain.get(elementId);
    const frames: Element[] = [];
    if (frameRefs) {
      for (const ref of frameRefs) {
        const frameEl = ref.deref();
        if (!frameEl || frameEl.isConnected === false) {
          return {
            ok: false,
            message: `Parent iframe for stealth element ${elementId} is detached`,
          };
        }
        frames.push(frameEl);
      }
    }

    const computeAccumulatedRect = (): TargetRect | null => {
      const raw = el.getBoundingClientRect?.();
      if (!raw || raw.width <= 0 || raw.height <= 0) return null;
      let offsetX = 0;
      let offsetY = 0;
      for (const frameEl of frames) {
        const frameWin = frameEl.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : (undefined as unknown as Window));
        const off = getIframeContentOffset(frameEl, frameWin);
        if (!off) return null;
        offsetX += off.dx;
        offsetY += off.dy;
      }
      return {
        x: round2(raw.left + offsetX),
        y: round2(raw.top + offsetY),
        width: round2(raw.width),
        height: round2(raw.height),
      };
    };

    let rect = computeAccumulatedRect();
    if (!rect) {
      return {
        ok: false,
        message: `Stealth element ${elementId} has zero or invalid bounding rect`,
      };
    }

    if (options.scrollIntoView !== false && typeof el.scrollIntoView === "function") {
      const topWin = typeof window !== "undefined" ? window : el.ownerDocument?.defaultView;
      const vpW = topWin ? safeNumber(topWin.innerWidth, 0) : 0;
      const vpH = topWin ? safeNumber(topWin.innerHeight, 0) : 0;
      const needsScroll =
        vpW > 0 &&
        vpH > 0 &&
        (rect.x < 0 ||
          rect.y < 0 ||
          rect.x + rect.width > vpW ||
          rect.y + rect.height > vpH);
      if (needsScroll) {
        try {
          el.scrollIntoView({
            block: "center",
            inline: "center",
            behavior: "instant" as ScrollBehavior,
          });
        } catch {
          el.scrollIntoView(true);
        }
        rect = computeAccumulatedRect();
        if (!rect) {
          return {
            ok: false,
            message: `Stealth element ${elementId} became invisible after scrollIntoView`,
          };
        }
      }
    }

    return { ok: true, rect };
  }

  function selectOption(
    elementId: number,
    desired: string,
  ):
    | { ok: true }
    | {
        ok: false;
        errorCode: "ERR_STALE_ELEMENT" | "ERR_NOT_FOUND" | "ERR_INVALID_PARAMS";
        message: string;
      } {
    const el = idToElement.get(elementId)?.deref();
    if (!el || el.isConnected === false) {
      return {
        ok: false,
        errorCode: "ERR_STALE_ELEMENT",
        message: `Stealth element ${elementId} not found or detached from DOM`,
      };
    }
    if ((el.tagName ?? "").toUpperCase() !== "SELECT") {
      return {
        ok: false,
        errorCode: "ERR_INVALID_PARAMS",
        message: `Element ${elementId} is <${el.tagName?.toLowerCase()}>, not <select>`,
      };
    }
    const sel = el as HTMLSelectElement;
    const opts = Array.from(sel.options ?? []);
    const match = opts.find(
      (o) => o.value === desired || (o.textContent ?? "").trim() === desired,
    );
    if (!match) {
      return {
        ok: false,
        errorCode: "ERR_NOT_FOUND",
        message: `Option "${desired}" not found in <select>`,
      };
    }
    sel.value = match.value;
    match.selected = true;
    const win = el.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : undefined);
    const EventCtor = win?.Event ?? (typeof Event !== "undefined" ? Event : undefined);
    if (EventCtor) {
      sel.dispatchEvent(new EventCtor("input", { bubbles: true }));
      sel.dispatchEvent(new EventCtor("change", { bubbles: true }));
    }
    return { ok: true };
  }

  return {
    captureSnapshot,
    resolveElement,
    selectOption,
    getElement,
    getElementId,
    clear,
  };
}

export const stealthRegistry = createStealthRegistry();
