/**
 * WorkBuddy Extension — Service Worker (Chrome MV3)
 *
 * Responsibilities:
 *  - Maintain the Native Messaging port to wb-bridge with triple keepalive
 *  - Enforce Tab Group workspace authorization scope (TabAuthManager)
 *  - Dispatch all action requests from wb-bridge to CDP / Stealth handlers
 *  - Support real-time request cancellation (control: cancel_request)
 *  - Track transient events, downloads, and active HITL handovers
 *  - Serve Side Panel console commands & push events back to wb-bridge
 */

import { CdpManager } from "./cdp-manager";
import { ElementRegistry, elementRegistry as sharedElementRegistry } from "./element-registry";
import { handleEvalJS } from "./handlers/eval-js";
import { handleExtractContent } from "./handlers/extract-content";
import { handleHandover } from "./handlers/handover";
import { handleInteract } from "./handlers/interact";
import { handleNetwork } from "./handlers/network";
import { handleScanVirtualList } from "./handlers/scan-virtual-list";
import { handleSnapshot } from "./handlers/snapshot";
import { handleStealthDiff, handleStealthResolve } from "./handlers/stealth";
import { handleTabs } from "./handlers/tabs";
import { handleUpload } from "./handlers/upload";
import { NetworkMonitor } from "./network-monitor";
import { detectRiskFromUrl } from "./risk/rules";
import { TabAuthManager, tabAuthManager as sharedTabAuthManager, type AuthScopeMode } from "./tab-auth";
import { TransientEventBuffer } from "./transient-events";
import {
  DATAPLANE_HOST,
  DATAPLANE_ROUTE_HANDOVER_COMPLETE,
  DEFAULT_TIMEOUT_MS,
  ExtensionError,
  HEADER_TOKEN,
  KEEPALIVE_ALARM_PERIOD_MINUTES,
  KEEPALIVE_INTERVAL_MS,
  NATIVE_HOST_NAME,
  isNativeControl,
  isNativeDataPlaneConfig,
  isNativePing,
  isNativePong,
  isNativeRequest,
  toDomainError,
  type NativeAction,
  type NativeDataPlaneConfig,
  type NativeFrame,
  type NativeRequest,
} from "./types/protocol";

export const KEEPALIVE_ALARM_NAME = "wb-keepalive" as const;

const TAB_SCOPED_ACTIONS: ReadonlySet<NativeAction> = new Set<NativeAction>([
  "snapshot",
  "interact",
  "eval_js",
  "network",
  "upload",
  "handover",
  "stealth_resolve",
  "stealth_diff",
  "scan_virtual_list",
  "extract_content",
]);

const AUTH_ENFORCED_ACTIONS: ReadonlySet<NativeAction> = new Set<NativeAction>([
  "snapshot",
  "interact",
  "eval_js",
  "network",
  "upload",
  "stealth_resolve",
  "stealth_diff",
  "scan_virtual_list",
  "extract_content",
]);

export interface ActiveHandoverState {
  handoverId: string;
  tabId: number;
  reason: string;
  url?: string;
  startedAt: number;
}

export interface ActivityLogEntry {
  ts: number;
  kind: "action" | "risk" | "handover" | "system";
  summary: string;
}

export interface ServiceWorkerDeps {
  cdpManager?: CdpManager;
  networkMonitor?: NetworkMonitor;
  elementRegistry?: ElementRegistry;
  tabAuth?: TabAuthManager;
  transientBuffer?: TransientEventBuffer;
}

export interface ServiceWorkerRuntime {
  cdpManager: CdpManager;
  networkMonitor: NetworkMonitor;
  elementRegistry: ElementRegistry;
  tabAuth: TabAuthManager;
  transientBuffer: TransientEventBuffer;
  connectNative: () => chrome.runtime.Port;
  ensureNativePort: () => chrome.runtime.Port;
  sendToNative: (frame: NativeFrame) => void;
  onNativeMessage: (raw: unknown) => Promise<void>;
  handleActionRequest: (req: NativeRequest) => Promise<void>;
  getNativePort: () => chrome.runtime.Port | null;
  getDataPlaneConfig: () => NativeDataPlaneConfig | null;
  dispose: () => void;
}

