import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";

export interface McpSpawnOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  defaultTimeoutMs?: number;
  windowsHide?: boolean;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number | string;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: unknown;
  error?: JsonRpcError;
}

export interface StdoutCorruption {
  raw: string;
  reason: string;
  timestamp: number;
}

export interface McpInitializeResult {
  protocolVersion: string;
  capabilities: { tools?: { listChanged?: boolean } };
  serverInfo: { name: string; version: string };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpTextContent {
  type: "text";
  text: string;
}

export interface McpCallToolRawResult {
  content: McpTextContent[];
  isError?: boolean;
}

export interface McpCallToolResult<T = unknown> {
  raw: McpCallToolRawResult;
  isError: boolean;
  text: string;
  parsed?: T;
}

export class McpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(`MCP JSON-RPC error (${code}): ${message}`);
    this.name = "McpRpcError";
    this.code = code;
    this.data = data;
  }
}

export class McpStdoutCorruptionError extends Error {
  readonly corruptions: readonly StdoutCorruption[];

  constructor(corruptions: readonly StdoutCorruption[]) {
    const preview = corruptions.map((c) => `${c.reason} (${JSON.stringify(c.raw)})`).join("; ");
    super(`MCP stdout corruption detected: ${preview}`);
    this.name = "McpStdoutCorruptionError";
    this.corruptions = [...corruptions];
  }
}

export class McpTimeoutError extends Error {
  readonly method: string;
  readonly timeoutMs: number;

  constructor(method: string, timeoutMs: number) {
    super(`MCP request "${method}" timed out after ${timeoutMs}ms`);
    this.name = "McpTimeoutError";
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

export class McpProcessExitError extends Error {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;

  constructor(exitCode: number | null, signal: NodeJS.Signals | null, stderr: string) {
    super(
      `MCP process exited unexpectedly (code=${exitCode}, signal=${signal})${
        stderr.trim() ? `; stderr=${stderr.trim()}` : ""
      }`
    );
    this.name = "McpProcessExitError";
    this.exitCode = exitCode;
    this.signal = signal;
    this.stderr = stderr;
  }
}

interface PendingRpc {
  id: number;
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const SPAWN_OPTION_KEYS = new Set(["env", "cwd", "defaultTimeoutMs", "windowsHide"]);

function normalizeSpawnOptions(
  optionsOrEnv?: McpSpawnOptions | NodeJS.ProcessEnv
): McpSpawnOptions {
  if (!optionsOrEnv) {
    return {};
  }
  const keys = Object.keys(optionsOrEnv);
  const looksLikeOptions = keys.every((key) => SPAWN_OPTION_KEYS.has(key));
  if (looksLikeOptions) {
    return optionsOrEnv as McpSpawnOptions;
  }
  return { env: optionsOrEnv as NodeJS.ProcessEnv };
}

export class McpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly defaultTimeoutMs: number;
  private nextId = 1;
  private readonly pending = new Map<number | string, PendingRpc>();
  private readonly notifications: JsonRpcNotification[] = [];
  private readonly stdoutCorruptions: StdoutCorruption[] = [];
  private stdoutRemainder: Buffer = Buffer.alloc(0);
  private stderrBuffer = "";
  private stdinClosed = false;
  private closed = false;
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private readonly exitWaiters: Array<
    (info: { code: number | null; signal: NodeJS.Signals | null }) => void
  > = [];

  private constructor(child: ChildProcessWithoutNullStreams, defaultTimeoutMs: number) {
    this.child = child;
    this.defaultTimeoutMs = defaultTimeoutMs;

    this.child.stdout.on("data", this.handleStdoutChunk);
    this.child.stdout.on("end", this.handleStdoutEnd);
    this.child.stderr.on("data", this.handleStderrChunk);
    this.child.on("exit", (code, signal) => {
      this.exitInfo = { code, signal };
    });
    this.child.on("close", this.handleProcessClose);
    this.child.on("error", this.handleProcessError);
  }

  static spawn(
    binPath: string,
    args: string[] = [],
    optionsOrEnv?: McpSpawnOptions | NodeJS.ProcessEnv
  ): McpClient {
    const opts = normalizeSpawnOptions(optionsOrEnv);
    const child = spawn(binPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: opts.windowsHide ?? true,
      cwd: opts.cwd,
      env: opts.env ? { ...process.env, ...opts.env } : process.env
    });

    return new McpClient(child, opts.defaultTimeoutMs ?? 15_000);
  }

  private readonly handleStderrChunk = (chunk: Buffer | string): void => {
    this.stderrBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  };

  private readonly handleStdoutChunk = (chunk: Buffer | string): void => {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    this.stdoutRemainder =
      this.stdoutRemainder.byteLength === 0
        ? Buffer.from(buf)
        : Buffer.concat([this.stdoutRemainder, buf]);

    let nlIndex: number;
    while ((nlIndex = this.stdoutRemainder.indexOf(0x0a)) !== -1) {
      let lineBuf = this.stdoutRemainder.subarray(0, nlIndex);
      this.stdoutRemainder = this.stdoutRemainder.subarray(nlIndex + 1);
      if (lineBuf.byteLength > 0 && lineBuf[lineBuf.byteLength - 1] === 0x0d) {
        lineBuf = lineBuf.subarray(0, lineBuf.byteLength - 1);
      }

      const line = lineBuf.toString("utf8");
      if (line.trim().length === 0) {
        this.recordCorruption(line, "Blank/whitespace line on MCP stdout");
        continue;
      }
      this.processJsonRpcLine(line);
    }
  };

  private readonly handleStdoutEnd = (): void => {
    if (this.stdoutRemainder.byteLength > 0) {
      const remainder = this.stdoutRemainder.toString("utf8");
      this.stdoutRemainder = Buffer.alloc(0);
      this.recordCorruption(remainder, "Unterminated non-JSON trailing bytes on stdout");
    }
  };

  private readonly handleProcessClose = (
    code: number | null,
    signal: NodeJS.Signals | null
  ): void => {
    this.closed = true;
    const info = this.exitInfo ?? { code, signal };
    this.exitInfo = info;

    if (this.stdoutRemainder.byteLength > 0) {
      const remainder = this.stdoutRemainder.toString("utf8");
      this.stdoutRemainder = Buffer.alloc(0);
      this.recordCorruption(remainder, "Unterminated non-JSON trailing bytes on stdout");
    }

    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new McpProcessExitError(info.code, info.signal, this.stderrBuffer));
    }

