/**
 * Console Log Collector (`browser_console`) — zero-CDP MAIN-world collector for
 * console.log/info/warn/error/debug and uncaught window errors / unhandled rejections.
 */
import { isRestrictedUrl } from "../cdp-manager";
import {
  ExtensionError,
  type ConsoleArgs,
  type ConsoleEntry,
  type ConsoleLevel,
  type ConsoleResult,
} from "../types/protocol";

const MAX_CONSOLE_ENTRIES = 500;

export class ConsoleLogStore {
  private readonly byTab = new Map<number, ConsoleEntry[]>();

  push(tabId: number, entry: ConsoleEntry): void {
    let list = this.byTab.get(tabId);
    if (!list) {
      list = [];
      this.byTab.set(tabId, list);
    }
    list.push(entry);
    if (list.length > MAX_CONSOLE_ENTRIES) {
      list.splice(0, list.length - MAX_CONSOLE_ENTRIES);
    }
  }

  list(tabId: number, level?: "all" | ConsoleLevel): ConsoleEntry[] {
    const entries = this.byTab.get(tabId) ?? [];
    if (!level || level === "all") return [...entries];
    return entries.filter((e) => e.level === level);
  }

  clear(tabId: number): void {
    this.byTab.delete(tabId);
  }
}

export async function handleConsole(
  tabId: number,
  args: ConsoleArgs,
  store: ConsoleLogStore,
): Promise<ConsoleResult> {
  const action = args?.action;
  if (action !== "enable" && action !== "list" && action !== "clear") {
    throw new ExtensionError(
      "ERR_INVALID_PARAMS",
      `browser_console requires action in (enable, list, clear); got ${String(action)}`,
    );
  }

  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab) {
    throw new ExtensionError("ERR_NOT_FOUND", `Tab ${tabId} not found`);
  }
  const url = tab.pendingUrl || tab.url || "";
  if (isRestrictedUrl(url)) {
    throw new ExtensionError("ERR_RESTRICTED_URL", `Cannot inspect console on restricted URL: ${url}`);
  }

  if (action === "enable") {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: installConsoleHookInMainWorld,
    });
    return { ok: true };
  }

  if (action === "clear") {
    store.clear(tabId);
    await chrome.scripting
      .executeScript({
        target: { tabId },
        world: "MAIN",
        func: () => {
          const w = window as unknown as { __gpConsoleBuffer?: ConsoleEntry[] };
          if (Array.isArray(w.__gpConsoleBuffer)) {
            w.__gpConsoleBuffer.length = 0;
          }
        },
      })
      .catch(() => {});
    return { ok: true };
  }

  // action === "list": drain MAIN-world buffer into store if present, then return filtered view
  const execRes = await chrome.scripting
    .executeScript({
      target: { tabId },
      world: "MAIN",
      func: () => {
        const w = window as unknown as { __gpConsoleBuffer?: ConsoleEntry[] };
        if (!Array.isArray(w.__gpConsoleBuffer) || w.__gpConsoleBuffer.length === 0) {
          return [];
        }
        return w.__gpConsoleBuffer.splice(0, w.__gpConsoleBuffer.length);
      },
    })
    .catch(() => undefined);

  const drained = execRes?.[0]?.result;
  if (Array.isArray(drained)) {
    for (const item of drained) {
      if (item && typeof item.text === "string" && typeof item.level === "string") {
        store.push(tabId, item as ConsoleEntry);
      }
    }
  }

  const entries = store.list(tabId, args.level);
  const limit = Math.max(1, Math.min(500, Math.round(args.limit ?? 100)));
  return {
    entries: entries.slice(-limit),
    ok: true,
  };
}

function installConsoleHookInMainWorld(): void {
  const w = window as unknown as {
    __gpConsoleInstalled?: boolean;
    __gpConsoleBuffer?: ConsoleEntry[];
  };
  if (w.__gpConsoleInstalled) return;
  w.__gpConsoleInstalled = true;
  w.__gpConsoleBuffer = w.__gpConsoleBuffer ?? [];

  const pushEntry = (level: ConsoleLevel, text: string, source?: string, line?: number) => {
    const buf = w.__gpConsoleBuffer!;
    buf.push({
      level,
      text: text.slice(0, 2000),
      timestamp: Date.now(),
      ...(source ? { source } : {}),
      ...(typeof line === "number" ? { line } : {}),
    });
    if (buf.length > 500) {
      buf.splice(0, buf.length - 500);
    }
  };

  const formatArg = (arg: unknown): string => {
    if (typeof arg === "string") return arg;
    if (arg instanceof Error) return arg.stack ?? `${arg.name}: ${arg.message}`;
    try {
      return JSON.stringify(arg);
    } catch {
      return String(arg);
    }
  };

  const levels: ConsoleLevel[] = ["log", "info", "warn", "error", "debug"];
  for (const level of levels) {
    const orig = console[level];
    console[level] = (...callArgs: unknown[]) => {
      try {
        pushEntry(level, callArgs.map(formatArg).join(" "));
      } catch {
        // ignore serialization failures
      }
      return orig.apply(console, callArgs);
    };
  }

  window.addEventListener("error", (ev: ErrorEvent) => {
    pushEntry("error", ev.message || String(ev.error || "Uncaught error"), ev.filename, ev.lineno);
  });

  window.addEventListener("unhandledrejection", (ev: PromiseRejectionEvent) => {
    pushEntry("error", `Unhandled rejection: ${formatArg(ev.reason)}`);
  });
}
