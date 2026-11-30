import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export const NATIVE_HOST_NAME = "com.ghostpilot.bridge" as const;
export const NATIVE_FRAME_HEADER_SIZE = 4 as const;
export const MAX_NATIVE_HOST_TO_EXT_BYTES = 1_048_576 as const;
export const DATA_PLANE_OFFLOAD_THRESHOLD_BYTES = 524_288 as const;
export const KEEPALIVE_INTERVAL_MS = 15_000 as const;
export const KEEPALIVE_ALARM_PERIOD_MINUTES = 1 as const;
export const DEFAULT_TIMEOUT_MS = 15_000 as const;
export const DOM_STABILIZE_QUIET_MS = 300 as const;
export const DOM_STABILIZE_MAX_MS = 1_200 as const;
export const DATA_PLANE_UPLOAD_TTL_SECONDS = 60 as const;
export const NETWORK_BUFFER_CAP = 50 as const;
export const DEFAULT_WINDOWS_IPC_PIPE = "\\\\.\\pipe\\ghostpilot-bridge" as const;
export const DEFAULT_POSIX_IPC_SOCKET_NAME = "ghostpilot-bridge.sock" as const;

export type ErrorCode =
  | "ERR_STALE_ELEMENT"
  | "ERR_INVALID_PARAMS"
  | "ERR_TIMEOUT"
  | "ERR_RESTRICTED_URL"
  | "ERR_CDP_DETACHED"
  | "ERR_NOT_FOUND"
  | "ERR_NATIVE_DISCONNECTED"
  | "ERR_EVAL_FAILED"
  | "ERR_UPLOAD_FAILED"
  | "ERR_HANDOVER_CANCELED"
  | "ERR_INTERNAL";

export interface DomainError {
  code: ErrorCode | string;
  message: string;
}

export type NativeAction =
  | "snapshot"
  | "interact"
  | "eval_js"
  | "network"
  | "upload"
  | "tabs"
  | "handover"
  | "stealth_resolve"
  | "stealth_diff"
  | "stealth_select_option"
  | "wait_for"
  | "scan_virtual_list"
  | "extract_content"
  | "windows"
  | "cookies"
  | "storage"
  | "downloads"
  | "history"
  | "bookmarks"
  | "clipboard"
  | "intercept"
  | "query"
  | "console"
  | "capabilities";

export interface NativeRequestFrame {
  type: "req";
  reqId: string;
  action: NativeAction;
  tabId?: number;
  payload?: Record<string, unknown>;
  timeoutMs?: number;
}

export interface NativeResponseFrame {
  type: "resp";
  reqId: string;
  ok: boolean;
  payload?: unknown;
  error?: DomainError;
}

export interface NativeEventFrame {
  type: "event";
  event: "risk_detected" | "handover_requested" | string;
  tabId?: number;
  payload?: Record<string, unknown>;
}

export interface NativePingFrame {
  type: "ping";
}

export interface NativePongFrame {
  type: "pong";
}

export interface NativeDataPlaneConfigFrame {
  type: "dataplane_config";
  port: number;
  token: string;
}

export interface NativeControlFrame {
  type: "control";
  action: "detach_all" | string;
}

export type NativeFrame =
  | NativeRequestFrame
  | NativeResponseFrame
  | NativeEventFrame
  | NativePingFrame
  | NativePongFrame
  | NativeDataPlaneConfigFrame
  | NativeControlFrame;

export interface Point {
  x: number;
  y: number;
}

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SnapshotArgs {
  tabId: number;
  includeScreenshot?: boolean;
  som?: boolean;
}

export interface SnapshotElement {
  id: number;
  role: string;
  name?: string;
  tag?: string;
  box?: BoundingBox;
  frameId?: string;
  disabled?: boolean;
  value?: string;
}

export interface SnapshotResult {
  url: string;
  title: string;
  elements: string;
  elementMap?: SnapshotElement[];
  network: NetworkEntry[];
  screenshot?: string;
  uploadId?: string;
}

export type InteractOp = "click" | "hover" | "type" | "scroll" | "drag" | "press_key";

export interface InteractArgs {
  tabId: number;
  op: InteractOp;
  elementId?: number;
  point?: Point;
  text?: string;
  key?: string;
  modifiers?: string[];
  deltaX?: number;
  deltaY?: number;
  targetElementId?: number;
  targetPoint?: Point;
  timeoutMs?: number;
}

