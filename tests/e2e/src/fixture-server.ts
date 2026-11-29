import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getE2ERoot } from "./config.ts";

export interface FixtureServerOptions {
  fixturesDir?: string;
  host?: string;
}

export interface UploadedFileRecord {
  fieldName: string;
  filename: string;
  contentType: string;
  size: number;
  sha256: string;
}

export interface FixtureServerHandle {
  primaryOrigin: string;
  secondaryOrigin: string;
  primaryPort: number;
  secondaryPort: number;
  url(pathname: string): string;
  secondaryUrl(pathname: string): string;
  close(): Promise<void>;
}

const TRANSPARENT_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64"
);

const BINARY_OCTET_256 = Buffer.from(Array.from({ length: 256 }, (_, idx) => idx));

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload)
  });
  res.end(payload);
}

function readBodyWithLimit(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;

    req.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        req.destroy();
        reject(Object.assign(new Error("Request body exceeds limit"), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function resolveFixtureHtmlPath(fixturesDir: string, reqPath: string): string | null {
  if (reqPath.includes("\0")) {
    return null;
  }
  const normalized = reqPath === "/" ? "/index.html" : reqPath;
  const decoded = decodeURIComponent(normalized);
  if (decoded.includes("..")) {
    return null;
  }
  const relative = decoded.replace(/^\/+/, "");
  const resolvedRoot = path.resolve(fixturesDir);
  const candidate = path.resolve(resolvedRoot, relative);
  if (
    candidate !== resolvedRoot &&
    !candidate.startsWith(resolvedRoot + path.sep)
  ) {
    return null;
  }
  return candidate;
}

function serveHtmlFixture(
  res: http.ServerResponse,
  fixturesDir: string,
  reqPath: string,
  primaryOrigin: string,
  secondaryOrigin: string
): void {
  let filePath: string | null;
  try {
    filePath = resolveFixtureHtmlPath(fixturesDir, reqPath);
  } catch {
    sendJson(res, 400, { ok: false, error: "bad_path" });
    return;
  }

  if (!filePath) {
    sendJson(res, 403, { ok: false, error: "forbidden_path" });
    return;
  }

  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    sendJson(res, 404, { ok: false, error: "fixture_not_found" });
    return;
  }

  const rawHtml = fs.readFileSync(filePath, "utf8");
  const rendered = rawHtml
    .replaceAll("{{PRIMARY_ORIGIN}}", primaryOrigin)
    .replaceAll("{{SECONDARY_ORIGIN}}", secondaryOrigin);

  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(rendered, "utf8"),
    "Cache-Control": "no-store"
  });
  res.end(rendered);
}

function parseMultipartFiles(body: Buffer, contentType: string): UploadedFileRecord[] {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  if (!boundaryMatch) {
    return [
      {
        fieldName: "file",
        filename: "raw-upload.bin",
        contentType: contentType || "application/octet-stream",
        size: body.byteLength,
        sha256: crypto.createHash("sha256").update(body).digest("hex")
      }
    ];
  }

  const boundary = boundaryMatch[1] ?? boundaryMatch[2];
  const delimiter = Buffer.from(`--${boundary}`, "utf8");
  const headerSeparator = Buffer.from("\r\n\r\n", "utf8");
  const records: UploadedFileRecord[] = [];

  let cursor = body.indexOf(delimiter);
  while (cursor !== -1) {
    const partStart = cursor + delimiter.byteLength;
    if (body.subarray(partStart, partStart + 2).equals(Buffer.from("--", "utf8"))) {
      break;
    }
    const contentStart = body.subarray(partStart, partStart + 2).equals(Buffer.from("\r\n", "utf8"))
      ? partStart + 2
      : partStart;

    const nextDelimiter = body.indexOf(delimiter, contentStart);
    if (nextDelimiter === -1) {
      break;
    }

    let partBuf = body.subarray(contentStart, nextDelimiter);
    if (partBuf.byteLength >= 2 && partBuf.subarray(partBuf.byteLength - 2).equals(Buffer.from("\r\n"))) {
      partBuf = partBuf.subarray(0, partBuf.byteLength - 2);
    }

    const sepIdx = partBuf.indexOf(headerSeparator);
    if (sepIdx !== -1) {
      const headersText = partBuf.subarray(0, sepIdx).toString("utf8");
      const fileData = partBuf.subarray(sepIdx + headerSeparator.byteLength);
      const nameMatch = /name="([^"]+)"/i.exec(headersText);
      const filenameMatch = /filename="([^"]*)"/i.exec(headersText);
      const typeMatch = /^content-type:\s*(.+)$/im.exec(headersText);

      if (filenameMatch) {
        records.push({
          fieldName: nameMatch?.[1] ?? "file",
          filename: filenameMatch[1],
          contentType: typeMatch?.[1]?.trim() ?? "application/octet-stream",
          size: fileData.byteLength,
          sha256: crypto.createHash("sha256").update(fileData).digest("hex")
        });
      }
    }

    cursor = nextDelimiter;
  }

  return records;
}

