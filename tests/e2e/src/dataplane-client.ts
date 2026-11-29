import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface HealthResponse {
  ok: boolean;
}

export interface UploadRequest {
  reqId: string;
  data: string;
}

export interface UploadResponse {
  ok: boolean;
  uploadId: string;
}

export interface HandoverCompleteRequest {
  handoverId: string;
  resumed: boolean;
  note?: string;
}

export interface HandoverCompleteResponse {
  ok: boolean;
}

export type DataPlaneAuthMode = "bearer" | "header" | "none";

export interface HttpResult<T> {
  status: number;
  body: T;
  rawText: string;
}

export interface StoredUpload {
  uploadId: string;
  reqId: string;
  data: string;
  byteLength: number;
  receivedAt: number;
}

function buildAuthHeaders(
  authMode: DataPlaneAuthMode,
  token: string | undefined
): Record<string, string> {
  if (authMode === "none" || token === undefined) {
    return {};
  }
  if (authMode === "bearer") {
    return { Authorization: `Bearer ${token}` };
  }
  return { "X-WB-Token": token };
}

async function parseHttpResponse<T>(response: Response): Promise<HttpResult<T>> {
  const rawText = await response.text();
  let body: T;
  try {
    body = JSON.parse(rawText) as T;
  } catch {
    body = rawText as unknown as T;
  }
  return {
    status: response.status,
    body,
    rawText
  };
}

export class DataPlaneClient {
  readonly baseUrl: string;
  private readonly token?: string;
  private readonly authMode: DataPlaneAuthMode;

  constructor(options: { baseUrl: string; token?: string; authMode?: DataPlaneAuthMode }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.authMode = options.authMode ?? "bearer";
  }

  static fromPort(
    port: number,
    token?: string,
    authMode: DataPlaneAuthMode = "bearer"
  ): DataPlaneClient {
    return new DataPlaneClient({
      baseUrl: `http://127.0.0.1:${port}`,
      token,
      authMode
    });
  }

  async health(timeoutMs = 5_000): Promise<HttpResult<HealthResponse>> {
    const response = await fetch(`${this.baseUrl}/health`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs)
    });
    return parseHttpResponse<HealthResponse>(response);
  }

  async upload(
    reqId: string,
    data: string,
    options?: {
      authMode?: DataPlaneAuthMode;
      token?: string;
      rawBody?: boolean;
      timeoutMs?: number;
    }
  ): Promise<HttpResult<UploadResponse & { error?: string }>> {
    const authMode = options?.authMode ?? this.authMode;
    const token = options?.token !== undefined ? options.token : this.token;
    const timeoutMs = options?.timeoutMs ?? 10_000;
    const authHeaders = buildAuthHeaders(authMode, token);

    const isRaw = options?.rawBody === true;
    const headers: Record<string, string> = isRaw
      ? {
          ...authHeaders,
          "Content-Type": "application/octet-stream",
          "X-WB-ReqId": reqId
        }
      : {
          ...authHeaders,
          "Content-Type": "application/json"
        };

    const body = isRaw ? data : JSON.stringify({ reqId, data } satisfies UploadRequest);

    const response = await fetch(`${this.baseUrl}/upload`, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs)
    });
    return parseHttpResponse<UploadResponse & { error?: string }>(response);
  }

  async handoverComplete(
    payload: HandoverCompleteRequest,
    options?: {
      authMode?: DataPlaneAuthMode;
      token?: string;
      timeoutMs?: number;
    }
  ): Promise<HttpResult<HandoverCompleteResponse & { error?: string }>> {
    const authMode = options?.authMode ?? this.authMode;
    const token = options?.token !== undefined ? options.token : this.token;
    const timeoutMs = options?.timeoutMs ?? 5_000;

    const response = await fetch(`${this.baseUrl}/ipc/handover_complete`, {
      method: "POST",
      headers: {
        ...buildAuthHeaders(authMode, token),
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs)
    });
    return parseHttpResponse<HandoverCompleteResponse & { error?: string }>(response);
  }
}

