/**
 * Clipboard Handler (`browser_clipboard`) — reads or writes text to the OS clipboard
 * via the target or active tab's focused document (falling back to navigator.clipboard).
 */
import { ExtensionError, type ClipboardArgs } from "../types/protocol";
import { requireString, requireValidTab } from "./api-helpers";

export async function handleClipboard(args: ClipboardArgs): Promise<unknown> {
  if (args?.action !== "read" && args?.action !== "write") {
    throw new ExtensionError(
      "ERR_INVALID_PARAMS",
      `browser_clipboard requires action in (read, write); got ${String(args?.action)}`,
    );
  }

  let tabId = args.tabId;
  if (typeof tabId !== "number") {
    const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    tabId = activeTabs[0]?.id;
  }
  if (typeof tabId !== "number") {
    throw new ExtensionError("ERR_NOT_FOUND", "No active tab available for clipboard access");
  }
  await requireValidTab(tabId, "browser_clipboard");

  if (args.action === "read") {
    const execRes = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: async () => {
        try {
          const text = await navigator.clipboard.readText();
          return { ok: true, text };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      },
    });
    const payload = execRes?.[0]?.result as { ok: boolean; text?: string; error?: string } | undefined;
    if (!payload?.ok) {
      throw new ExtensionError(
        "ERR_INTERNAL",
        payload?.error ?? "Clipboard read failed (ensure tab is focused or permission granted)",
      );
    }
    return { text: payload.text ?? "", ok: true };
  }

  const text = requireString(args.text ?? "", "text", "browser_clipboard write");
  const execRes = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: async (value: string) => {
      try {
        await navigator.clipboard.writeText(value);
        return { ok: true };
      } catch {
        // Fallback: hidden textarea + execCommand('copy') works even without focus in some contexts
        const ta = document.createElement("textarea");
        ta.value = value;
        ta.style.position = "fixed";
        ta.style.left = "-9999px";
        document.body?.appendChild(ta);
        ta.select();
        const copied = document.execCommand("copy");
        ta.remove();
        return copied ? { ok: true } : { ok: false, error: "Clipboard write failed" };
      }
    },
    args: [text],
  });
  const payload = execRes?.[0]?.result as { ok: boolean; error?: string } | undefined;
  if (!payload?.ok) {
    throw new ExtensionError("ERR_INTERNAL", payload?.error ?? "Clipboard write failed");
  }
  return { ok: true };
}