export interface DOMDiff {
  mutated: boolean;
  added: number;
  removed: number;
  attributesChanged: number;
  textChanged: number;
  summary: string;
}

export interface ActionDiff {
  dom: DOMDiff;
  network: NetworkEntry[];
  urlBefore: string;
  urlAfter: string;
  urlChanged: boolean;
  stabilized: boolean;
  timedOut: boolean;
}

export interface InteractResult {
  ok: boolean;
  op: InteractOp;
  diff: ActionDiff;
}

export interface EvalJSArgs {
  tabId: number;
  expression: string;
  frameId?: string;
}

export interface EvalJSResult {
  result: unknown;
  type: string;
}

export type EvalJsResult = EvalJSResult;

export type NetworkAction = "list" | "get_body";

export interface NetworkArgs {
  tabId: number;
  action: NetworkAction;
  requestId?: string;
}

export interface NetworkEntry {
  requestId: string;
  method: string;
  url: string;
  status: number;
  durationMs: number;
}

export interface NetworkListResult {
  requests: NetworkEntry[];
}

export interface NetworkGetBodyResult {
  body: string;
  base64Encoded: boolean;
}

export interface UploadArgs {
  tabId: number;
  elementId: number;
  filePaths: string[];
}

export interface UploadResult {
  ok: boolean;
  count: number;
}

export type TabsAction = "list" | "open" | "close" | "activate";

export interface TabsArgs {
  action: TabsAction;
  url?: string;
  tabId?: number;
}

export interface TabInfo {
  tabId: number;
  url: string;
  title: string;
  active: boolean;
}

export interface TabsResult {
  tabs?: TabInfo[];
  tab?: TabInfo;
  ok?: boolean;
}

export interface HandoverArgs {
  tabId: number;
  reason: string;
}

export interface HandoverResult {
  status: "completed";
  handoverId: string;
  tabId: number;
  note?: string;
}

export class NativeFrameSizeError extends Error {
  readonly byteLength: number;
  readonly maxBytes: number;

  constructor(byteLength: number, maxBytes: number, message?: string) {
    super(
      message ??
        `Native frame size ${byteLength} bytes exceeds limit or is invalid (max ${maxBytes} bytes)`
    );
    this.name = "NativeFrameSizeError";
    this.byteLength = byteLength;
    this.maxBytes = maxBytes;
  }
}

export class NativeFrameParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NativeFrameParseError";
  }
}

export function encodeRawNativeFrame(
  payload: Buffer,
  options?: { maxBytes?: number }
): Buffer {
  const maxBytes = options?.maxBytes ?? MAX_NATIVE_HOST_TO_EXT_BYTES;
  if (payload.byteLength === 0 || payload.byteLength > maxBytes) {
    throw new NativeFrameSizeError(payload.byteLength, maxBytes);
  }
  const header = Buffer.allocUnsafe(NATIVE_FRAME_HEADER_SIZE);
  header.writeUInt32LE(payload.byteLength, 0);
  return Buffer.concat([header, payload]);
}

export function encodeNativeFrame(
  obj: unknown,
  options?: { maxBytes?: number }
): Buffer {
  const json = JSON.stringify(obj);
  if (json === undefined) {
    throw new NativeFrameParseError("Cannot encode undefined as native frame JSON");
  }
  const payload = Buffer.from(json, "utf8");
  return encodeRawNativeFrame(payload, options);
}

export class NativeFrameStream {
  private readonly maxFrameBytes: number;
  private buffer: Buffer = Buffer.alloc(0);

  constructor(options?: { maxFrameBytes?: number }) {
    this.maxFrameBytes = options?.maxFrameBytes ?? MAX_NATIVE_HOST_TO_EXT_BYTES;
  }

  get pendingBytes(): number {
    return this.buffer.byteLength;
  }

