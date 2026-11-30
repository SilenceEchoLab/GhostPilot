/**
 * Structured Content Extractor — extracts main_content (Markdown),
 * user_selection, tables (Markdown/CSV), raw html, or page links.
 * Returns raw unredacted content by default; boundary nonce wrapping is opt-in.
 */
import { isRestrictedUrl } from "../cdp-manager";
import { wrapUntrustedPageData } from "../perception/sanitizer";
import {
  ExtensionError,
  type ExtractContentArgs,
  type ExtractContentResult,
  type ExtractScope,
  type ExtractedTable,
} from "../types/protocol";

const VALID_SCOPES = new Set<ExtractScope>([
  "main_content",
  "user_selection",
  "tables",
  "html",
  "links",
]);

interface PageExtractionPayload {
  url: string;
  title: string;
  content: string;
  tables: ExtractedTable[];
}

export async function handleExtractContent(
  tabId: number,
  args: ExtractContentArgs,
): Promise<ExtractContentResult> {
  if (!args || !VALID_SCOPES.has(args.scope)) {
    throw new ExtensionError(
      "ERR_INVALID_PARAMS",
      `browser_extract_content requires scope in (main_content, user_selection, tables, html, links); got ${String(args?.scope)}`,
    );
  }

  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab) {
    throw new ExtensionError("ERR_NOT_FOUND", `Tab ${tabId} not found`);
  }
  const url = tab.pendingUrl || tab.url || "";
  if (isRestrictedUrl(url)) {
    throw new ExtensionError(
      "ERR_RESTRICTED_URL",
      `Cannot extract content from restricted URL: ${url}`,
    );
  }

  const maxChars = Math.max(500, Math.min(200_000, Math.round(args.maxChars ?? 24_000)));
  const tableFormat = args.tableFormat === "csv" ? "csv" : "markdown";
  const wrapUntrusted = args.wrapUntrusted === true;
  const selector = typeof args.selector === "string" && args.selector.trim() ? args.selector.trim() : undefined;

  const execRes = await chrome.scripting.executeScript({
    target: { tabId },
    world: "ISOLATED",
    func: extractInPage,
    args: [args.scope, tableFormat, selector ?? null],
  });

  const raw = execRes?.[0]?.result as PageExtractionPayload | undefined;
  if (!raw) {
    throw new ExtensionError("ERR_INTERNAL", `Content extraction returned empty result for tab ${tabId}`);
  }

  let cleanContent =
    args.scope === "html"
      ? raw.content
      : raw.content
          .split("\n")
          .map((line) => line.trimEnd())
          .filter((line, idx, arr) => line.length > 0 || (idx > 0 && arr[idx - 1].length > 0))
          .join("\n")
          .trim();

  let truncated = false;
  if (cleanContent.length > maxChars) {
    cleanContent = `${cleanContent.slice(0, maxChars)}\n…[truncated]`;
    truncated = true;
  }

  const tables = raw.tables.map((t) => ({
    ...t,
  }));

  let dataBoundaryNonce: string | undefined;
  if (wrapUntrusted && cleanContent.length > 0) {
    const wrapped = wrapUntrustedPageData(cleanContent);
    cleanContent = wrapped.wrapped;
    dataBoundaryNonce = wrapped.nonce;
  }

  return {
    url: raw.url || tab.url || url,
    title: raw.title || tab.title || "",
    scope: args.scope,
    content: cleanContent,
    ...(tables.length > 0 ? { tables } : {}),
    ...(truncated ? { truncated: true } : {}),
    ...(dataBoundaryNonce ? { dataBoundaryNonce } : {}),
  };
}

