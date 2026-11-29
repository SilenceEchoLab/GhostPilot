import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Worker } from "playwright";
import {
  launchBrowserSession,
  withTempNativeHostWin32
} from "../../src/browser-harness.ts";
import type { BrowserSession } from "../../src/browser-harness.ts";
import { resolveE2EConfig } from "../../src/config.ts";
import type { E2EConfig } from "../../src/config.ts";
import { McpClient } from "../../src/mcp-client.ts";
import {
  IpcRelayServer,
  NATIVE_HOST_NAME,
  NativeFrameConnection,
  resolveTestIpcPath
} from "../../src/native-codec.ts";
import type {
  DomainError,
  NativeAction,
  NativeFrame,
  NativeResponseFrame,
  SnapshotResult,
  TabsResult
} from "../../src/native-codec.ts";

export const EXPECTED_EXTENSION_ID = "lfpnoblmnfnpjlpddgkddccoepohphge" as const;

export interface LiveExtensionBridgeCtx {
  cfg: E2EConfig;
  ipcPath: string;
  relay: IpcRelayServer;
  session: BrowserSession;
  conn: NativeFrameConnection;
  serviceWorker: Worker;
}

export interface LiveExtensionManualRelayCtx {
  cfg: E2EConfig;
  ipcPath: string;
  session: BrowserSession;
  serviceWorker: Worker;
}

export interface LiveMcpExtensionCtx {
  cfg: E2EConfig;
  ipcPath: string;
  mcp: McpClient;
  session: BrowserSession;
  serviceWorker: Worker;
}

export interface DebuggerTargetSummary {
  id: string;
  tabId?: number;
  type: string;
  url: string;
  attached: boolean;
}

export interface AlarmSummary {
  name: string;
  scheduledTime: number;
  periodInMinutes?: number;
}

export interface ExtensionTabSummary {
  id?: number;
  url?: string;
  title?: string;
  active?: boolean;
}

interface ChromeRuntimeNamespace {
  debugger: {
    getTargets(): Promise<DebuggerTargetSummary[]>;
    detach(target: { tabId: number }): Promise<void>;
    sendCommand(
      target: { tabId: number },
      method: string,
      commandParams?: Record<string, unknown>
    ): Promise<unknown>;
  };
  alarms: {
    getAll(): Promise<AlarmSummary[]>;
  };
  tabs: {
    create(createProperties: { url: string; active?: boolean }): Promise<ExtensionTabSummary>;
    update(tabId: number, updateProperties: { url?: string; active?: boolean }): Promise<ExtensionTabSummary>;
    get(tabId: number): Promise<ExtensionTabSummary>;
    query(queryInfo: Record<string, unknown>): Promise<ExtensionTabSummary[]>;
    remove(tabIds: number | number[]): Promise<void>;
  };
}

export interface NativeReqResponse<T = unknown> {
  reqId: string;
  ok: boolean;
  payload?: T;
  error?: DomainError;
}

export interface ExtensionSessionOptions {
  extraArgs?: string[];
  connectTimeoutMs?: number;
  mcpTimeoutMs?: number;
}

function getLiveConfigOrThrow(): E2EConfig {
  const cfg = resolveE2EConfig();
  if (!cfg.bridgeBin) {
    throw new Error("Live mode requires wb-bridge binary");
  }
  if (!cfg.extensionDistDir) {
    throw new Error("Live mode requires unpacked extension dist directory");
  }
  return cfg;
}

export async function withLiveExtensionBridge<T>(
  fn: (ctx: LiveExtensionBridgeCtx) => Promise<T>,
  options?: ExtensionSessionOptions
): Promise<T> {
  const cfg = getLiveConfigOrThrow();
  const prevIpc = process.env.WB_BRIDGE_IPC;
  const ipcPath = resolveTestIpcPath("wb-e2e-ext");
  const relay = await IpcRelayServer.listen(ipcPath);
  process.env.WB_BRIDGE_IPC = ipcPath;

  let session: BrowserSession | undefined;
  let conn: NativeFrameConnection | undefined;
  try {
    return await withTempNativeHostWin32(
      {
        hostName: NATIVE_HOST_NAME,
        hostExecutablePath: cfg.bridgeBin!,
        allowedOrigins: [`chrome-extension://${EXPECTED_EXTENSION_ID}/`]
      },
      async () => {
        session = await launchBrowserSession({
          executablePath: cfg.chromiumExecutablePath,
          extensionDistPath: cfg.extensionDistDir,
          headless: true,
          extraArgs: options?.extraArgs
        });
        if (session.extensionId !== EXPECTED_EXTENSION_ID) {
          throw new Error(
            `Expected deterministic extensionId ${EXPECTED_EXTENSION_ID}, got ${String(session.extensionId)}`
          );
        }
        if (!session.serviceWorker) {
          throw new Error("Extension service worker did not initialize");
        }
        conn = await relay.waitForConnection(options?.connectTimeoutMs ?? 15_000);
        return await fn({
          cfg,
          ipcPath,
          relay,
          session,
          conn,
          serviceWorker: session.serviceWorker
        });
      }
    );
  } finally {
    await conn?.close().catch(() => {});
    await session?.close().catch(() => {});
    await relay.close().catch(() => {});
    if (prevIpc === undefined) {
      delete process.env.WB_BRIDGE_IPC;
    } else {
      process.env.WB_BRIDGE_IPC = prevIpc;
    }
  }
}