export function createServiceWorker(
  deps: ServiceWorkerDeps = {},
): ServiceWorkerRuntime {
  const cdpManager =
    deps.cdpManager ??
    new CdpManager({ lazyRuntime: true, focusEmulation: true });
  const networkMonitor = deps.networkMonitor ?? new NetworkMonitor(cdpManager);
  const registry = deps.elementRegistry ?? sharedElementRegistry;
  const tabAuth = deps.tabAuth ?? sharedTabAuthManager;
  const transientBuffer = deps.transientBuffer ?? new TransientEventBuffer(cdpManager);

  const unsubscribeRegistry = cdpManager.onDetach((tabId) => {
    registry.clearTab(tabId);
  });

  const unsubscribeAuth = tabAuth.onChange(() => {
    if (nativePort !== null) {
      sendToNative({
        type: "event",
        event: "tabs_changed",
        payload: {
          scopeMode: tabAuth.getMode(),
          authorizedTabIds: tabAuth.getAuthorizedTabIds(),
        },
      });
    }
  });

  let nativePort: chrome.runtime.Port | null = null;
  let dataplaneConfig: NativeDataPlaneConfig | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;
  let maxActionsPerMinute = 0;
  let blockHighRisk = false;
  let activeHandover: ActiveHandoverState | null = null;
  const reportedRisks = new Set<string>();
  const canceledReqIds = new Set<string>();
  const activityLog: ActivityLogEntry[] = [];

  function pushLog(kind: ActivityLogEntry["kind"], summary: string): void {
    activityLog.unshift({ ts: Date.now(), kind, summary });
    if (activityLog.length > 40) {
      activityLog.pop();
    }
  }

  function emitRiskDetected(
    tabId: number | undefined,
    reason: string,
    url?: string,
  ): boolean {
    if (nativePort === null) return false;
    const key = `${tabId ?? ""}::${reason}::${url ?? ""}`;
    if (reportedRisks.has(key)) return true;
    reportedRisks.add(key);
    pushLog("risk", `Risk detected (${reason}) ${url ?? ""}`);
    sendToNative({
      type: "event",
      event: "risk_detected",
      ...(typeof tabId === "number" ? { tabId } : {}),
      payload: {
        reason,
        ...(url ? { url } : {}),
      },
    });
    return true;
  }

  const onTabUpdated = (
    tabId: number,
    changeInfo: chrome.tabs.OnUpdatedInfo,
    tab?: chrome.tabs.Tab,
  ): void => {
    const url = changeInfo.url || tab?.url;
    if (!url || nativePort === null) return;
    const match = detectRiskFromUrl(url);
    if (!match) return;
    emitRiskDetected(tabId, match.reason, url);
  };

  const onDownloadChanged = (delta: chrome.downloads.DownloadDelta): void => {
    if (nativePort === null || typeof delta.id !== "number") return;
    if (!delta.state?.current && !delta.filename?.current) return;
    if (typeof chrome !== "undefined" && typeof chrome.downloads?.search === "function") {
      chrome.downloads.search({ id: delta.id }, (items) => {
        const item = items?.[0];
        if (!item) return;
        sendToNative({
          type: "event",
          event: "download_updated",
          payload: {
            id: item.id,
            filename: item.filename || delta.filename?.current || "",
            url: item.url || "",
            state: item.state || delta.state?.current || "in_progress",
            bytes: item.totalBytes || item.bytesReceived || 0,
            updatedAt: Date.now(),
          },
        });
      });
    }
  };

  const onAlarm = (alarm: chrome.alarms.Alarm): void => {
    if (alarm.name === KEEPALIVE_ALARM_NAME) {
      ensureNativePort();
    }
  };

  const onRuntimeMessage = (
    msg: unknown,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response?: unknown) => void,
  ): boolean => {
    if (typeof msg !== "object" || msg === null) return false;
    const m = msg as Record<string, unknown>;

    if (m.type === "wb_risk_detected" && typeof m.reason === "string" && m.reason.length > 0) {
      const tabId = sender?.tab?.id;
      const url =
        typeof m.url === "string" && m.url.length > 0
          ? m.url
          : sender?.tab?.url;
      const forwarded = emitRiskDetected(tabId, m.reason, url);
      sendResponse?.({ ok: true, forwarded });
      return false;
    }

    if (m.type === "wb_transient_event" && typeof m.message === "string") {
      const tabId = sender?.tab?.id;
      if (typeof tabId === "number") {
        transientBuffer.push(tabId, {
          kind: m.kind === "toast" ? "toast" : "toast",
          message: m.message,
          timestamp: Date.now(),
        });
      }
      sendResponse?.({ ok: true });
      return false;
    }

    // ── Side Panel Control Console RPCs ──────────────────────────────────────
    if (m.type === "wb_panel_get_state") {
      void (async () => {
        const tabs =
          typeof chrome !== "undefined" && chrome.tabs?.query
            ? await chrome.tabs.query({}).catch(() => [])
            : [];
        sendResponse({
          ok: true,
          connected: nativePort !== null,
          scopeMode: tabAuth.getMode(),
          authorizedTabIds: tabAuth.getAuthorizedTabIds(),
          activeHandover,
          reportedRiskCount: reportedRisks.size,
          maxActionsPerMinute,
          blockHighRisk,
          activityLog: activityLog.slice(0, 20),
          tabs: tabs.map((t) => ({
            tabId: t.id ?? 0,
            title: t.title ?? "",
            url: t.url ?? "",
            active: Boolean(t.active),
            authorized: typeof t.id === "number" ? tabAuth.isExplicitlyAuthorized(t.id) : false,
          })),
        });
      })();
      return true;
    }

    if (m.type === "wb_panel_set_auth_mode") {
      const mode: AuthScopeMode = m.mode === "workspace_only" ? "workspace_only" : "all";
      tabAuth.setMode(mode);
      pushLog("system", `Authorization scope changed to ${mode}`);
      sendResponse({ ok: true, mode });
      return false;
    }

    if (m.type === "wb_panel_authorize_tab" && typeof m.tabId === "number") {
      void tabAuth.authorizeTab(m.tabId).then(() => {
        pushLog("system", `Authorized tab #${m.tabId}`);
        sendResponse({ ok: true });
      });
      return true;
    }

    if (m.type === "wb_panel_unauthorize_tab" && typeof m.tabId === "number") {
      void tabAuth.unauthorizeTab(m.tabId).then(async () => {
        await cdpManager.detach(m.tabId as number);
        pushLog("system", `Removed tab #${m.tabId} from workspace`);
        sendResponse({ ok: true });
      });
      return true;
    }

    if (m.type === "wb_panel_share_context" && typeof m.tabId === "number") {
      void (async () => {
        let url = "";
        let title = "";
        let selection = "";
        try {
          const cs = (await chrome.tabs.sendMessage(m.tabId as number, {
            type: "wb_get_shared_context",
          })) as { url?: string; title?: string; selection?: string } | undefined;
          url = cs?.url ?? "";
          title = cs?.title ?? "";
          selection = cs?.selection ?? "";
        } catch {
          const tab = await chrome.tabs.get(m.tabId as number).catch(() => undefined);
          url = tab?.url ?? "";
          title = tab?.title ?? "";
        }
        sendToNative({
          type: "event",
          event: "context_shared",
          tabId: m.tabId as number,
          payload: {
            tabId: m.tabId,
            url,
            title,
            selection,
            sharedAt: Date.now(),
          },
        });
        pushLog("system", `Shared page context from tab #${m.tabId}`);
        sendResponse({ ok: true, url, title, selectionLength: selection.length });
      })();
      return true;
    }

    if (m.type === "wb_panel_reset_circuit") {
      reportedRisks.clear();
      sendToNative({
        type: "event",
        event: "risk_circuit_reset",
        payload: {
          ...(typeof m.url === "string" ? { url: m.url } : {}),
          ...(typeof m.tabId === "number" ? { tabId: m.tabId } : {}),
        },
      });
      pushLog("risk", "Risk circuit breaker reset by user");
      sendResponse({ ok: true });
      return false;
    }

    if (m.type === "wb_panel_update_budget") {
      maxActionsPerMinute =
        typeof m.maxActionsPerMinute === "number" && m.maxActionsPerMinute >= 0
          ? Math.round(m.maxActionsPerMinute)
          : 0;
      if (typeof m.blockHighRisk === "boolean") {
        blockHighRisk = m.blockHighRisk;
      }
      sendToNative({
        type: "event",
        event: "budget_updated",
        payload: { maxActionsPerMinute, blockHighRisk },
      });
      pushLog("system", `Security policy updated (budget=${maxActionsPerMinute}/min, blockHighRisk=${blockHighRisk})`);
      sendResponse({ ok: true });
      return false;
    }

    if (m.type === "wb_panel_complete_handover") {
      void (async () => {
        const handoverId =
          typeof m.handoverId === "string" && m.handoverId
            ? m.handoverId
            : activeHandover?.handoverId;
        if (!handoverId || !dataplaneConfig) {
          sendResponse({ ok: false, error: "No active handover or dataplane" });
          return;
        }
        const resumed = m.resumed !== false;
        const note = typeof m.note === "string" ? m.note : "";
        try {
          const resp = await fetch(
            `http://${DATAPLANE_HOST}:${dataplaneConfig.port}${DATAPLANE_ROUTE_HANDOVER_COMPLETE}`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${dataplaneConfig.token}`,
                [HEADER_TOKEN]: dataplaneConfig.token,
              },
              body: JSON.stringify({ handoverId, resumed, note }),
            },
          );
          if (!resp.ok) {
            sendResponse({ ok: false, error: `HTTP ${resp.status}` });
            return;
          }
          if (activeHandover?.tabId !== undefined) {
            void chrome.scripting
              ?.executeScript?.({
                target: { tabId: activeHandover.tabId },
                world: "ISOLATED",
                func: () => document.getElementById("__wb-handover-banner")?.remove(),
              })
              .catch(() => {});
          }
          activeHandover = null;
          if (resumed) {
            reportedRisks.clear();
          }
          pushLog("handover", resumed ? `Handover ${handoverId} resumed` : `Handover ${handoverId} rejected`);
          sendResponse({ ok: true });
        } catch (err) {
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      })();
      return true;
    }

    return false;
  };

  function connectNative(): chrome.runtime.Port {
    const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    nativePort = port;

    port.onMessage.addListener((raw: unknown) => {
      void onNativeMessage(raw);
    });

    port.onDisconnect.addListener(() => {
      if (nativePort !== port) {
        return;
      }
      nativePort = null;
      console.warn(
        "[wb] native port disconnected:",
        chrome.runtime?.lastError?.message,
      );
      void cdpManager.detachAll().catch((err) => {
        console.error("[wb] detachAll on disconnect failed:", err);
      });
    });

    return port;
  }

  function ensureNativePort(): chrome.runtime.Port {
    if (!nativePort) {
      return connectNative();
    }
    return nativePort;
  }

  function sendToNative(frame: NativeFrame): void {
    try {
      ensureNativePort().postMessage(frame);
    } catch (e) {
      console.error("[wb] sendToNative failed:", e);
      nativePort = null;
    }
  }

  async function onNativeMessage(raw: unknown): Promise<void> {
    if (isNativePing(raw)) {
      sendToNative({ type: "pong" });
      return;
    }

    if (isNativePong(raw)) {
      return;
    }

    if (isNativeDataPlaneConfig(raw)) {
      dataplaneConfig = raw;
      console.info("[wb] dataplane configured port:", raw.port);
      return;
    }

    if (isNativeControl(raw)) {
      if (raw.action === "detach_all") {
        await cdpManager.detachAll();
        return;
      }
      if (raw.action === "cancel_request" && raw.reqId) {
        canceledReqIds.add(raw.reqId);
        pushLog("system", `Canceled request ${raw.reqId}`);
        return;
      }
      return;
    }

    if (!isNativeRequest(raw)) {
      console.warn("[wb] unknown native frame:", raw);
      return;
    }

    try {
      await handleActionRequest(raw);
    } catch (err) {
      console.error("[wb] unhandled error in", raw.action, err);
      sendToNative({
        type: "resp",
        reqId: raw.reqId,
        ok: false,
        error: toDomainError(err),
      });
    }
  }

  async function handleActionRequest(req: NativeRequest): Promise<void> {
    const { reqId, action, tabId, payload } = req;
    const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const isCanceled = () => canceledReqIds.has(reqId);

    const invokeHandler = async (): Promise<unknown> => {
      switch (action) {
        case "snapshot":
          return handleSnapshot(
            tabId as number,
            (payload ?? {}) as Parameters<typeof handleSnapshot>[1],
            cdpManager,
            networkMonitor,
            dataplaneConfig,
            reqId,
            registry,
            transientBuffer,
          );
        case "interact":
          return handleInteract(
            tabId as number,
            payload as Parameters<typeof handleInteract>[1],
            cdpManager,
            networkMonitor,
            timeoutMs,
            registry,
            {
              transientBuffer,
              dataplane: dataplaneConfig,
              reqId,
              isCanceled,
            },
          );
        case "eval_js":
          return handleEvalJS(
            tabId as number,
            payload as Parameters<typeof handleEvalJS>[1],
            cdpManager,
          );
        case "network":
          return handleNetwork(
            tabId as number,
            payload as Parameters<typeof handleNetwork>[1],
            networkMonitor,
            dataplaneConfig,
          );
        case "upload":
          return handleUpload(
            tabId as number,
            payload as Parameters<typeof handleUpload>[1],
            cdpManager,
            registry,
          );
        case "tabs":
          return handleTabs(
            payload as Parameters<typeof handleTabs>[0],
            cdpManager,
            tabAuth,
          );
        case "handover": {
          const hoPayload = payload as Parameters<typeof handleHandover>[1];
          const res = await handleHandover(
            tabId as number,
            hoPayload,
            sendToNative,
            dataplaneConfig,
          );
          activeHandover = {
            handoverId: hoPayload?.handoverId || `ho-${Date.now()}`,
            tabId: tabId as number,
            reason: hoPayload?.reason || "Manual intervention required",
            startedAt: Date.now(),
          };
          pushLog("handover", `Handover requested on tab #${tabId}: ${activeHandover.reason}`);
          return res;
        }
        case "stealth_resolve":
          return handleStealthResolve(
            tabId as number,
            (payload ?? {}) as Parameters<typeof handleStealthResolve>[1],
          );
        case "stealth_diff":
          return handleStealthDiff(
            tabId as number,
            (payload ?? {}) as Parameters<typeof handleStealthDiff>[1],
            timeoutMs,
          );
        case "scan_virtual_list":
          return handleScanVirtualList(
            tabId as number,
            (payload ?? {}) as Parameters<typeof handleScanVirtualList>[1],
            isCanceled,
          );
        case "extract_content":
          return handleExtractContent(
            tabId as number,
            (payload ?? {}) as Parameters<typeof handleExtractContent>[1],
          );
        default:
          throw new ExtensionError(
            "ERR_INVALID_PARAMS",
            `Unknown action: ${String(action)}`,
          );
      }
    };

    let result: unknown;
    try {
      if (TAB_SCOPED_ACTIONS.has(action) && typeof tabId !== "number") {
        throw new ExtensionError(
          "ERR_INVALID_PARAMS",
          `Action '${action}' requires numeric tabId`,
        );
      }

      if (AUTH_ENFORCED_ACTIONS.has(action) && typeof tabId === "number") {
        tabAuth.assertAuthorized(tabId);
      }

      pushLog("action", `${action}${typeof tabId === "number" ? ` (tab #${tabId})` : ""}`);

      try {
        result = await invokeHandler();
      } catch (firstErr: unknown) {
        // If debugger was externally/silently detached without firing onDetach,
        // CdpManager has now cleared its cached state — retry once cleanly.
        if (
          typeof tabId === "number" &&
          firstErr instanceof ExtensionError &&
          firstErr.code === "ERR_CDP_DETACHED"
        ) {
          result = await invokeHandler();
        } else {
          throw firstErr;
        }
      }

      sendToNative({ type: "resp", reqId, ok: true, payload: result });
    } catch (err: unknown) {
      sendToNative({
        type: "resp",
        reqId,
        ok: false,
        error: toDomainError(err),
      });
    } finally {
      canceledReqIds.delete(reqId);
    }
  }

  // ── Triple Keepalive ───────────────────────────────────────────────────────
  if (typeof chrome !== "undefined" && typeof chrome.runtime?.connectNative === "function") {
    connectNative();
  }

  heartbeatTimer = setInterval(() => {
    if (!disposed && nativePort !== null) {
      sendToNative({ type: "ping" });
    }
  }, KEEPALIVE_INTERVAL_MS);

  if (typeof chrome !== "undefined" && chrome.alarms) {
    chrome.alarms.create?.(KEEPALIVE_ALARM_NAME, {
      periodInMinutes: KEEPALIVE_ALARM_PERIOD_MINUTES,
    });
    chrome.alarms.onAlarm?.addListener(onAlarm);
  }

  if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener?.(onRuntimeMessage);
  }

  if (typeof chrome !== "undefined" && chrome.tabs?.onUpdated) {
    chrome.tabs.onUpdated.addListener?.(onTabUpdated);
  }

  if (typeof chrome !== "undefined" && chrome.downloads?.onChanged) {
    chrome.downloads.onChanged.addListener?.(onDownloadChanged);
  }

  if (typeof chrome !== "undefined" && typeof chrome.sidePanel?.setPanelBehavior === "function") {
    void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (typeof chrome !== "undefined" && chrome.alarms?.onAlarm) {
      chrome.alarms.onAlarm.removeListener(onAlarm);
    }
    if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
      chrome.runtime.onMessage.removeListener?.(onRuntimeMessage);
    }
    if (typeof chrome !== "undefined" && chrome.tabs?.onUpdated) {
      chrome.tabs.onUpdated.removeListener?.(onTabUpdated);
    }
    if (typeof chrome !== "undefined" && chrome.downloads?.onChanged) {
      chrome.downloads.onChanged.removeListener?.(onDownloadChanged);
    }
    reportedRisks.clear();
    canceledReqIds.clear();
    unsubscribeRegistry();
    unsubscribeAuth();
    transientBuffer.dispose();
    networkMonitor.dispose();
    cdpManager.dispose();
    nativePort = null;
  }

  return {
    cdpManager,
    networkMonitor,
    elementRegistry: registry,
    tabAuth,
    transientBuffer,
    connectNative,
    ensureNativePort,
    sendToNative,
    onNativeMessage,
    handleActionRequest,
    getNativePort: () => nativePort,
    getDataPlaneConfig: () => dataplaneConfig,
    dispose,
  };
}

let activeRuntime: ServiceWorkerRuntime | null = null;

export function initServiceWorker(
  deps?: ServiceWorkerDeps,
): ServiceWorkerRuntime {
  if (activeRuntime) {
    activeRuntime.dispose();
  }
  activeRuntime = createServiceWorker(deps);
  return activeRuntime;
}

if (typeof chrome !== "undefined" && Boolean(chrome.runtime?.id)) {
  initServiceWorker();
}
