/**
 * Shared Chrome window visibility helper for handlers that require non-minimized
 * viewport geometry (OS-level stealth input, visible-tab screenshots, handover).
 */

const RESTORE_SETTLE_MS = 50;

export async function ensureWindowVisibleAndFocused(
  windowId: number | undefined,
  focus = true,
): Promise<void> {
  if (typeof windowId !== "number" || typeof chrome === "undefined" || !chrome.windows?.update) {
    return;
  }

  let isMinimized = false;
  if (typeof chrome.windows.get === "function") {
    try {
      const win = await chrome.windows.get(windowId);
      isMinimized = win?.state === "minimized";
    } catch {
      // Ignore query failures and fall back to best-effort focus update below.
    }
  }

  if (isMinimized) {
    try {
      await chrome.windows.update(windowId, {
        state: "normal",
        ...(focus ? { focused: true } : {}),
      });
      await new Promise((resolve) => setTimeout(resolve, RESTORE_SETTLE_MS));
    } catch {
      // Headless / restricted window manager environments may disallow state change.
    }
    return;
  }

  if (!focus) {
    return;
  }

  try {
    await chrome.windows.update(windowId, { focused: true });
  } catch {
    // Headless / unfocused window environments may reject focus.
  }
}
