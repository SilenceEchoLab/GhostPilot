/**
 * CDP session manager — wraps chrome.debugger to attach/detach per-tab debugger sessions,
 * guard against restricted URLs, enable minimal required domains (with optional lazy Runtime.enable),
 * track OOPIF child target sessions, enable background FocusEmulation, and forward CDP commands.
 */
import { ExtensionError, isExtensionError } from "./types/protocol";

export const RESTRICTED_URL_PREFIXES = [
  "chrome://",
  "edge://",
  "about:",
  "chrome-extension://",
  "devtools://",
  "view-source:",
  "chrome-search://",
  "chrome-untrusted://",
] as const;

const WEBSTORE_URL_REGEX =
  /^https?:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)(\/|$|\?|#)/i;

const CORE_DOMAINS = [
  "Page.enable",
  "DOM.enable",
  "Accessibility.enable",
  "Network.enable",
] as const;

export interface CdpManagerOptions {
  /**
   * When true, defers `Runtime.enable` until `ensureRuntimeEnabled(tabId)` is explicitly called
   * (e.g. by eval_js or isolated-context resolution) to minimize anti-bot CDP exposure.
   */
  lazyRuntime?: boolean;
  /**
   * When true, enables `Emulation.setFocusEmulationEnabled({ enabled: true })` best-effort
   * after attach so background Turbo tabs remain active without stealing user focus.
   */
  focusEmulation?: boolean;
}

export interface ChildTargetSession {
  sessionId: string;
  targetId: string;
  url: string;
  type: string;
}

export function isRestrictedUrl(url: string): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  const lower = trimmed.toLowerCase();
  for (const prefix of RESTRICTED_URL_PREFIXES) {
    if (lower.startsWith(prefix)) {
      return true;
    }
  }
  return WEBSTORE_URL_REGEX.test(trimmed);
}

export type DetachListener = (tabId: number) => void;

export class CdpManager {
  private attached = new Set<number>();
  private attaching = new Map<number, Promise<void>>();
  private runtimeEnabledTabs = new Set<number>();
  private autoAttachEnabledTabs = new Set<number>();
  private childSessions = new Map<number, Map<string, ChildTargetSession>>();
  private detachListeners = new Set<DetachListener>();
  // tabId -> (frameId -> isolated executionContextId)
  private isolatedContexts = new Map<number, Map<string, number>>();
  // tabId -> (frameId -> main-world default executionContextId)
  private defaultContexts = new Map<number, Map<string, number>>();
  private listenersRegistered = false;
  private readonly lazyRuntime: boolean;
  private readonly focusEmulation: boolean;

  private boundOnDetach = (
    source: chrome.debugger.Debuggee,
    _reason: string,
  ): void => {
    if (source.tabId !== undefined) {
      this.handleExternalDetach(source.tabId);
    }
  };

  private boundOnTabRemoved = (tabId: number): void => {
    this.handleExternalDetach(tabId);
  };

