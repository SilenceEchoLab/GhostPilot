/**
 * Network monitor — maintains a per-tab 50-entry circular buffer of XHR/Fetch
 * requests with monotonic sequence watermarks using the CDP Network domain.
 */
import type { CdpManager } from "./cdp-manager";
import {
  ExtensionError,
  NETWORK_BUFFER_CAP,
  isExtensionError,
  type NetworkEntry,
} from "./types/protocol";

export type { NetworkEntry };

interface PendingRequest {
  tabId: number;
  startTime: number;
  url: string;
  method: string;
}

interface SequencedEntry {
  seq: number;
  entry: NetworkEntry;
}

interface InflightBody {
  tabId: number;
  startTime: number;
  entry: NetworkEntry;
}

export class NetworkMonitor {
  private tabBuffers = new Map<number, SequencedEntry[]>();
  private perTabSeq = new Map<number, number>();
  private pendingRequests = new Map<string, PendingRequest>();
  private inflightBodies = new Map<string, InflightBody>();
  private monitoredTabs = new Set<number>();
  private tabOrigins = new Map<number, string>();
  private cdp: CdpManager;
  private unsubscribeDetach: (() => void) | null = null;
  private eventRegistered = false;

  private boundOnEvent = (
    source: chrome.debugger.Debuggee,
    method: string,
    params?: object,
  ): void => {
    if (source.tabId === undefined) return;
    const tabId = source.tabId;
    const p = (params ?? {}) as Record<string, unknown>;

    if (method === "Page.frameNavigated") {
      const frame = p["frame"] as { parentId?: string; url?: string } | undefined;
      if (frame && !frame.parentId && typeof frame.url === "string") {
        const nextOrigin = extractOrigin(frame.url);
        const prevOrigin = this.tabOrigins.get(tabId);
        if (nextOrigin) {
          if (prevOrigin && prevOrigin !== nextOrigin) {
            this.resetTabBufferKeepMonitoring(tabId);
          }
          this.tabOrigins.set(tabId, nextOrigin);
        }
      }
      return;
    }

    if (method === "Network.requestWillBeSent") {
      const req = p["request"] as { url?: string; method?: string } | undefined;
      const reqId = p["requestId"] as string | undefined;
      if (!reqId) return;
      const url = req?.url ?? "";
      if (isStaticAsset(url)) return;
      const existing = this.pendingRequests.get(reqId);
      this.pendingRequests.set(reqId, {
        tabId,
        startTime: existing?.startTime ?? Date.now(),
        url,
        method: req?.method ?? "GET",
      });
      return;
    }

    if (method === "Network.responseReceived") {
      const reqId = p["requestId"] as string | undefined;
      const response = p["response"] as { status?: number } | undefined;
      if (!reqId || !response) return;
      const pending = this.pendingRequests.get(reqId);
      if (!pending) return;
      this.pendingRequests.delete(reqId);

      const entry: NetworkEntry = {
        requestId: reqId,
        method: pending.method,
        url: pending.url,
        status: response.status ?? 0,
        durationMs: Math.max(0, Date.now() - pending.startTime),
      };
      this.pushEntry(pending.tabId, entry);
      this.inflightBodies.set(reqId, {
        tabId: pending.tabId,
        startTime: pending.startTime,
        entry,
      });
      return;
    }

    if (method === "Network.loadingFinished") {
      const reqId = p["requestId"] as string | undefined;
      if (!reqId) return;
      const inflight = this.inflightBodies.get(reqId);
      if (inflight) {
        inflight.entry.durationMs = Math.max(0, Date.now() - inflight.startTime);
        this.inflightBodies.delete(reqId);
      }
      this.pendingRequests.delete(reqId);
      return;
    }

    if (method === "Network.loadingFailed") {
      const reqId = p["requestId"] as string | undefined;
      if (!reqId) return;
      this.inflightBodies.delete(reqId);
      const pending = this.pendingRequests.get(reqId);
      if (!pending) return;
      this.pendingRequests.delete(reqId);

      const entry: NetworkEntry = {
        requestId: reqId,
        method: pending.method,
        url: pending.url,
        status: 0,
        durationMs: Math.max(0, Date.now() - pending.startTime),
      };
      this.pushEntry(pending.tabId, entry);
    }
  };