export async function withLiveExtensionManualRelay<T>(
  fn: (ctx: LiveExtensionManualRelayCtx) => Promise<T>,
  options?: ExtensionSessionOptions
): Promise<T> {
  const cfg = getLiveConfigOrThrow();
  const prevIpc = process.env.WB_BRIDGE_IPC;
  const ipcPath = resolveTestIpcPath("wb-e2e-ext-manual");
  process.env.WB_BRIDGE_IPC = ipcPath;

  let session: BrowserSession | undefined;
  try {
    return await withTempNativeHostWin32(
      {
        hostName: NATIVE_HOST_NAME,
        hostExecutablePath: cfg.bridgeBin!,
        allowedOrigins: [`chrome-extension://${EXPECTED_EXTENSION_ID}/`]
      },
      async () => {
        session = await launchBrowserSession({
          executablePath: cfg.chromiumExecutablePath,
          extensionDistPath: cfg.extensionDistDir,
          headless: true,
          extraArgs: options?.extraArgs
        });
        if (session.extensionId !== EXPECTED_EXTENSION_ID) {
          throw new Error(
            `Expected deterministic extensionId ${EXPECTED_EXTENSION_ID}, got ${String(session.extensionId)}`
          );
        }
        if (!session.serviceWorker) {
          throw new Error("Extension service worker did not initialize");
        }
        return await fn({
          cfg,
          ipcPath,
          session,
          serviceWorker: session.serviceWorker
        });
      }
    );
  } finally {
    await session?.close().catch(() => {});
    if (prevIpc === undefined) {
      delete process.env.WB_BRIDGE_IPC;
    } else {
      process.env.WB_BRIDGE_IPC = prevIpc;
    }
  }
}

export async function withLiveMcpExtension<T>(
  fn: (ctx: LiveMcpExtensionCtx) => Promise<T>,
  options?: ExtensionSessionOptions
): Promise<T> {
  const cfg = getLiveConfigOrThrow();
  const prevIpc = process.env.WB_BRIDGE_IPC;
  const ipcPath = resolveTestIpcPath("wb-e2e-mcp");
  process.env.WB_BRIDGE_IPC = ipcPath;

  const mcp = McpClient.spawn(cfg.bridgeBin!, [], {
    env: {
      ...process.env,
      WB_BRIDGE_IPC: ipcPath
    },
    defaultTimeoutMs: options?.mcpTimeoutMs ?? 20_000
  });

  let session: BrowserSession | undefined;
  try {
    await mcp.initialize();
    mcp.notifyInitialized();

    return await withTempNativeHostWin32(
      {
        hostName: NATIVE_HOST_NAME,
        hostExecutablePath: cfg.bridgeBin!,
        allowedOrigins: [`chrome-extension://${EXPECTED_EXTENSION_ID}/`]
      },
      async () => {
        session = await launchBrowserSession({
          executablePath: cfg.chromiumExecutablePath,
          extensionDistPath: cfg.extensionDistDir,
          headless: true,
          extraArgs: options?.extraArgs
        });
        if (session.extensionId !== EXPECTED_EXTENSION_ID) {
          throw new Error(
            `Expected deterministic extensionId ${EXPECTED_EXTENSION_ID}, got ${String(session.extensionId)}`
          );
        }
        if (!session.serviceWorker) {
          throw new Error("Extension service worker did not initialize");
        }

        // Wait until the extension Native Port connects to wb-bridge
        const deadline = Date.now() + (options?.connectTimeoutMs ?? 15_000);
        let connected = false;
        let lastError = "";
        while (Date.now() < deadline) {
          try {
            const res = await mcp.callTool<TabsResult>("browser_tabs", { action: "list" }, 3_000);
            if (!res.isError && Array.isArray(res.parsed?.tabs)) {
              connected = true;
              break;
            }
            lastError = res.text;
          } catch (err) {
            lastError = err instanceof Error ? err.message : String(err);
          }
          await delay(200);
        }
        if (!connected) {
          throw new Error(
            `Timed out waiting for extension Native Port to connect to wb-bridge: ${lastError}`
          );
        }

        return await fn({
          cfg,
          ipcPath,
          mcp,
          session,
          serviceWorker: session.serviceWorker
        });
      }
    );
  } finally {
    await session?.close().catch(() => {});
    try {
      mcp.assertNoStdoutCorruption();
    } finally {
      await mcp.dispose().catch(() => {});
      if (prevIpc === undefined) {
        delete process.env.WB_BRIDGE_IPC;
      } else {
        process.env.WB_BRIDGE_IPC = prevIpc;
      }
    }
  }
}