function timingSafeMatch(candidate: string | undefined, expected: string): boolean {
  if (!candidate) {
    return false;
  }
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function readRequestBody(req: http.IncomingMessage, maxBodyBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    req.on("data", (chunk: Buffer) => {
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBodyBytes) {
        req.destroy();
        reject(Object.assign(new Error("Payload too large"), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload)
  });
  res.end(payload);
}

export class MockDataPlaneServer {
  readonly port: number;
  readonly token: string;
  readonly baseUrl: string;
  private readonly server: http.Server;
  private readonly maxBodyBytes: number;
  private readonly uploads = new Map<string, StoredUpload>();
  private readonly handoverCompletions: HandoverCompleteRequest[] = [];

  private constructor(
    server: http.Server,
    port: number,
    token: string,
    maxBodyBytes: number
  ) {
    this.server = server;
    this.port = port;
    this.token = token;
    this.baseUrl = `http://127.0.0.1:${port}`;
    this.maxBodyBytes = maxBodyBytes;
  }

  static async start(options?: {
    token?: string;
    maxBodyBytes?: number;
    ttlMs?: number;
  }): Promise<MockDataPlaneServer> {
    const token = options?.token ?? crypto.randomBytes(32).toString("hex");
    const maxBodyBytes = options?.maxBodyBytes ?? 16 * 1024 * 1024;

    let instance: MockDataPlaneServer;
    const server = http.createServer((req, res) => {
      void instance.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const address = server.address() as AddressInfo;
    instance = new MockDataPlaneServer(server, address.port, token, maxBodyBytes);
    return instance;
  }

  private isAuthorized(req: http.IncomingMessage): boolean {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
      const provided = authHeader.slice("Bearer ".length);
      if (timingSafeMatch(provided, this.token)) {
        return true;
      }
    }
    const wbToken = req.headers["x-wb-token"];
    if (typeof wbToken === "string" && timingSafeMatch(wbToken, this.token)) {
      return true;
    }
    return false;
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const method = req.method ?? "GET";
    const reqUrl = new URL(req.url ?? "/", this.baseUrl);

    if (method === "GET" && reqUrl.pathname === "/health") {
      sendJson(res, 200, { ok: true } satisfies HealthResponse);
      return;
    }

    if (method === "POST" && reqUrl.pathname === "/upload") {
      if (!this.isAuthorized(req)) {
        sendJson(res, 401, { ok: false, error: "unauthorized" });
        return;
      }

      let bodyBuf: Buffer;
      try {
        bodyBuf = await readRequestBody(req, this.maxBodyBytes);
      } catch (err) {
        const status =
          typeof err === "object" &&
          err !== null &&
          typeof (err as { statusCode?: unknown }).statusCode === "number"
            ? (err as { statusCode: number }).statusCode
            : 400;
        sendJson(res, status, {
          ok: false,
          error: err instanceof Error ? err.message : "Failed to read body"
        });
        return;
      }

      const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
      let reqId = "";
      let data = "";

      if (contentType.includes("application/json")) {
        try {
          const parsed = JSON.parse(bodyBuf.toString("utf8")) as Partial<UploadRequest>;
          if (typeof parsed.reqId !== "string" || typeof parsed.data !== "string") {
            sendJson(res, 400, { ok: false, error: "reqId and data must be strings" });
            return;
          }
          reqId = parsed.reqId;
          data = parsed.data;
        } catch {
          sendJson(res, 400, { ok: false, error: "Invalid JSON body" });
          return;
        }
      } else {
        const headerReqId = req.headers["x-wb-reqid"];
        if (typeof headerReqId !== "string" || headerReqId.trim().length === 0) {
          sendJson(res, 400, { ok: false, error: "Missing X-WB-ReqId header for raw upload" });
          return;
        }
        reqId = headerReqId;
        data = bodyBuf.toString("utf8");
      }

      const uploadId = `upl_${crypto.randomUUID()}`;
      this.uploads.set(uploadId, {
        uploadId,
        reqId,
        data,
        byteLength: Buffer.byteLength(data, "utf8"),
        receivedAt: Date.now()
      });

      sendJson(res, 200, { ok: true, uploadId } satisfies UploadResponse);
      return;
    }

    if (method === "POST" && reqUrl.pathname === "/ipc/handover_complete") {
      if (!this.isAuthorized(req)) {
        sendJson(res, 401, { ok: false, error: "unauthorized" });
        return;
      }

      let bodyBuf: Buffer;
      try {
        bodyBuf = await readRequestBody(req, 1024 * 1024);
      } catch {
        sendJson(res, 400, { ok: false, error: "Failed to read body" });
        return;
      }

      try {
        const parsed = JSON.parse(bodyBuf.toString("utf8")) as Partial<HandoverCompleteRequest>;
        if (typeof parsed.handoverId !== "string" || typeof parsed.resumed !== "boolean") {
          sendJson(res, 400, { ok: false, error: "Invalid handover_complete payload" });
          return;
        }
        this.handoverCompletions.push({
          handoverId: parsed.handoverId,
          resumed: parsed.resumed,
          ...(typeof parsed.note === "string" ? { note: parsed.note } : {})
        });
        sendJson(res, 200, { ok: true } satisfies HandoverCompleteResponse);
      } catch {
        sendJson(res, 400, { ok: false, error: "Invalid JSON body" });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: "not_found" });
  }

  getUpload(uploadId: string): StoredUpload | undefined {
    return this.uploads.get(uploadId);
  }

  getAllUploads(): StoredUpload[] {
    return Array.from(this.uploads.values());
  }

  getHandoverCompletions(): readonly HandoverCompleteRequest[] {
    return this.handoverCompletions;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }
}