  push(chunk: Buffer): NativeFrame[] {
    if (chunk.byteLength > 0) {
      this.buffer =
        this.buffer.byteLength === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    }

    const frames: NativeFrame[] = [];
    while (this.buffer.byteLength >= NATIVE_FRAME_HEADER_SIZE) {
      const len = this.buffer.readUInt32LE(0);
      if (len === 0) {
        this.buffer = Buffer.alloc(0);
        throw new NativeFrameParseError("Zero-length native frame");
      }
      if (len > this.maxFrameBytes) {
        this.buffer = Buffer.alloc(0);
        throw new NativeFrameSizeError(len, this.maxFrameBytes);
      }
      if (this.buffer.byteLength < NATIVE_FRAME_HEADER_SIZE + len) {
        break;
      }

      const payloadBuf = this.buffer.subarray(
        NATIVE_FRAME_HEADER_SIZE,
        NATIVE_FRAME_HEADER_SIZE + len
      );
      this.buffer = this.buffer.subarray(NATIVE_FRAME_HEADER_SIZE + len);

      let parsed: unknown;
      try {
        parsed = JSON.parse(payloadBuf.toString("utf8"));
      } catch (err) {
        throw new NativeFrameParseError(
          `Invalid JSON in native frame: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed) ||
        typeof (parsed as { type?: unknown }).type !== "string"
      ) {
        throw new NativeFrameParseError(
          "Native frame payload must be a JSON object with a string 'type' field"
        );
      }

      frames.push(parsed as NativeFrame);
    }

    return frames;
  }

  assertDrained(): void {
    if (this.buffer.byteLength > 0) {
      throw new NativeFrameParseError(
        `NativeFrameStream has ${this.buffer.byteLength} trailing unread bytes`
      );
    }
  }
}

export function resolveTestIpcPath(prefix = "wb-e2e"): string {
  const id = `${prefix}-${process.pid}-${randomUUID()}`;
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\${id}`;
  }
  return path.join(os.tmpdir(), `${id}.sock`);
}

interface FrameWaiter {
  predicate: (frame: NativeFrame) => boolean;
  resolve: (frame: NativeFrame) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class NativeFrameConnection {
  private readonly readable: NodeJS.ReadableStream;
  private readonly writable: NodeJS.WritableStream;
  private readonly onCloseCallback?: () => Promise<void> | void;
  private readonly stream: NativeFrameStream;
  private readonly frameQueue: NativeFrame[] = [];
  private readonly waiters: FrameWaiter[] = [];
  private readonly frameListeners = new Set<(frame: NativeFrame) => void>();
  private readonly errorListeners = new Set<(err: Error) => void>();
  private readonly closeWaiters: Array<() => void> = [];
  private closed = false;

  constructor(
    readable: NodeJS.ReadableStream,
    writable: NodeJS.WritableStream,
    onClose?: () => Promise<void> | void,
    options?: { maxFrameBytes?: number }
  ) {
    this.readable = readable;
    this.writable = writable;
    this.onCloseCallback = onClose;
    this.stream = new NativeFrameStream({ maxFrameBytes: options?.maxFrameBytes });

    this.readable.on("data", this.handleData);
    this.readable.on("end", this.handleStreamClosed);
    this.readable.on("close", this.handleStreamClosed);
    this.readable.on("error", this.handleStreamError);
    this.writable.on("error", this.handleStreamError);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private readonly handleData = (chunk: Buffer | string): void => {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    let frames: NativeFrame[];
    try {
      frames = this.stream.push(buf);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.notifyError(error);
      return;
    }

    for (const frame of frames) {
      for (const listener of this.frameListeners) {
        listener(frame);
      }

      const waiterIndex = this.waiters.findIndex((waiter) => {
        try {
          return waiter.predicate(frame);
        } catch {
          return false;
        }
      });

      if (waiterIndex !== -1) {
        const [waiter] = this.waiters.splice(waiterIndex, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(frame);
      } else {
        this.frameQueue.push(frame);
      }
    }
  };

  private readonly handleStreamError = (err: Error): void => {
    this.notifyError(err);
  };

  private readonly handleStreamClosed = (): void => {
    if (this.closed) {
      return;
    }
    this.closed = true;

    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      clearTimeout(waiter.timer);
      waiter.reject(new Error("NativeFrameConnection closed before expected frame arrived"));
    }

    while (this.closeWaiters.length > 0) {
      const resolve = this.closeWaiters.shift()!;
      resolve();
    }
  };

  private notifyError(err: Error): void {
    for (const listener of this.errorListeners) {
      listener(err);
    }
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
  }

  async send(
    frame: NativeFrame | Record<string, unknown>,
    options?: { maxBytes?: number }
  ): Promise<void> {
    const encoded = encodeNativeFrame(frame, options);
    await this.sendRaw(encoded);
  }

  async sendRaw(rawBytes: Buffer): Promise<void> {
    if (this.closed) {
      throw new Error("Cannot write to a closed NativeFrameConnection");
    }
    await new Promise<void>((resolve, reject) => {
      this.writable.write(rawBytes, (err?: Error | null) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
  }

  onFrame(listener: (frame: NativeFrame) => void): () => void {
    this.frameListeners.add(listener);
    return () => {
      this.frameListeners.delete(listener);
    };
  }

  onError(listener: (err: Error) => void): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  waitForFrame(
    predicate: (frame: NativeFrame) => boolean,
    timeoutMs = 5_000
  ): Promise<NativeFrame> {
    const queuedIndex = this.frameQueue.findIndex((frame) => {
      try {
        return predicate(frame);
      } catch {
        return false;
      }
    });
    if (queuedIndex !== -1) {
      const [matched] = this.frameQueue.splice(queuedIndex, 1);
      return Promise.resolve(matched);
    }

    if (this.closed) {
      return Promise.reject(
        new Error("NativeFrameConnection is already closed and no matching frame is queued")
      );
    }

    return new Promise<NativeFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) {
          this.waiters.splice(idx, 1);
        }
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for native frame`));
      }, timeoutMs);

      const waiter: FrameWaiter = {
        predicate,
        resolve,
        reject,
        timer
      };
      this.waiters.push(waiter);
    });
  }

  nextFrame(timeoutMs = 5_000): Promise<NativeFrame> {
    return this.waitForFrame(() => true, timeoutMs);
  }

  waitForClose(timeoutMs = 5_000): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.closeWaiters.indexOf(onClose);
        if (idx !== -1) {
          this.closeWaiters.splice(idx, 1);
        }
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for NativeFrameConnection close`));
      }, timeoutMs);

      const onClose = (): void => {
        clearTimeout(timer);
        resolve();
      };
      this.closeWaiters.push(onClose);
    });
  }

  async close(): Promise<void> {
    if (this.onCloseCallback) {
      await this.onCloseCallback();
    } else {
      await new Promise<void>((resolve) => {
        this.writable.end(() => resolve());
      });
    }
    this.handleStreamClosed();
  }
}

export class IpcRelayServer {
  readonly ipcPath: string;
  private readonly server: net.Server;
  private readonly maxFrameBytes?: number;
  private readonly acceptedSockets = new Set<net.Socket>();
  private readonly pendingConnections: NativeFrameConnection[] = [];
  private readonly connectionWaiters: Array<{
    resolve: (conn: NativeFrameConnection) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  private closed = false;

  private constructor(ipcPath: string, server: net.Server, maxFrameBytes?: number) {
    this.ipcPath = ipcPath;
    this.server = server;
    this.maxFrameBytes = maxFrameBytes;

    this.server.on("connection", (socket) => {
      this.acceptedSockets.add(socket);
      socket.once("close", () => {
        this.acceptedSockets.delete(socket);
      });

      const conn = new NativeFrameConnection(
        socket,
        socket,
        () =>
          new Promise<void>((resolve) => {
            if (socket.destroyed) {
              resolve();
              return;
            }
            socket.end(() => {
              socket.destroy();
              resolve();
            });
          }),
        { maxFrameBytes: this.maxFrameBytes }
      );

      if (this.connectionWaiters.length > 0) {
        const waiter = this.connectionWaiters.shift()!;
        clearTimeout(waiter.timer);
        waiter.resolve(conn);
      } else {
        this.pendingConnections.push(conn);
      }
    });
  }

  static async listen(
    ipcPath: string = resolveTestIpcPath("wb-e2e-relay"),
    options?: { maxFrameBytes?: number }
  ): Promise<IpcRelayServer> {
    if (process.platform !== "win32") {
      try {
        fs.unlinkSync(ipcPath);
      } catch {
        // ignore missing socket file
      }
    }

    const server = net.createServer();
    const relay = new IpcRelayServer(ipcPath, server, options?.maxFrameBytes);

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(ipcPath);
    });