export async function sendNativeReq<T = unknown>(
  conn: NativeFrameConnection,
  action: NativeAction,
  opts?: {
    tabId?: number;
    payload?: Record<string, unknown>;
    timeoutMs?: number;
  }
): Promise<NativeReqResponse<T>> {
  const reqId = `req_${randomUUID()}`;
  const frame: Record<string, unknown> = {
    type: "req",
    reqId,
    action
  };
  if (opts?.tabId !== undefined) {
    frame.tabId = opts.tabId;
  }
  if (opts?.payload !== undefined) {
    frame.payload = opts.payload;
  }
  if (opts?.timeoutMs !== undefined) {
    frame.timeoutMs = opts.timeoutMs;
  }

  const waitMs = (opts?.timeoutMs ?? 15_000) + 5_000;
  const respPromise = conn.waitForFrame(
    (candidate: NativeFrame): candidate is NativeResponseFrame =>
      candidate.type === "resp" && candidate.reqId === reqId,
    waitMs
  );
  await conn.send(frame);
  const resp = (await respPromise) as NativeResponseFrame;
  return {
    reqId,
    ok: resp.ok,
    payload: resp.payload as T | undefined,
    error: resp.error
  };
}

export async function findTabIdByUrl(
  conn: NativeFrameConnection,
  urlSubstring: string
): Promise<number> {
  const res = await sendNativeReq<TabsResult>(conn, "tabs", {
    payload: { action: "list" }
  });
  if (!res.ok || !res.payload?.tabs) {
    throw new Error(`tabs list failed: ${JSON.stringify(res.error)}`);
  }
  const match = res.payload.tabs.find((tab) => tab.url.includes(urlSubstring));
  if (!match) {
    throw new Error(
      `No tab matching "${urlSubstring}" in ${JSON.stringify(res.payload.tabs)}`
    );
  }
  return match.tabId;
}

export async function findMcpTabIdByUrl(
  mcp: McpClient,
  urlSubstring: string
): Promise<number> {
  const res = await mcp.callTool<TabsResult>("browser_tabs", { action: "list" });
  if (res.isError || !res.parsed?.tabs) {
    throw new Error(`browser_tabs list failed: ${res.text}`);
  }
  const match = res.parsed.tabs.find((tab) => tab.url.includes(urlSubstring));
  if (!match) {
    throw new Error(
      `No MCP tab matching "${urlSubstring}" in ${JSON.stringify(res.parsed.tabs)}`
    );
  }
  return match.tabId;
}

export async function getDebuggerTargets(
  serviceWorker: Worker
): Promise<DebuggerTargetSummary[]> {
  return await serviceWorker.evaluate(async () => {
    const api = (globalThis as unknown as { chrome: ChromeRuntimeNamespace }).chrome;
    return await api.debugger.getTargets();
  });
}

export async function detachDebuggerTarget(
  serviceWorker: Worker,
  tabId: number
): Promise<void> {
  await serviceWorker.evaluate(async (targetTabId: number) => {
    const api = (globalThis as unknown as { chrome: ChromeRuntimeNamespace }).chrome;
    await api.debugger.detach({ tabId: targetTabId });
  }, tabId);
}

/**
 * Checks whether THIS extension's chrome.debugger session is currently attached
 * to tabId (unlike chrome.debugger.getTargets().attached, which also returns true
 * when Playwright's --remote-debugging-pipe is attached to the page).
 */
export async function isExtensionDebuggerAttached(
  serviceWorker: Worker,
  tabId: number
): Promise<boolean> {
  return await serviceWorker.evaluate(async (targetTabId: number) => {
    const api = (globalThis as unknown as { chrome: ChromeRuntimeNamespace }).chrome;
    try {
      await api.debugger.sendCommand({ tabId: targetTabId }, "Runtime.evaluate", {
        expression: "1"
      });
      return true;
    } catch {
      return false;
    }
  }, tabId);
}