  private boundOnEvent = (
    source: chrome.debugger.Debuggee,
    method: string,
    params?: object,
  ): void => {
    if (source.tabId === undefined) return;
    const tabId = source.tabId;
    const p = (params ?? {}) as Record<string, unknown>;

    if (method === "Target.attachedToTarget") {
      const sessionId = p["sessionId"];
      const targetInfo = p["targetInfo"] as
        | { targetId?: string; url?: string; type?: string }
        | undefined;
      if (
        typeof sessionId === "string" &&
        sessionId.length > 0 &&
        targetInfo?.type === "iframe"
      ) {
        let map = this.childSessions.get(tabId);
        if (!map) {
          map = new Map<string, ChildTargetSession>();
          this.childSessions.set(tabId, map);
        }
        map.set(sessionId, {
          sessionId,
          targetId: targetInfo.targetId ?? "",
          url: targetInfo.url ?? "",
          type: targetInfo.type ?? "iframe",
        });
      }
      return;
    }

    if (method === "Target.detachedFromTarget") {
      const sessionId = p["sessionId"];
      if (typeof sessionId === "string") {
        this.childSessions.get(tabId)?.delete(sessionId);
      }
      return;
    }

    if (method === "Runtime.executionContextCreated") {
      const ctx = p["context"] as
        | {
            id?: number;
            origin?: string;
            auxData?: { isDefault?: boolean; type?: string; frameId?: string };
          }
        | undefined;
      if (
        ctx &&
        typeof ctx.id === "number" &&
        typeof ctx.auxData?.frameId === "string"
      ) {
        if (ctx.auxData.isDefault === true) {
          let defMap = this.defaultContexts.get(tabId);
          if (!defMap) {
            defMap = new Map<string, number>();
            this.defaultContexts.set(tabId, defMap);
          }
          defMap.set(ctx.auxData.frameId, ctx.id);
        } else if (
          ctx.auxData.type === "isolated" &&
          ctx.auxData.isDefault === false
        ) {
          const extOrigin =
            typeof chrome !== "undefined" && chrome.runtime?.id
              ? `chrome-extension://${chrome.runtime.id}`
              : null;
          if (!extOrigin || !ctx.origin || ctx.origin === extOrigin) {
            let frameMap = this.isolatedContexts.get(tabId);
            if (!frameMap) {
              frameMap = new Map<string, number>();
              this.isolatedContexts.set(tabId, frameMap);
            }
            frameMap.set(ctx.auxData.frameId, ctx.id);
          }
        }
      }
    } else if (method === "Runtime.executionContextDestroyed") {
      const ctxId = p["executionContextId"];
      if (typeof ctxId === "number") {
        for (const store of [this.isolatedContexts, this.defaultContexts]) {
          const frameMap = store.get(tabId);
          if (frameMap) {
            for (const [frameId, id] of frameMap.entries()) {
              if (id === ctxId) {
                frameMap.delete(frameId);
              }
            }
          }
        }
      }
    } else if (method === "Runtime.executionContextsCleared") {
      this.isolatedContexts.delete(tabId);
      this.defaultContexts.delete(tabId);
    }
  };

  constructor(options: CdpManagerOptions = {}) {
    this.lazyRuntime = options.lazyRuntime ?? false;
    this.focusEmulation = options.focusEmulation ?? false;
    this.registerListeners();
  }

  registerListeners(): void {
    if (this.listenersRegistered || typeof chrome === "undefined") return;
    chrome.debugger?.onDetach?.addListener(this.boundOnDetach);
    chrome.tabs?.onRemoved?.addListener(this.boundOnTabRemoved);
    chrome.debugger?.onEvent?.addListener(this.boundOnEvent);
    this.listenersRegistered = true;
  }

  dispose(): void {
    if (!this.listenersRegistered || typeof chrome === "undefined") return;
    chrome.debugger?.onDetach?.removeListener(this.boundOnDetach);
    chrome.tabs?.onRemoved?.removeListener(this.boundOnTabRemoved);
    chrome.debugger?.onEvent?.removeListener(this.boundOnEvent);
    this.listenersRegistered = false;
  }

  onDetach(listener: DetachListener): () => void {
    this.detachListeners.add(listener);
    return () => {
      this.detachListeners.delete(listener);
    };
  }

  getIsolatedContextId(tabId: number, frameId?: string): number | undefined {
    const frameMap = this.isolatedContexts.get(tabId);
    if (!frameMap) return undefined;
    if (frameId !== undefined) {
      return frameMap.get(frameId);
    }
    const first = frameMap.values().next();
    return first.done ? undefined : first.value;
  }

  getDefaultContextId(tabId: number, frameId: string): number | undefined {
    return this.defaultContexts.get(tabId)?.get(frameId);
  }

  getChildSessions(tabId: number): ChildTargetSession[] {
    const map = this.childSessions.get(tabId);
    return map ? [...map.values()] : [];
  }

  isRuntimeEnabled(tabId: number): boolean {
    return this.runtimeEnabledTabs.has(tabId);
  }

  /**
   * Lazily enables the Runtime domain for a tab when needed (e.g. eval_js).
   */
  async ensureRuntimeEnabled(tabId: number): Promise<void> {
    await this.attach(tabId);
    if (this.runtimeEnabledTabs.has(tabId)) return;
    await this.sendRaw(tabId, "Runtime.enable");
    this.runtimeEnabledTabs.add(tabId);
  }