    while (this.exitWaiters.length > 0) {
      const resolve = this.exitWaiters.shift()!;
      resolve(info);
    }
  };

  private readonly handleProcessError = (err: Error): void => {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(err);
    }
  };

  private recordCorruption(raw: string, reason: string): void {
    this.stdoutCorruptions.push({
      raw,
      reason,
      timestamp: Date.now()
    });
    const corruptionErr = new McpStdoutCorruptionError(this.stdoutCorruptions);
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(corruptionErr);
    }
  }

  private processJsonRpcLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      this.recordCorruption(
        line,
        `Non-JSON line on MCP stdout: ${err instanceof Error ? err.message : String(err)}`
      );
      return;
    }

    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed) ||
      (parsed as { jsonrpc?: unknown }).jsonrpc !== "2.0"
    ) {
      this.recordCorruption(line, "Invalid JSON-RPC 2.0 envelope on MCP stdout");
      return;
    }

    const msg = parsed as Record<string, unknown>;
    if ("id" in msg && msg.id !== undefined) {
      const resp = msg as unknown as JsonRpcResponse;
      if (resp.id === null) {
        const firstEntry = this.pending.values().next().value as PendingRpc | undefined;
        if (firstEntry) {
          clearTimeout(firstEntry.timer);
          this.pending.delete(firstEntry.id);
          if (resp.error) {
            firstEntry.reject(
              new McpRpcError(resp.error.code, resp.error.message, resp.error.data)
            );
          } else {
            firstEntry.resolve(resp.result);
          }
        }
        return;
      }

      const pending = this.pending.get(resp.id);
      if (!pending) {
        return;
      }
      clearTimeout(pending.timer);
      this.pending.delete(resp.id);

      if (resp.error) {
        pending.reject(new McpRpcError(resp.error.code, resp.error.message, resp.error.data));
      } else {
        pending.resolve(resp.result);
      }
      return;
    }

    if (typeof msg.method === "string") {
      this.notifications.push({
        jsonrpc: "2.0",
        method: msg.method,
        ...(msg.params !== undefined ? { params: msg.params } : {})
      });
    }
  }

  request<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs: number = this.defaultTimeoutMs
  ): Promise<T> {
    if (this.stdoutCorruptions.length > 0) {
      return Promise.reject(new McpStdoutCorruptionError(this.stdoutCorruptions));
    }
    if (this.closed) {
      const info = this.exitInfo ?? { code: null, signal: null };
      return Promise.reject(new McpProcessExitError(info.code, info.signal, this.stderrBuffer));
    }
    if (this.stdinClosed) {
      return Promise.reject(new Error(`Cannot send MCP request "${method}" after stdin was closed`));
    }

    const id = this.nextId++;
    const payload: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {})
    };

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new McpTimeoutError(method, timeoutMs));
      }, timeoutMs);

      this.pending.set(id, {
        id,
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer
      });

      this.child.stdin.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (err) {
          const entry = this.pending.get(id);
          if (entry) {
            clearTimeout(entry.timer);
            this.pending.delete(id);
            entry.reject(err);
          }
        }
      });
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed || this.stdinClosed) {
      return;
    }
    const payload: JsonRpcNotification = {
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {})
    };
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  initialize(
    clientInfo: { name: string; version: string } = {
      name: "wb-e2e-harness",
      version: "1.0.0"
    },
    protocolVersion = "2024-11-05",
    timeoutMs?: number
  ): Promise<McpInitializeResult> {
    return this.request<McpInitializeResult>(
      "initialize",
      {
        protocolVersion,
        capabilities: {},
        clientInfo
      },
      timeoutMs
    );
  }

  notifyInitialized(): void {
    this.notify("notifications/initialized");
  }

  ping(timeoutMs?: number): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("ping", {}, timeoutMs);
  }

  async listTools(timeoutMs?: number): Promise<McpToolDefinition[]> {
    const res = await this.request<{ tools: McpToolDefinition[] }>("tools/list", {}, timeoutMs);
    return res.tools;
  }

  async callTool<T = unknown>(
    name: string,
    args: Record<string, unknown> = {},
    timeoutMs?: number
  ): Promise<McpCallToolResult<T>> {
    const raw = await this.request<McpCallToolRawResult>(
      "tools/call",
      { name, arguments: args },
      timeoutMs
    );
    const text = raw.content?.map((item) => item.text).join("\n") ?? "";
    let parsed: T | undefined;
    if (raw.content?.[0]?.type === "text" && text.trim().length > 0) {
      try {
        parsed = JSON.parse(text) as T;
      } catch {
        parsed = undefined;
      }
    }
    return {
      raw,
      isError: Boolean(raw.isError),
      text,
      parsed
    };
  }

  getStderr(): string {
    return this.stderrBuffer;
  }

  getStderrLines(): string[] {
    if (!this.stderrBuffer) {
      return [];
    }
    return this.stderrBuffer.split(/\r?\n/).filter((line) => line.length > 0);
  }

  getStdoutCorruptions(): readonly StdoutCorruption[] {
    return this.stdoutCorruptions;
  }

  assertNoStdoutCorruption(): void {
    if (this.stdoutCorruptions.length > 0) {
      throw new McpStdoutCorruptionError(this.stdoutCorruptions);
    }
  }

  getNotifications(): readonly JsonRpcNotification[] {
    return this.notifications;
  }

  async closeStdin(): Promise<void> {
    if (this.stdinClosed) {
      return;
    }
    this.stdinClosed = true;
    await new Promise<void>((resolve) => {
      if (this.child.stdin.destroyed || this.child.stdin.writableEnded) {
        resolve();
        return;
      }
      this.child.stdin.end(() => resolve());
    });
  }

  waitForExit(
    timeoutMs = 5_000
  ): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    if (this.closed && this.exitInfo) {
      return Promise.resolve(this.exitInfo);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.exitWaiters.indexOf(onClose);
        if (idx !== -1) {
          this.exitWaiters.splice(idx, 1);
        }
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for MCP process exit`));
      }, timeoutMs);

      const onClose = (info: { code: number | null; signal: NodeJS.Signals | null }): void => {
        clearTimeout(timer);
        resolve(info);
      };
      this.exitWaiters.push(onClose);
    });
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): void {
    if (!this.closed) {
      this.child.kill(signal);
    }
  }

  async dispose(timeoutMs = 3_000): Promise<void> {
    if (this.closed) {
      return;
    }
    try {
      await this.closeStdin();
    } catch {
      // ignore stdin errors during dispose
    }
    try {
      await this.waitForExit(timeoutMs);
      return;
    } catch {
      this.kill("SIGKILL");
      await this.waitForExit(1_000).catch(() => {});
    }
  }
}
