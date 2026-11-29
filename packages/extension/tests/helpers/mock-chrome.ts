import { vi } from "vitest";

type Listener<T extends (...args: any[]) => any> = T;

export interface MockEvent<T extends (...args: any[]) => any> {
  addListener: ReturnType<typeof vi.fn<(fn: Listener<T>) => void>>;
  removeListener: ReturnType<typeof vi.fn<(fn: Listener<T>) => void>>;
  hasListener: ReturnType<typeof vi.fn<(fn: Listener<T>) => boolean>>;
  emit: (...args: Parameters<T>) => void;
  listeners: Set<Listener<T>>;
}

export function createMockEvent<T extends (...args: any[]) => any>(): MockEvent<T> {
  const listeners = new Set<Listener<T>>();
  return {
    listeners,
    addListener: vi.fn((fn: Listener<T>) => {
      listeners.add(fn);
    }),
    removeListener: vi.fn((fn: Listener<T>) => {
      listeners.delete(fn);
    }),
    hasListener: vi.fn((fn: Listener<T>) => listeners.has(fn)),
    emit: (...args: Parameters<T>) => {
      for (const fn of [...listeners]) {
        fn(...args);
      }
    },
  };
}

export interface MockPort {
  name: string;
  postMessage: ReturnType<typeof vi.fn<(msg: unknown) => void>>;
  disconnect: ReturnType<typeof vi.fn<() => void>>;
  onMessage: MockEvent<(msg: unknown) => void>;
  onDisconnect: MockEvent<(port: MockPort) => void>;
}

export function createMockPort(name = "com.ghostpilot.bridge"): MockPort {
  const port: MockPort = {
    name,
    postMessage: vi.fn<(msg: unknown) => void>(),
    disconnect: vi.fn<() => void>(() => {
      port.onDisconnect.emit(port);
    }),
    onMessage: createMockEvent<(msg: unknown) => void>(),
    onDisconnect: createMockEvent<(port: MockPort) => void>(),
  };
  return port;
}

export function installMockChrome() {
  const ports: MockPort[] = [];

  const mockChrome = {
    runtime: {
      id: "lfpnoblmnfnpjlpddgkddccoepohphge",
      lastError: undefined as { message?: string } | undefined,
      connectNative: vi.fn((name: string) => {
        const port = createMockPort(name);
        ports.push(port);
        return port;
      }),
      onMessage: createMockEvent<
        (
          msg: unknown,
          sender: unknown,
          sendResponse: (r?: unknown) => void,
        ) => boolean | void
      >(),
    },
    alarms: {
      create: vi.fn<(name: string, alarmInfo: chrome.alarms.AlarmCreateInfo) => void>(),
      onAlarm: createMockEvent<(alarm: { name: string }) => void>(),
    },
    debugger: {
      attach: vi.fn<
        (
          target: chrome.debugger.Debuggee,
          requiredVersion: string,
          callback?: () => void,
        ) => Promise<void> | void
      >(async () => {}),
      detach: vi.fn<
        (
          target: chrome.debugger.Debuggee,
          callback?: () => void,
        ) => Promise<void> | void
      >(async () => {}),
      sendCommand: vi.fn<
        (
          target: chrome.debugger.Debuggee,
          method: string,
          commandParams?: object,
          callback?: (result?: unknown) => void,
        ) => Promise<unknown> | void
      >((_target, _method, _params, callback) => {
        if (callback) callback({});
      }),
      onEvent: createMockEvent<
        (source: chrome.debugger.Debuggee, method: string, params?: object) => void
      >(),
      onDetach: createMockEvent<
        (source: chrome.debugger.Debuggee, reason: string) => void
      >(),
    },
    tabs: {
      get: vi.fn<(tabId: number) => Promise<Partial<chrome.tabs.Tab>>>(async (tabId: number) => ({
        id: tabId,
        url: "https://example.com",
        title: "Example",
        active: true,
        windowId: 1,
        status: "complete",
      })),
      query: vi.fn<() => Promise<Array<Partial<chrome.tabs.Tab>>>>(async () => []),
      create: vi.fn<(opts: { url?: string }) => Promise<Partial<chrome.tabs.Tab>>>(
        async (opts: { url?: string }) => ({
          id: 2,
          url: opts.url ?? "",
          title: "",
          active: true,
          windowId: 1,
        }),
      ),
      remove: vi.fn<(tabId: number) => Promise<void>>(async () => {}),
      update: vi.fn<
        (tabId: number, updateProperties: chrome.tabs.UpdateProperties) => Promise<Partial<chrome.tabs.Tab>>
      >(async (tabId: number) => ({
        id: tabId,
        url: "https://example.com",
        title: "Example",
        active: true,
        windowId: 1,
      })),
      sendMessage: vi.fn<(tabId: number, message: unknown) => Promise<unknown>>(
        async () => ({ ok: true }),
      ),
      captureVisibleTab: vi.fn<
        (
          windowIdOrOptions?: unknown,
          optionsOrCallback?: unknown,
          callback?: (dataUrl: string) => void,
        ) => Promise<string>
      >(async () => "data:image/png;base64,iVBORw0KGgo="),
      onUpdated: createMockEvent<
        (tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void
      >(),
      onRemoved: createMockEvent<(tabId: number, removeInfo: unknown) => void>(),
    },
    windows: {
      get: vi.fn<(windowId: number) => Promise<Partial<chrome.windows.Window>>>(
        async (windowId: number) => ({ id: windowId, state: "normal" }),
      ),
      update: vi.fn<(windowId: number, updateInfo: unknown) => Promise<unknown>>(
        async () => ({}),
      ),
    },
    scripting: {
      executeScript: vi.fn<(injection: unknown) => Promise<Array<{ result: unknown }>>>(
        async () => [{ result: undefined }],
      ),
    },
  };

  vi.stubGlobal("chrome", mockChrome);

  return {
    chrome: mockChrome,
    ports,
    getLastPort: () => ports[ports.length - 1],
  };
}
