import {
  ExtensionError,
  type HandoverCommandPayload,
  type HandoverResult,
  type NativeDataPlaneConfig,
  type NativeFrame,
} from "../types/protocol";
import { ensureWindowVisibleAndFocused } from "./window-utils";

export async function handleHandover(
  tabId: number,
  args: HandoverCommandPayload,
  sendToNative: (frame: NativeFrame) => void,
  _dataplane: NativeDataPlaneConfig | null,
): Promise<{ ok: boolean } | HandoverResult> {
  if (!args || typeof args.reason !== "string" || args.reason.trim().length === 0) {
    throw new ExtensionError(
      "ERR_INVALID_PARAMS",
      "browser_handover requires a non-empty reason string",
    );
  }

  const handoverId = args.handoverId || `ho-${Date.now()}`;

  let tab: chrome.tabs.Tab | undefined;
  try {
    tab = await chrome.tabs.update(tabId, { active: true });
    if (!tab) {
      tab = await chrome.tabs.get(tabId);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ExtensionError("ERR_NOT_FOUND", msg || `Tab ${tabId} not found`);
  }

  if (!tab) {
    throw new ExtensionError("ERR_NOT_FOUND", `Tab ${tabId} not found`);
  }

  await ensureWindowVisibleAndFocused(tab.windowId, true);

  // Render a non-blocking visual takeover indicator in isolated world (best-effort)
  if (typeof chrome.scripting?.executeScript === "function") {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        world: "ISOLATED",
        func: (reason: string, hid: string) => {
          if (typeof document === "undefined") return;
          const id = "__wb-handover-banner";
          document.getElementById(id)?.remove();
          const root = document.body ?? document.documentElement;
          if (!root) return;
          const banner = document.createElement("div");
          banner.id = id;
          banner.setAttribute("data-wb-handover-id", hid);
          banner.textContent = `GhostPilot Handover: ${reason}`;
          banner.style.position = "fixed";
          banner.style.top = "0";
          banner.style.left = "0";
          banner.style.right = "0";
          banner.style.zIndex = "2147483646";
          banner.style.background = "#f59e0b";
          banner.style.color = "#111827";
          banner.style.fontSize = "12px";
          banner.style.fontWeight = "600";
          banner.style.padding = "4px 10px";
          banner.style.pointerEvents = "none";
          root.appendChild(banner);
        },
        args: [args.reason, handoverId],
      });
    } catch {
      // Restricted or navigating page; ignore visual banner failure
    }
  }

  // Notify wb-bridge about the handover request via async NativeEvent
  sendToNative({
    type: "event",
    event: "handover_requested",
    tabId,
    payload: {
      handoverId,
      tabId,
      reason: args.reason,
      ...(tab.url ? { url: tab.url } : {}),
    },
  });

  // Return acknowledgement immediately; wb-bridge suspends the MCP call on
  // DataPlane.WaitHandover(handoverId) until POST /ipc/handover_complete arrives.
  return {
    ok: true,
    status: "completed",
    handoverId,
    tabId,
  };
}