  /**
   * Enables flattened OOPIF auto-attach best-effort so cross-origin iframes become queryable.
   */
  async ensureOOPIFAutoAttach(tabId: number): Promise<void> {
    await this.attach(tabId);
    if (this.autoAttachEnabledTabs.has(tabId)) return;
    try {
      await this.sendRaw(tabId, "Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      });
      this.autoAttachEnabledTabs.add(tabId);
    } catch {
      // Some Chrome versions or unit test mocks may not support Target.setAutoAttach
    }
  }

  async attach(tabId: number): Promise<void> {
    if (this.attached.has(tabId)) return;

    const existing = this.attaching.get(tabId);
    if (existing) {
      return existing;
    }

    const promise = this.performAttach(tabId).finally(() => {
      if (this.attaching.get(tabId) === promise) {
        this.attaching.delete(tabId);
      }
    });

    this.attaching.set(tabId, promise);
    return promise;
  }

  private async performAttach(tabId: number): Promise<void> {
    if (this.attached.has(tabId)) return;

    let tab: chrome.tabs.Tab | undefined;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ExtensionError("ERR_NOT_FOUND", msg || `Tab ${tabId} not found`);
    }

    if (!tab) {
      throw new ExtensionError("ERR_NOT_FOUND", `Tab ${tabId} not found`);
    }

    const urlToCheck = tab.pendingUrl || tab.url || "";
    if (isRestrictedUrl(urlToCheck)) {
      throw new ExtensionError(
        "ERR_RESTRICTED_URL",
        `Cannot attach debugger to restricted URL: ${urlToCheck}`,
      );
    }

    try {
      await this.attachDebugger(tabId);
    } catch (err) {
      throw this.mapDebuggerError(tabId, err);
    }

    this.attached.add(tabId);

    try {
      for (const method of CORE_DOMAINS) {
        await this.sendRaw(tabId, method);
      }
      if (!this.lazyRuntime) {
        await this.sendRaw(tabId, "Runtime.enable");
        this.runtimeEnabledTabs.add(tabId);
      }
      if (this.focusEmulation) {
        await this.sendRaw(tabId, "Emulation.setFocusEmulationEnabled", {
          enabled: true,
        }).catch(() => {});
      }
    } catch (err) {
      this.clearTabState(tabId);
      await this.detachDebugger(tabId).catch(() => {});
      this.notifyDetach(tabId);
      throw err;
    }
  }

  async detach(tabId: number): Promise<void> {
    const wasAttached = this.attached.has(tabId);
    this.clearTabState(tabId);

    if (wasAttached) {
      try {
        await this.detachDebugger(tabId);
      } catch {
        // already detached or tab closed
      }
    }
    this.notifyDetach(tabId);
  }

  async detachAll(): Promise<void> {
    const tabs = [...this.attached];
    this.attached.clear();
    this.runtimeEnabledTabs.clear();
    this.autoAttachEnabledTabs.clear();
    this.childSessions.clear();
    this.isolatedContexts.clear();
    this.defaultContexts.clear();

    await Promise.allSettled(tabs.map((tabId) => this.detachDebugger(tabId)));
    for (const tabId of tabs) {
      this.notifyDetach(tabId);
    }
  }

  async send<T = unknown>(
    tabId: number,
    method: string,
    params?: object,
  ): Promise<T> {
    await this.attach(tabId);
    return this.sendRaw<T>(tabId, method, params);
  }

  /**
   * Sends a CDP command targeted at an attached OOPIF child session (flatten mode).
   */
  async sendToSession<T = unknown>(
    tabId: number,
    sessionId: string,
    method: string,
    params?: object,
  ): Promise<T> {
    await this.attach(tabId);
    return this.sendRawTarget<T>({ tabId, sessionId } as chrome.debugger.Debuggee, tabId, method, params);
  }

  isAttached(tabId: number): boolean {
    return this.attached.has(tabId);
  }

  private clearTabState(tabId: number): void {
    this.attached.delete(tabId);
    this.runtimeEnabledTabs.delete(tabId);
    this.autoAttachEnabledTabs.delete(tabId);
    this.childSessions.delete(tabId);
    this.isolatedContexts.delete(tabId);
    this.defaultContexts.delete(tabId);
  }