  constructor(cdp: CdpManager) {
    this.cdp = cdp;
    this.registerCdpEvents();
    this.unsubscribeDetach = this.cdp.onDetach((tabId) => {
      this.clearTab(tabId);
    });
  }

  private registerCdpEvents(): void {
    if (this.eventRegistered || typeof chrome === "undefined") return;
    chrome.debugger?.onEvent?.addListener(this.boundOnEvent);
    this.eventRegistered = true;
  }

  dispose(): void {
    if (this.eventRegistered && typeof chrome !== "undefined") {
      chrome.debugger?.onEvent?.removeListener(this.boundOnEvent);
      this.eventRegistered = false;
    }
    this.unsubscribeDetach?.();
    this.unsubscribeDetach = null;
  }

  async enableForTab(tabId: number): Promise<void> {
    if (this.monitoredTabs.has(tabId)) return;
    await this.cdp.send(tabId, "Network.enable");
    this.monitoredTabs.add(tabId);
    if (!this.tabBuffers.has(tabId)) {
      this.tabBuffers.set(tabId, []);
    }
  }

  clearTab(tabId: number, clearBuffer = false): void {
    this.monitoredTabs.delete(tabId);
    for (const [reqId, pending] of this.pendingRequests.entries()) {
      if (pending.tabId === tabId) {
        this.pendingRequests.delete(reqId);
      }
    }
    for (const [reqId, inflight] of this.inflightBodies.entries()) {
      if (inflight.tabId === tabId) {
        this.inflightBodies.delete(reqId);
      }
    }
    if (clearBuffer) {
      this.tabBuffers.delete(tabId);
      this.perTabSeq.delete(tabId);
      this.tabOrigins.delete(tabId);
    }
  }

  private resetTabBufferKeepMonitoring(tabId: number): void {
    for (const [reqId, pending] of this.pendingRequests.entries()) {
      if (pending.tabId === tabId) {
        this.pendingRequests.delete(reqId);
      }
    }
    for (const [reqId, inflight] of this.inflightBodies.entries()) {
      if (inflight.tabId === tabId) {
        this.inflightBodies.delete(reqId);
      }
    }
    this.tabBuffers.delete(tabId);
  }

  private pushEntry(tabId: number, entry: NetworkEntry): void {
    const nextSeq = (this.perTabSeq.get(tabId) ?? 0) + 1;
    this.perTabSeq.set(tabId, nextSeq);

    let buf = this.tabBuffers.get(tabId);
    if (!buf) {
      buf = [];
      this.tabBuffers.set(tabId, buf);
    }
    buf.push({ seq: nextSeq, entry });
    if (buf.length > NETWORK_BUFFER_CAP) {
      const evicted = buf.shift();
      if (evicted) {
        this.inflightBodies.delete(evicted.entry.requestId);
      }
    }
  }

  getEntries(tabId: number): NetworkEntry[] {
    return (this.tabBuffers.get(tabId) ?? []).map((item) => ({ ...item.entry }));
  }

  getWatermark(tabId: number): number {
    return this.perTabSeq.get(tabId) ?? 0;
  }

  getEntriesSince(tabId: number, watermark: number): NetworkEntry[] {
    return (this.tabBuffers.get(tabId) ?? [])
      .filter((item) => item.seq > watermark)
      .map((item) => ({ ...item.entry }));
  }

  getPendingCount(tabId?: number): number {
    if (tabId === undefined) return this.pendingRequests.size;
    let count = 0;
    for (const p of this.pendingRequests.values()) {
      if (p.tabId === tabId) count++;
    }
    return count;
  }

  async getResponseBody(
    tabId: number,
    requestId: string,
  ): Promise<{ body: string; base64Encoded: boolean }> {
    try {
      return await this.cdp.send<{ body: string; base64Encoded: boolean }>(
        tabId,
        "Network.getResponseBody",
        { requestId },
      );
    } catch (err) {
      if (isExtensionError(err)) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      if (/no resource|no data found|not found/i.test(msg)) {
        throw new ExtensionError("ERR_NOT_FOUND", msg);
      }
      throw err;
    }
  }
}

function isStaticAsset(url: string): boolean {
  return /\.(png|jpg|jpeg|gif|svg|ico|woff2?|ttf|eot|css|map)(\?|$)/i.test(url);
}

function extractOrigin(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (u.origin && u.origin !== "null") {
      return u.origin;
    }
  } catch {
    // Ignore non-hierarchical or malformed URLs
  }
  return "";
}