    return relay;
  }

  waitForConnection(timeoutMs = 5_000): Promise<NativeFrameConnection> {
    if (this.pendingConnections.length > 0) {
      return Promise.resolve(this.pendingConnections.shift()!);
    }
    if (this.closed) {
      return Promise.reject(new Error("IpcRelayServer is closed"));
    }

    return new Promise<NativeFrameConnection>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.connectionWaiters.indexOf(waiter);
        if (idx !== -1) {
          this.connectionWaiters.splice(idx, 1);
        }
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for IPC connection`));
      }, timeoutMs);

      const waiter = { resolve, reject, timer };
      this.connectionWaiters.push(waiter);
    });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;

    while (this.connectionWaiters.length > 0) {
      const waiter = this.connectionWaiters.shift()!;
      clearTimeout(waiter.timer);
      waiter.reject(new Error("IpcRelayServer closed before connection arrived"));
    }

    for (const socket of this.acceptedSockets) {
      socket.destroy();
    }
    this.acceptedSockets.clear();

    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });

    if (process.platform !== "win32") {
      try {
        fs.unlinkSync(this.ipcPath);
      } catch {
        // ignore
      }
    }
  }
}

export async function connectIpc(
  ipcPath: string,
  options?: { maxFrameBytes?: number; timeoutMs?: number }
): Promise<NativeFrameConnection> {
  const timeoutMs = options?.timeoutMs ?? 5_000;
  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const client = net.createConnection(ipcPath);
    const timer = setTimeout(() => {
      client.destroy();
      reject(new Error(`Timed out after ${timeoutMs}ms connecting to IPC path ${ipcPath}`));
    }, timeoutMs);

    const onError = (err: Error): void => {
      clearTimeout(timer);
      client.off("connect", onConnect);
      reject(err);
    };
    const onConnect = (): void => {
      clearTimeout(timer);
      client.off("error", onError);
      resolve(client);
    };

    client.once("error", onError);
    client.once("connect", onConnect);
  });

  return new NativeFrameConnection(
    socket,
    socket,
    () =>
      new Promise<void>((resolve) => {
        if (socket.destroyed) {
          resolve();
          return;
        }
        socket.end(() => {
          socket.destroy();
          resolve();
        });
      }),
    { maxFrameBytes: options?.maxFrameBytes }
  );
}

export type MockActionHandler = (req: NativeRequestFrame) => Promise<unknown> | unknown;

export class MockNativeExtension {
  private readonly conn: NativeFrameConnection;
  private readonly childProcess?: ChildProcess;
  private readonly handlers = new Map<NativeAction, MockActionHandler>();
  private readonly _receivedFrames: NativeFrame[] = [];
  private readonly _receivedControls: NativeControlFrame[] = [];
  private _dataplaneConfig?: { port: number; token: string };
  private _detachAllCount = 0;
  private _stderr = "";
  private heartbeatTimer?: NodeJS.Timeout;

  private constructor(conn: NativeFrameConnection, childProcess?: ChildProcess) {
    this.conn = conn;
    this.childProcess = childProcess;

    if (this.childProcess?.stderr) {
      this.childProcess.stderr.on("data", (chunk: Buffer | string) => {
        this._stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      });
    }

    this.conn.onFrame((frame) => {
      this._receivedFrames.push(frame);
      if (frame.type === "dataplane_config") {
        this._dataplaneConfig = { port: frame.port, token: frame.token };
      } else if (frame.type === "control") {
        this._receivedControls.push(frame);
        if (frame.action === "detach_all") {
          this._detachAllCount += 1;
        }
      } else if (frame.type === "ping") {
        void this.conn.send({ type: "pong" }).catch(() => {
          // ignore send errors during teardown
        });
      } else if (frame.type === "req") {
        void this.handleRequest(frame);
      }
    });
  }

  static attachConnection(conn: NativeFrameConnection): MockNativeExtension {
    return new MockNativeExtension(conn);
  }

  static async connectToIpc(
    ipcPath: string,
    options?: { maxFrameBytes?: number; timeoutMs?: number }
  ): Promise<MockNativeExtension> {
    const conn = await connectIpc(ipcPath, options);
    return new MockNativeExtension(conn);
  }

  static spawnNativeHost(
    binPath: string,
    ipcPath: string,
    args: string[] = ["--native-host"],
    env?: NodeJS.ProcessEnv
  ): MockNativeExtension {
    const child = spawn(binPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      env: {
        ...process.env,
        ...env,
        WB_BRIDGE_IPC: ipcPath
      }
    });

    if (!child.stdout || !child.stdin) {
      throw new Error("Failed to open stdio pipes for native host child process");
    }

    const conn = new NativeFrameConnection(child.stdout, child.stdin, async () => {
      await new Promise<void>((resolve) => {
        if (
          !child.stdin ||
          child.stdin.destroyed ||
          child.stdin.writableEnded ||
          child.exitCode !== null ||
          child.signalCode !== null
        ) {
          resolve();
          return;
        }
        const endTimer = setTimeout(() => resolve(), 300);
        child.stdin.end(() => {
          clearTimeout(endTimer);
          resolve();
        });
      });
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 2_000);
        child.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    });

    return new MockNativeExtension(conn, child);
  }

  get connection(): NativeFrameConnection {
    return this.conn;
  }

  get dataplaneConfig(): { port: number; token: string } | undefined {
    return this._dataplaneConfig;
  }

  get receivedFrames(): readonly NativeFrame[] {
    return this._receivedFrames;
  }

  get receivedControls(): readonly NativeControlFrame[] {
    return this._receivedControls;
  }

  get detachAllCount(): number {
    return this._detachAllCount;
  }

  getStderr(): string {
    return this._stderr;
  }

  onAction(action: NativeAction, handler: MockActionHandler): this {
    this.handlers.set(action, handler);
    return this;
  }

  private async handleRequest(req: NativeRequestFrame): Promise<void> {
    const handler = this.handlers.get(req.action);
    if (!handler) {
      await this.conn
        .send({
          type: "resp",
          reqId: req.reqId,
          ok: false,
          error: {
            code: "ERR_NOT_FOUND",
            message: `No mock handler registered for action "${req.action}"`
          }
        })
        .catch(() => {});
      return;
    }

    try {
      const payload = await handler(req);
      await this.conn.send({
        type: "resp",
        reqId: req.reqId,
        ok: true,
        payload
      });
    } catch (err) {
      const domainErr =
        typeof err === "object" &&
        err !== null &&
        typeof (err as { code?: unknown }).code === "string" &&
        typeof (err as { message?: unknown }).message === "string"
          ? {
              code: (err as { code: string }).code,
              message: (err as { message: string }).message
            }
          : {
              code: "ERR_INTERNAL",
              message: err instanceof Error ? err.message : String(err)
            };

      await this.conn
        .send({
          type: "resp",
          reqId: req.reqId,
          ok: false,
          error: domainErr
        })
        .catch(() => {});
    }
  }

  async sendPing(timeoutMs = 5_000): Promise<NativePongFrame> {
    const pongPromise = this.conn.waitForFrame(
      (frame): frame is NativePongFrame => frame.type === "pong",
      timeoutMs
    );
    await this.conn.send({ type: "ping" });
    return (await pongPromise) as NativePongFrame;
  }

  startHeartbeat(intervalMs: number = KEEPALIVE_INTERVAL_MS): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      void this.conn.send({ type: "ping" }).catch(() => {});
    }, intervalMs);
    this.heartbeatTimer.unref();
  }

  stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  async emitEvent(
    event: string,
    tabId?: number,
    payload?: Record<string, unknown>
  ): Promise<void> {
    const frame: NativeEventFrame = {
      type: "event",
      event,
      ...(tabId !== undefined ? { tabId } : {}),
      ...(payload !== undefined ? { payload } : {})
    };
    await this.conn.send(frame);
  }

  async waitForControl(action: string, timeoutMs = 5_000): Promise<NativeControlFrame> {
    const existing = this._receivedControls.find((ctrl) => ctrl.action === action);
    if (existing) {
      return existing;
    }
    const frame = await this.conn.waitForFrame(
      (f): f is NativeControlFrame => f.type === "control" && f.action === action,
      timeoutMs
    );
    return frame as NativeControlFrame;
  }

  async waitForDataPlaneConfig(timeoutMs = 5_000): Promise<NativeDataPlaneConfigFrame> {
    if (this._dataplaneConfig) {
      return {
        type: "dataplane_config",
        port: this._dataplaneConfig.port,
        token: this._dataplaneConfig.token
      };
    }
    const frame = await this.conn.waitForFrame(
      (f): f is NativeDataPlaneConfigFrame => f.type === "dataplane_config",
      timeoutMs
    );
    return frame as NativeDataPlaneConfigFrame;
  }

  waitForDisconnect(timeoutMs = 5_000): Promise<void> {
    return this.conn.waitForClose(timeoutMs);
  }

  async close(): Promise<void> {
    this.stopHeartbeat();
    await this.conn.close();
  }
}