function listenServer(server: http.Server, host: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.off("error", onError);
      const addr = server.address() as AddressInfo;
      resolve(addr.port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, host);
  });
}

function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections?.();
  return new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

export async function startFixtureServers(
  options?: FixtureServerOptions
): Promise<FixtureServerHandle> {
  const fixturesDir = options?.fixturesDir ?? path.join(getE2ERoot(), "fixtures");
  const host = options?.host ?? "127.0.0.1";

  let primaryOrigin = "";
  let secondaryOrigin = "";

  const primaryServer = http.createServer((req, res) => {
    void (async () => {
      const method = req.method ?? "GET";
      const rawPathname = (req.url ?? "/").split("?")[0];
      let decodedRawPathname = rawPathname;
      try {
        decodedRawPathname = decodeURIComponent(rawPathname);
      } catch {
        sendJson(res, 400, { ok: false, error: "bad_path" });
        return;
      }
      if (rawPathname.includes("\0") || decodedRawPathname.includes("..")) {
        sendJson(res, 403, { ok: false, error: "forbidden_path" });
        return;
      }

      const reqUrl = new URL(req.url ?? "/", primaryOrigin);
      const pathname = reqUrl.pathname;

      if (method === "GET" && (pathname === "/" || pathname.endsWith(".html"))) {
        serveHtmlFixture(res, fixturesDir, pathname, primaryOrigin, secondaryOrigin);
        return;
      }

      if (method === "GET" && pathname === "/api/json") {
        sendJson(res, 200, {
          ok: true,
          origin: primaryOrigin,
          query: Object.fromEntries(reqUrl.searchParams.entries()),
          timestamp: Date.now()
        });
        return;
      }

      if (method === "POST" && pathname === "/api/echo") {
        try {
          const bodyBuf = await readBodyWithLimit(req, 4 * 1024 * 1024);
          sendJson(res, 200, {
            ok: true,
            method: "POST",
            contentType: String(req.headers["content-type"] ?? ""),
            byteLength: bodyBuf.byteLength,
            body: bodyBuf.toString("utf8")
          });
        } catch (err) {
          const status =
            typeof err === "object" &&
            err !== null &&
            typeof (err as { statusCode?: unknown }).statusCode === "number"
              ? (err as { statusCode: number }).statusCode
              : 400;
          sendJson(res, status, {
            ok: false,
            error: err instanceof Error ? err.message : "echo_error"
          });
        }
        return;
      }

      if (method === "GET" && pathname.startsWith("/api/seq/")) {
        const rawNum = pathname.slice("/api/seq/".length);
        const seq = Number.parseInt(rawNum, 10);
        if (!Number.isFinite(seq)) {
          sendJson(res, 400, { ok: false, error: "invalid_seq" });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          seq,
          id: `seq-${seq}`
        });
        return;
      }

      if (method === "GET" && pathname === "/api/slow") {
        const rawMs = Number.parseInt(reqUrl.searchParams.get("ms") ?? "300", 10);
        const ms = Number.isFinite(rawMs) ? Math.max(0, Math.min(30_000, rawMs)) : 300;
        await delay(ms);
        sendJson(res, 200, {
          ok: true,
          delayedMs: ms
        });
        return;
      }

      if (method === "GET" && pathname === "/api/status/404") {
        sendJson(res, 404, { ok: false, status: 404, error: "not_found" });
        return;
      }

      if (method === "GET" && pathname === "/api/status/500") {
        sendJson(res, 500, { ok: false, status: 500, error: "internal_server_error" });
        return;
      }

      if (method === "GET" && pathname === "/api/binary/png") {
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": TRANSPARENT_1X1_PNG.byteLength
        });
        res.end(TRANSPARENT_1X1_PNG);
        return;
      }

      if (method === "GET" && pathname === "/api/binary/octet") {
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": BINARY_OCTET_256.byteLength
        });
        res.end(BINARY_OCTET_256);
        return;
      }

      if (method === "GET" && pathname === "/api/large") {
        const rawBytes = Number.parseInt(reqUrl.searchParams.get("bytes") ?? "600000", 10);
        const targetBytes = Number.isFinite(rawBytes)
          ? Math.max(1024, Math.min(2_000_000, rawBytes))
          : 600_000;
        sendJson(res, 200, {
          ok: true,
          size: targetBytes,
          padding: "A".repeat(targetBytes)
        });
        return;
      }

      if (method === "POST" && pathname === "/api/upload") {
        try {
          const bodyBuf = await readBodyWithLimit(req, 16 * 1024 * 1024);
          const contentType = String(req.headers["content-type"] ?? "");
          const files = parseMultipartFiles(bodyBuf, contentType);
          sendJson(res, 200, { ok: true, files });
        } catch (err) {
          const status =
            typeof err === "object" &&
            err !== null &&
            typeof (err as { statusCode?: unknown }).statusCode === "number"
              ? (err as { statusCode: number }).statusCode
              : 400;
          sendJson(res, status, {
            ok: false,
            error: err instanceof Error ? err.message : "upload_error"
          });
        }
        return;
      }

      sendJson(res, 404, { ok: false, error: "unknown_route" });
    })();
  });

  const secondaryServer = http.createServer((req, res) => {
    const method = req.method ?? "GET";
    const rawPathname = (req.url ?? "/").split("?")[0];
    let decodedRawPathname = rawPathname;
    try {
      decodedRawPathname = decodeURIComponent(rawPathname);
    } catch {
      sendJson(res, 400, { ok: false, error: "bad_path" });
      return;
    }
    if (rawPathname.includes("\0") || decodedRawPathname.includes("..")) {
      sendJson(res, 403, { ok: false, error: "forbidden_path" });
      return;
    }

    const reqUrl = new URL(req.url ?? "/", secondaryOrigin);
    const pathname = reqUrl.pathname;

    if (method === "GET" && pathname === "/iframe-child.html") {
      serveHtmlFixture(res, fixturesDir, pathname, primaryOrigin, secondaryOrigin);
      return;
    }

    if (
      method === "GET" &&
      (pathname === "/api/cross-origin-json" || pathname === "/api/json")
    ) {
      sendJson(res, 200, {
        ok: true,
        origin: secondaryOrigin,
        crossOrigin: true,
        timestamp: Date.now()
      });
      return;
    }

    if (method === "GET" && pathname === "/api/status/404") {
      sendJson(res, 404, { ok: false, status: 404, error: "not_found" });
      return;
    }

    sendJson(res, 404, { ok: false, error: "unknown_route" });
  });

  const primaryPort = await listenServer(primaryServer, host);
  primaryOrigin = `http://${host}:${primaryPort}`;

  let secondaryPort: number;
  try {
    secondaryPort = await listenServer(secondaryServer, host);
  } catch (err) {
    await closeServer(primaryServer);
    throw err;
  }
  secondaryOrigin = `http://${host}:${secondaryPort}`;

  return {
    primaryOrigin,
    secondaryOrigin,
    primaryPort,
    secondaryPort,
    url(pathname: string): string {
      const normalized = pathname.startsWith("/") ? pathname : `/${pathname}`;
      return `${primaryOrigin}${normalized}`;
    },
    secondaryUrl(pathname: string): string {
      const normalized = pathname.startsWith("/") ? pathname : `/${pathname}`;
      return `${secondaryOrigin}${normalized}`;
    },
    async close(): Promise<void> {
      await Promise.all([closeServer(primaryServer), closeServer(secondaryServer)]);
    }
  };
}
