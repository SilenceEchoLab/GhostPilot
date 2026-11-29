/**
 * Transient Event & Native JS Dialog Buffer (P1).
 *
 * Captures ephemeral events between Agent steps so nothing is missed:
 *  - Page.javascriptDialogOpening (alert/confirm/prompt) -> tracks pending dialog
 *  - Runtime.consoleAPICalled (error) -> captures console errors
 *  - Network.loadingFailed -> captures failed XHR/fetch errors
 *  - Content script role="alert"/status DOM toasts -> pushed via wb_transient_event
 */
import type { CdpManager } from "./cdp-manager";
import type { PendingDialog, TransientEvent } from "./types/protocol";

const MAX_EVENTS_PER_TAB = 30;

export class TransientEventBuffer {
  private eventsByTab = new Map<number, TransientEvent[]>();
  private pendingDialogs = new Map<number, PendingDialog>();
  private cdp: CdpManager;
  private eventRegistered = false;
  private unsubscribeDetach: (() => void) | null = null;

  private boundOnEvent = (
    source: chrome.debugger.Debuggee,
    method: string,
    params?: object,
  ): void => {
    if (source.tabId === undefined) return;
    const tabId = source.tabId;
    const p = (params ?? {}) as Record<string, unknown>;

    if (method === "Page.javascriptDialogOpening") {
      const dialog: PendingDialog = {
        type: String(p["type"] ?? "alert"),
        message: String(p["message"] ?? ""),
        ...(typeof p["url"] === "string" ? { url: p["url"] } : {}),
      };
      this.pendingDialogs.set(tabId, dialog);
      this.push(tabId, {
        kind: "dialog",
        message: `[${dialog.type}] ${dialog.message}`,
        timestamp: Date.now(),
      });
      return;
    }

    if (method === "Page.javascriptDialogClosed") {
      this.pendingDialogs.delete(tabId);
      return;
    }

    if (method === "Runtime.consoleAPICalled") {
      const level = String(p["type"] ?? "");
      if (level === "error" || level === "assert") {
        const args = Array.isArray(p["args"])
          ? (p["args"] as Array<{ value?: unknown; description?: string }>)
          : [];
        const text = args
          .map((a) =>
            a.value !== undefined ? String(a.value) : (a.description ?? ""),
          )
          .filter(Boolean)
          .join(" ")
          .slice(0, 240);
        if (text) {
          this.push(tabId, {
            kind: "console_error",
            message: text,
            timestamp: Date.now(),
          });
        }
      }
      return;
    }

    if (method === "Network.loadingFailed") {
      const errorText = String(p["errorText"] ?? "");
      const canceled = Boolean(p["canceled"]);
      if (errorText && !canceled) {
        this.push(tabId, {
          kind: "network_error",
          message: errorText.slice(0, 200),
          timestamp: Date.now(),
        });
      }
    }
  };

  constructor(cdp: CdpManager) {
    this.cdp = cdp;
    if (typeof chrome !== "undefined" && chrome.debugger?.onEvent) {
      chrome.debugger.onEvent.addListener(this.boundOnEvent);
      this.eventRegistered = true;
    }
    this.unsubscribeDetach = this.cdp.onDetach((tabId) => {
      this.pendingDialogs.delete(tabId);
    });
  }

  dispose(): void {
    if (this.eventRegistered && typeof chrome !== "undefined") {
      chrome.debugger?.onEvent?.removeListener(this.boundOnEvent);
      this.eventRegistered = false;
    }
    this.unsubscribeDetach?.();
    this.unsubscribeDetach = null;
  }

  push(tabId: number, event: TransientEvent): void {
    let list = this.eventsByTab.get(tabId);
    if (!list) {
      list = [];
      this.eventsByTab.set(tabId, list);
    }
    // Deduplicate identical consecutive toast messages within 1.5s
    const last = list[list.length - 1];
    if (
      last &&
      last.kind === event.kind &&
      last.message === event.message &&
      event.timestamp - last.timestamp < 1500
    ) {
      return;
    }
    list.push(event);
    if (list.length > MAX_EVENTS_PER_TAB) {
      list.shift();
    }
  }

  drain(tabId: number): TransientEvent[] {
    const list = this.eventsByTab.get(tabId);
    if (!list || list.length === 0) return [];
    this.eventsByTab.set(tabId, []);
    return list;
  }

  getPendingDialog(tabId: number): PendingDialog | undefined {
    return this.pendingDialogs.get(tabId);
  }

  clearPendingDialog(tabId: number): void {
    this.pendingDialogs.delete(tabId);
  }
}