  private handleExternalDetach(tabId: number): void {
    this.clearTabState(tabId);
    this.notifyDetach(tabId);
  }

  private notifyDetach(tabId: number): void {
    for (const listener of this.detachListeners) {
      try {
        listener(tabId);
      } catch {
        // isolate cleanup hook failures
      }
    }
  }

  private attachDebugger(tabId: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: unknown) => {
        if (settled) return;
        settled = true;
        if (err !== undefined && err !== null) {
          reject(err);
        } else {
          resolve();
        }
      };

      try {
        const maybePromise = chrome.debugger.attach({ tabId }, "1.3", () => {
          if (chrome.runtime?.lastError) {
            done(new Error(chrome.runtime.lastError.message ?? "Debugger attach failed"));
          } else {
            done();
          }
        }) as unknown;

        if (
          maybePromise !== null &&
          typeof maybePromise === "object" &&
          typeof (maybePromise as Promise<void>).then === "function"
        ) {
          (maybePromise as Promise<void>).then(
            () => done(),
            (err) => done(err),
          );
        }
      } catch (err) {
        done(err);
      }
    });
  }

  private detachDebugger(tabId: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: unknown) => {
        if (settled) return;
        settled = true;
        if (err !== undefined && err !== null) {
          reject(err);
        } else {
          resolve();
        }
      };

      try {
        const maybePromise = chrome.debugger.detach({ tabId }, () => {
          if (chrome.runtime?.lastError) {
            done(new Error(chrome.runtime.lastError.message ?? "Debugger detach failed"));
          } else {
            done();
          }
        }) as unknown;

        if (
          maybePromise !== null &&
          typeof maybePromise === "object" &&
          typeof (maybePromise as Promise<void>).then === "function"
        ) {
          (maybePromise as Promise<void>).then(
            () => done(),
            (err) => done(err),
          );
        }
      } catch (err) {
        done(err);
      }
    });
  }

  private sendRaw<T = unknown>(
    tabId: number,
    method: string,
    params?: object,
  ): Promise<T> {
    return this.sendRawTarget<T>({ tabId }, tabId, method, params);
  }

  private sendRawTarget<T = unknown>(
    target: chrome.debugger.Debuggee,
    tabId: number,
    method: string,
    params?: object,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const done = (err: unknown, result?: T) => {
        if (settled) return;
        settled = true;
        if (err !== undefined && err !== null) {
          reject(this.mapDebuggerError(tabId, err));
        } else {
          resolve(result as T);
        }
      };

      try {
        const maybePromise = chrome.debugger.sendCommand(
          target,
          method,
          params ?? {},
          (result) => {
            if (chrome.runtime?.lastError) {
              done(
                new Error(
                  chrome.runtime.lastError.message ?? "Debugger command failed",
                ),
              );
            } else {
              done(null, result as T);
            }
          },
        ) as unknown;

        if (
          maybePromise !== null &&
          typeof maybePromise === "object" &&
          typeof (maybePromise as Promise<T>).then === "function"
        ) {
          (maybePromise as Promise<T>).then(
            (res) => done(null, res),
            (err) => done(err),
          );
        }
      } catch (err) {
        done(err);
      }
    });
  }

  private mapDebuggerError(tabId: number, err: unknown): Error {
    if (isExtensionError(err)) return err;
    const msg = err instanceof Error ? err.message : String(err);

    if (/not attached|detached|session closed/i.test(msg)) {
      this.clearTabState(tabId);
      this.notifyDetach(tabId);
      return new ExtensionError("ERR_CDP_DETACHED", msg);
    }

    if (/no tab|target closed|no target|tab not found/i.test(msg)) {
      this.clearTabState(tabId);
      this.notifyDetach(tabId);
      return new ExtensionError("ERR_NOT_FOUND", msg);
    }

    if (/cannot access|restricted/i.test(msg)) {
      return new ExtensionError("ERR_RESTRICTED_URL", msg);
    }

    return err instanceof Error ? err : new Error(msg);
  }
}