export async function getKeepaliveAlarms(
  serviceWorker: Worker
): Promise<AlarmSummary[]> {
  return await serviceWorker.evaluate(async () => {
    const api = (globalThis as unknown as { chrome: ChromeRuntimeNamespace }).chrome;
    return await api.alarms.getAll();
  });
}

export async function createExtensionTab(
  serviceWorker: Worker,
  url: string,
  active = false
): Promise<number> {
  const tab = await serviceWorker.evaluate(
    async ({ targetUrl, isActive }: { targetUrl: string; isActive: boolean }) => {
      const api = (globalThis as unknown as { chrome: ChromeRuntimeNamespace }).chrome;
      return await api.tabs.create({ url: targetUrl, active: isActive });
    },
    { targetUrl: url, isActive: active }
  );
  if (typeof tab.id !== "number") {
    throw new Error(`chrome.tabs.create did not return numeric id for ${url}`);
  }
  return tab.id;
}

export async function updateExtensionTabUrl(
  serviceWorker: Worker,
  tabId: number,
  url: string
): Promise<void> {
  await serviceWorker.evaluate(
    async ({ targetTabId, targetUrl }: { targetTabId: number; targetUrl: string }) => {
      const api = (globalThis as unknown as { chrome: ChromeRuntimeNamespace }).chrome;
      await api.tabs.update(targetTabId, { url: targetUrl });
    },
    { targetTabId: tabId, targetUrl: url }
  );
}

export async function getExtensionTab(
  serviceWorker: Worker,
  tabId: number
): Promise<ExtensionTabSummary> {
  return await serviceWorker.evaluate(async (targetTabId: number) => {
    const api = (globalThis as unknown as { chrome: ChromeRuntimeNamespace }).chrome;
    return await api.tabs.get(targetTabId);
  }, tabId);
}

export async function removeExtensionTab(
  serviceWorker: Worker,
  tabId: number
): Promise<void> {
  await serviceWorker.evaluate(async (targetTabId: number) => {
    const api = (globalThis as unknown as { chrome: ChromeRuntimeNamespace }).chrome;
    await api.tabs.remove(targetTabId);
  }, tabId);
}

export async function pollUntil(
  predicate: () => Promise<boolean>,
  timeoutMs = 5_000,
  intervalMs = 100
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await delay(intervalMs);
  }
  throw new Error(`Condition not satisfied within ${timeoutMs}ms`);
}

export function findElementIdsByText(
  snapshot: SnapshotResult,
  text: string
): number[] {
  const ids: number[] = [];
  const lines = snapshot.elements.split(/\r?\n/);
  for (const line of lines) {
    const match = /^\[(\d+)\]\s+(.*)$/.exec(line.trim());
    if (match && match[2].includes(text)) {
      ids.push(Number.parseInt(match[1], 10));
    }
  }
  if (ids.length === 0 && Array.isArray(snapshot.elementMap)) {
    for (const el of snapshot.elementMap) {
      if (
        (el.name && el.name.includes(text)) ||
        (el.value && el.value.includes(text))
      ) {
        ids.push(el.id);
      }
    }
  }
  return ids;
}

export function findElementIdByText(
  snapshot: SnapshotResult,
  text: string,
  occurrence = 0
): number {
  const ids = findElementIdsByText(snapshot, text);
  if (ids.length <= occurrence) {
    throw new Error(
      `Expected at least ${occurrence + 1} snapshot element(s) matching "${text}", got ${ids.length}.\nElements:\n${snapshot.elements}`
    );
  }
  return ids[occurrence];
}

export interface DecodedScreenshot {
  rawBase64: string;
  bytes: Buffer;
  format: "png" | "jpeg" | "unknown";
}

export function decodeScreenshotBase64(screenshot: string): DecodedScreenshot {
  const dataUrlMatch = /^data:image\/(png|jpeg|jpg|webp);base64,(.*)$/i.exec(
    screenshot.trim()
  );
  const rawBase64 = dataUrlMatch ? dataUrlMatch[2] : screenshot.trim();
  const bytes = Buffer.from(rawBase64, "base64");

  const isPng =
    bytes.byteLength >= 4 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47;
  const isJpeg =
    bytes.byteLength >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff;

  return {
    rawBase64,
    bytes,
    format: isPng ? "png" : isJpeg ? "jpeg" : "unknown"
  };
}