/** Runs inside target page ISOLATED world. */
export function extractInPage(
  scope: ExtractScope,
  tableFormat: "markdown" | "csv",
  selector?: string | null,
): PageExtractionPayload {
  const url = typeof location !== "undefined" ? location.href : "";
  const title = typeof document !== "undefined" ? document.title : "";

  const isVisible = (el: Element): boolean => {
    if (el.hasAttribute?.("hidden")) return false;
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      try {
        const s = window.getComputedStyle(el);
        if (s.display === "none" || s.visibility === "hidden" || parseFloat(s.opacity) === 0) {
          return false;
        }
        if (s.fontSize && parseFloat(s.fontSize) < 1) return false;
      } catch {
        // ignore
      }
    }
    return true;
  };

  const csvCell = (val: string): string => {
    const cleaned = val.replace(/\s+/g, " ").trim();
    if (/[",\n\r]/.test(cleaned)) {
      return `"${cleaned.replace(/"/g, '""')}"`;
    }
    return cleaned;
  };

  const mdCell = (val: string): string =>
    val.replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();

  const formatRows = (rows: string[][]): string => {
    if (rows.length === 0) return "";
    const maxCols = Math.max(...rows.map((r) => r.length));
    const norm = rows.map((r) => {
      const copy = [...r];
      while (copy.length < maxCols) copy.push("");
      return copy;
    });
    if (tableFormat === "csv") {
      return norm.map((r) => r.map(csvCell).join(",")).join("\n");
    }
    const header = `| ${norm[0].map(mdCell).join(" | ")} |`;
    const sep = `| ${norm[0].map(() => "---").join(" | ")} |`;
    const body = norm.slice(1).map((r) => `| ${r.map(mdCell).join(" | ")} |`);
    return [header, sep, ...body].join("\n");
  };

  if (scope === "user_selection") {
    const sel = typeof window !== "undefined" ? window.getSelection?.()?.toString() ?? "" : "";
    return { url, title, content: sel.trim(), tables: [] };
  }

  const scopeRoot = selector ? document.querySelector(selector) : null;

  if (scope === "html") {
    const target = scopeRoot ?? document.documentElement;
    return {
      url,
      title,
      content: target ? target.outerHTML : "",
      tables: [],
    };
  }

  if (scope === "links") {
    const container = scopeRoot ?? document;
    const anchors = Array.from(container.querySelectorAll("a[href]"));
    const linkLines: string[] = [];
    for (const a of anchors) {
      if (!isVisible(a)) continue;
      const href = (a as HTMLAnchorElement).href || a.getAttribute("href") || "";
      if (!href) continue;
      const text = (a.textContent ?? "").replace(/\s+/g, " ").trim() || href;
      linkLines.push(`- [${text}](${href})`);
    }
    return { url, title, content: linkLines.join("\n"), tables: [] };
  }

  if (scope === "tables") {
    const tables: ExtractedTable[] = [];
    const container = scopeRoot ?? document;
    const tableEls = Array.from(container.querySelectorAll('table, [role="grid"], [role="table"]'));
    for (const el of tableEls) {
      if (!isVisible(el)) continue;
      const rows: string[][] = [];
      const caption = el.querySelector?.("caption")?.textContent?.trim() || el.getAttribute?.("aria-label") || undefined;

      if (el.tagName === "TABLE") {
        const trs = Array.from(el.querySelectorAll("tr"));
        for (const tr of trs) {
          if (!isVisible(tr)) continue;
          const cells = Array.from(tr.querySelectorAll("th, td")).map(
            (c) => (c.textContent ?? "").replace(/\s+/g, " ").trim(),
          );
          if (cells.some((c) => c.length > 0)) {
            rows.push(cells);
          }
        }
      } else {
        const gridRows = Array.from(el.querySelectorAll('[role="row"]'));
        for (const gr of gridRows) {
          if (!isVisible(gr)) continue;
          const cells = Array.from(gr.querySelectorAll('[role="columnheader"], [role="rowheader"], [role="gridcell"], [role="cell"]')).map(
            (c) => (c.textContent ?? "").replace(/\s+/g, " ").trim(),
          );
          if (cells.some((c) => c.length > 0)) {
            rows.push(cells);
          }
        }
      }

      if (rows.length > 0) {
        const colCount = Math.max(...rows.map((r) => r.length));
        tables.push({
          ...(caption ? { caption } : {}),
          rowCount: rows.length,
          colCount,
          format: tableFormat,
          content: formatRows(rows),
        });
      }
    }

    const combined = tables
      .map((t, idx) => `${t.caption ? `### ${t.caption}\n` : `### Table ${idx + 1}\n`}${t.content}`)
      .join("\n\n");
    return { url, title, content: combined, tables };
  }

  // scope === "main_content"
  const root =
    scopeRoot ??
    document.querySelector("main") ??
    document.querySelector("article") ??
    document.querySelector('[role="main"]') ??
    document.body ??
    document.documentElement;

  const SKIP_TAGS = new Set([
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "NAV",
    "FOOTER",
    "ASIDE",
    "SVG",
    "CANVAS",
    "TEMPLATE",
  ]);
  const lines: string[] = [];

  const walk = (node: Element): void => {
    const tag = (node.tagName ?? "").toUpperCase();
    if (SKIP_TAGS.has(tag)) return;
    if (node.id === "__wb-som-overlay" || node.id === "__wb-handover-banner") return;
    if (!isVisible(node)) return;

    if (/^H[1-6]$/.test(tag)) {
      const level = Number(tag[1]);
      const text = (node.textContent ?? "").replace(/\s+/g, " ").trim();
      if (text) lines.push(`${"#".repeat(level)} ${text}`);
      return;
    }
    if (tag === "P" || tag === "BLOCKQUOTE") {
      const text = (node.textContent ?? "").replace(/\s+/g, " ").trim();
      if (text) lines.push(tag === "BLOCKQUOTE" ? `> ${text}` : text);
      return;
    }
    if (tag === "LI") {
      const text = (node.textContent ?? "").replace(/\s+/g, " ").trim();
      if (text) lines.push(`- ${text}`);
      return;
    }
    if (tag === "PRE") {
      const text = (node.textContent ?? "").trim();
      if (text) lines.push(`\`\`\`\n${text}\n\`\`\``);
      return;
    }

    const children = node.children;
    if (!children || children.length === 0) {
      const text = (node.textContent ?? "").replace(/\s+/g, " ").trim();
      if (text) lines.push(text);
      return;
    }
    for (let i = 0; i < children.length; i++) {
      walk(children[i]);
    }
  };

  if (root) {
    walk(root);
  }

  return {
    url,
    title,
    content: lines.join("\n\n"),
    tables: [],
  };
}
