import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  launchBrowserSession,
  withTempNativeHostWin32
} from "../src/browser-harness.ts";
import {
  getMcpLaunchTarget,
  resolveChromiumExecutable,
  resolveE2EConfig,
  resolveE2EMode
} from "../src/config.ts";
import { DataPlaneClient, MockDataPlaneServer } from "../src/dataplane-client.ts";
import { startFixtureServers } from "../src/fixture-server.ts";
import type { FixtureServerHandle } from "../src/fixture-server.ts";
import {
  McpClient,
  McpStdoutCorruptionError,
  McpTimeoutError
} from "../src/mcp-client.ts";
import {
  DATA_PLANE_OFFLOAD_THRESHOLD_BYTES,
  IpcRelayServer,
  MAX_NATIVE_HOST_TO_EXT_BYTES,
  MockNativeExtension,
  NativeFrameSizeError,
  NativeFrameStream,
  encodeNativeFrame,
  encodeRawNativeFrame,
  resolveTestIpcPath
} from "../src/native-codec.ts";
import type { NativeFrame } from "../src/native-codec.ts";

const EXPECTED_PHASE1_TOOLS = [
  "browser_snapshot",
  "browser_interact",
  "browser_eval_js",
  "browser_network",
  "browser_upload",
  "browser_tabs",
  "browser_handover"
] as const;

function queryWin32RegistryKeyExists(fullKey: string): boolean {
  try {
    execFileSync("reg.exe", ["query", fullKey, "/ve"], {
      windowsHide: true,
      stdio: "pipe"
    });
    return true;
  } catch {
    return false;
  }
}

describe("E2E-M1 Harness Self-Check", () => {
  let fixtureHandle: FixtureServerHandle;

  beforeAll(async () => {
    fixtureHandle = await startFixtureServers();
  });

  afterAll(async () => {
    await fixtureHandle?.close();
  });

  describe("1. config.ts", () => {
    it("resolves selfcheck mode explicitly and under auto when artifacts are absent", () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wb-e2e-cfg-missing-"));
      try {
        expect(resolveE2EMode({ WB_E2E_MODE: "selfcheck" })).toBe("selfcheck");
        expect(
          resolveE2EMode({
            WB_E2E_MODE: "auto",
            WB_BRIDGE_BIN: path.join(tmpRoot, "missing-bridge.exe"),
            WB_EXT_DIST: path.join(tmpRoot, "missing-ext")
          })
        ).toBe("selfcheck");
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it("throws in live mode when artifacts are missing instead of downgrading to selfcheck", () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wb-e2e-cfg-live-fail-"));
      try {
        expect(() =>
          resolveE2EMode({
            WB_E2E_MODE: "live",
            WB_BRIDGE_BIN: path.join(tmpRoot, "missing-bridge.exe"),
            WB_EXT_DIST: path.join(tmpRoot, "missing-ext")
          })
        ).toThrow(/Refusing to downgrade/i);

        expect(() => resolveE2EMode({ WB_E2E_MODE: "bogus" })).toThrow(/Invalid WB_E2E_MODE/);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it("respects WB_BRIDGE_BIN and WB_EXT_DIST overrides for auto and live modes", () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wb-e2e-cfg-live-ok-"));
      try {
        const fakeBin = path.join(tmpRoot, "wb-bridge.exe");
        const fakeExt = path.join(tmpRoot, "ext-dist");
        fs.writeFileSync(fakeBin, "stub-bin", "utf8");
        fs.mkdirSync(fakeExt, { recursive: true });
        fs.writeFileSync(path.join(fakeExt, "manifest.json"), '{"manifest_version":3}', "utf8");

        const env: NodeJS.ProcessEnv = {
          WB_E2E_MODE: "auto",
          WB_BRIDGE_BIN: fakeBin,
          WB_EXT_DIST: fakeExt
        };
        expect(resolveE2EMode(env)).toBe("live");
        expect(resolveE2EMode({ ...env, WB_E2E_MODE: "live" })).toBe("live");

        const cfg = resolveE2EConfig(env);
        expect(cfg.bridgeBin).toBe(fakeBin);
        expect(cfg.extensionDistDir).toBe(fakeExt);
        expect(getMcpLaunchTarget(cfg)).toEqual({
          command: fakeBin,
          args: [],
          mode: "live"
        });
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it("resolves cached Playwright chromium-1228 executable on disk", () => {
      const exePath = resolveChromiumExecutable();
      expect(fs.existsSync(exePath)).toBe(true);
      expect(fs.statSync(exePath).isFile()).toBe(true);
      expect(exePath.toLowerCase()).toContain("chromium-1228");
    });
  });

  describe("2. mcp-client.ts & selfcheck-server.ts", () => {
    it("completes full MCP stdio handshake, tool list/call, stderr capture, and clean EOF exit", async () => {
      const cfg = resolveE2EConfig({ WB_E2E_MODE: "selfcheck" });
      const target = getMcpLaunchTarget(cfg);
      const client = McpClient.spawn(target.command, target.args);

      try {
        const init = await client.initialize();
        expect(init.protocolVersion).toBe("2024-11-05");
        expect(init.serverInfo.name).toBe("wb-e2e-selfcheck");

        client.notifyInitialized();
        const pingRes = await client.ping();
        expect(pingRes).toEqual({});

        const tools = await client.listTools();
        expect(tools.map((t) => t.name)).toEqual([...EXPECTED_PHASE1_TOOLS]);

        const tabsRes = await client.callTool<{ selfcheck: boolean; tabs: unknown[] }>(
          "browser_tabs",
          { action: "list" }
        );
        expect(tabsRes.isError).toBe(false);
        expect(tabsRes.parsed?.selfcheck).toBe(true);
        expect(Array.isArray(tabsRes.parsed?.tabs)).toBe(true);

        const badSnap = await client.callTool("browser_snapshot", {
          tabId: 1,
          som: true,
          includeScreenshot: false
        });
        expect(badSnap.isError).toBe(true);
        expect(badSnap.text).toContain("ERR_INVALID_PARAMS");

        expect(client.getStderr()).toContain("[selfcheck-server] ready");
        client.assertNoStdoutCorruption();

        await client.closeStdin();
        const exit = await client.waitForExit();
        expect(exit.code).toBe(0);
      } finally {
        await client.dispose();
      }
    });

    it("detects and rejects immediately on stdout non-JSON corruption (--corrupt-stdout)", async () => {
      const cfg = resolveE2EConfig({ WB_E2E_MODE: "selfcheck" });
      const client = McpClient.spawn(process.execPath, [
        cfg.selfcheckServerPath,
        "--corrupt-stdout"
      ]);

      try {
        await expect(client.initialize()).rejects.toBeInstanceOf(McpStdoutCorruptionError);
        expect(client.getStdoutCorruptions().length).toBeGreaterThanOrEqual(1);
      } finally {
        await client.dispose();
      }
    });

    it("times out hung requests (--hang-ping) and kills cleanly", async () => {
      const cfg = resolveE2EConfig({ WB_E2E_MODE: "selfcheck" });
      const client = McpClient.spawn(process.execPath, [
        cfg.selfcheckServerPath,
        "--hang-ping"
      ]);

      try {
        await client.initialize();
        await expect(client.ping(200)).rejects.toBeInstanceOf(McpTimeoutError);
        client.kill("SIGTERM");
        const exit = await client.waitForExit(3_000);
        expect(exit.code !== undefined).toBe(true);
      } finally {
        await client.dispose();
      }
    });
  });

  describe("3. native-codec.ts", () => {
    it("roundtrips all 7 native frame types including UTF-8 CJK payloads", () => {
      const frames: NativeFrame[] = [
        {
          type: "req",
          reqId: "req-1",
          action: "interact",
          tabId: 7,
          payload: { op: "type", text: "搜索 WorkBuddy" },
          timeoutMs: 5000
        },
        {
          type: "resp",
          reqId: "req-1",
          ok: true,
          payload: { title: "测试页面" }
        },
        {
          type: "resp",
          reqId: "req-2",
          ok: false,
          error: { code: "ERR_STALE_ELEMENT", message: "element detached" }
        },
        {
          type: "event",
          event: "risk_detected",
          tabId: 7,
          payload: { kind: "captcha_slider" }
        },
        { type: "ping" },
        { type: "pong" },
        { type: "dataplane_config", port: 54321, token: "deadbeef".repeat(8) },
        { type: "control", action: "detach_all" }
      ];

      for (const frame of frames) {
        const encoded = encodeNativeFrame(frame);
        const stream = new NativeFrameStream();
        const decoded = stream.push(encoded);
        expect(decoded).toEqual([frame]);
        expect(stream.pendingBytes).toBe(0);
        stream.assertDrained();
      }
    });

    it("handles 1-byte/3-byte partial chunks and coalesced multi-frame buffers", () => {
      const f1: NativeFrame = { type: "ping" };
      const f2: NativeFrame = {
        type: "req",
        reqId: "utf8-req",
        action: "eval_js",
        payload: { expression: "'中文测试'" }
      };
      const f3: NativeFrame = { type: "pong" };

      const combined = Buffer.concat([
        encodeNativeFrame(f1),
        encodeNativeFrame(f2),
        encodeNativeFrame(f3)
      ]);

      // 1-byte and 3-byte splits across headers & multibyte UTF-8 payload
      const streamSplit = new NativeFrameStream();
      const decodedSplit: NativeFrame[] = [];
      let offset = 0;
      let step = 1;
      while (offset < combined.byteLength) {
        const end = Math.min(combined.byteLength, offset + step);
        decodedSplit.push(...streamSplit.push(combined.subarray(offset, end)));
        offset = end;
        step = step === 1 ? 3 : 1;
      }
      expect(decodedSplit).toEqual([f1, f2, f3]);
      expect(streamSplit.pendingBytes).toBe(0);
      streamSplit.assertDrained();

      // Coalesced single chunk
      const streamCoalesced = new NativeFrameStream();
      expect(streamCoalesced.push(combined)).toEqual([f1, f2, f3]);
      streamCoalesced.assertDrained();
    });

    it("enforces exact 1,048,576-byte limit and rejects 1,048,577-byte header before buffering", () => {
      const exactMaxPayload = Buffer.alloc(MAX_NATIVE_HOST_TO_EXT_BYTES, 0x61);
      const exactHeader = encodeRawNativeFrame(exactMaxPayload);
      expect(exactHeader.readUInt32LE(0)).toBe(MAX_NATIVE_HOST_TO_EXT_BYTES);

      const overMaxPayload = Buffer.alloc(MAX_NATIVE_HOST_TO_EXT_BYTES + 1, 0x61);
      expect(() => encodeRawNativeFrame(overMaxPayload)).toThrow(NativeFrameSizeError);

      // Construct an oversized frame bypassing encoder guard, then feed ONLY the 4-byte header!
      const oversizedFrame = encodeRawNativeFrame(overMaxPayload, { maxBytes: Infinity });
      const headerOnly = oversizedFrame.subarray(0, 4);
      const stream = new NativeFrameStream();
      expect(() => stream.push(headerOnly)).toThrow(NativeFrameSizeError);
    });

    it("exchanges dataplane_config, ping/pong, req/resp, event, and detach_all over IPC relay", async () => {
      const ipcPath = resolveTestIpcPath("wb-e2e-selfcheck");
      const relay = await IpcRelayServer.listen(ipcPath);
      const mockExt = await MockNativeExtension.connectToIpc(ipcPath);

      try {
        const serverConn = await relay.waitForConnection();
        mockExt.onAction("snapshot", async (req) => ({
          url: "http://127.0.0.1/test",
          title: `Tab ${req.tabId}`,
          elements: "[1] button \"Go\"",
          network: []
        }));

        await serverConn.send({
          type: "dataplane_config",
          port: 49999,
          token: "abc123"
        });
        const dpCfg = await mockExt.waitForDataPlaneConfig();
        expect(dpCfg).toEqual({ type: "dataplane_config", port: 49999, token: "abc123" });

        const [pong, serverSawPing] = await Promise.all([
          mockExt.sendPing(),
          (async () => {
            const pingFrame = await serverConn.waitForFrame((f) => f.type === "ping");
            await serverConn.send({ type: "pong" });
            return pingFrame;
          })()
        ]);
        expect(pong).toEqual({ type: "pong" });
        expect(serverSawPing.type).toBe("ping");

        // Also verify MockNativeExtension auto-replies pong when bridge sends ping
        await serverConn.send({ type: "ping" });
        const serverSawPong = await serverConn.waitForFrame((f) => f.type === "pong");
        expect(serverSawPong).toEqual({ type: "pong" });

        await serverConn.send({
          type: "req",
          reqId: "ipc-req-1",
          action: "snapshot",
          tabId: 9
        });
        const resp = await serverConn.waitForFrame(
          (f) => f.type === "resp" && f.reqId === "ipc-req-1"
        );
        expect(resp).toEqual({
          type: "resp",
          reqId: "ipc-req-1",
          ok: true,
          payload: {
            url: "http://127.0.0.1/test",
            title: "Tab 9",
            elements: "[1] button \"Go\"",
            network: []
          }
        });

        await mockExt.emitEvent("risk_detected", 9, { risk: "captcha" });
        const evt = await serverConn.waitForFrame((f) => f.type === "event");
        expect(evt).toEqual({
          type: "event",
          event: "risk_detected",
          tabId: 9,
          payload: { risk: "captcha" }
        });

        await serverConn.send({ type: "control", action: "detach_all" });
        const ctrl = await mockExt.waitForControl("detach_all");
        expect(ctrl).toEqual({ type: "control", action: "detach_all" });
        expect(mockExt.detachAllCount).toBe(1);

        await serverConn.close();
        await mockExt.waitForDisconnect();
      } finally {
        await mockExt.close().catch(() => {});
        await relay.close();
      }
    });
  });

  describe("4. dataplane-client.ts", () => {
    it("supports Bearer/X-WB-Token auth, rejects bad/missing tokens, >512KB uploads, and handover_complete", async () => {
      const server = await MockDataPlaneServer.start();
      try {
        const client = DataPlaneClient.fromPort(server.port, server.token, "bearer");

        const health = await client.health();
        expect(health.status).toBe(200);
        expect(health.body).toEqual({ ok: true });

        const bearerUp = await client.upload("req-bearer", "hello-bearer");
        expect(bearerUp.status).toBe(200);
        expect(bearerUp.body.ok).toBe(true);
        expect(server.getUpload(bearerUp.body.uploadId)?.data).toBe("hello-bearer");

        const headerUp = await client.upload("req-header", "hello-header", {
          authMode: "header"
        });
        expect(headerUp.status).toBe(200);
        expect(server.getUpload(headerUp.body.uploadId)?.data).toBe("hello-header");

        const rawUp = await client.upload("req-raw", "raw-payload-body", {
          rawBody: true
        });
        expect(rawUp.status).toBe(200);
        expect(server.getUpload(rawUp.body.uploadId)?.reqId).toBe("req-raw");
        expect(server.getUpload(rawUp.body.uploadId)?.data).toBe("raw-payload-body");

        const noAuth = await client.upload("req-unauth", "nope", { authMode: "none" });
        expect(noAuth.status).toBe(401);

        const wrongToken = await client.upload("req-bad", "nope", { token: "wrong-token" });
        expect(wrongToken.status).toBe(401);

        const largePayload = "Z".repeat(600_000);
        expect(largePayload.length).toBeGreaterThan(DATA_PLANE_OFFLOAD_THRESHOLD_BYTES);
        const largeUp = await client.upload("req-large", largePayload);
        expect(largeUp.status).toBe(200);
        const storedLarge = server.getUpload(largeUp.body.uploadId);
        expect(storedLarge?.byteLength).toBe(600_000);
        expect(storedLarge?.data).toBe(largePayload);

        const badHandover = await client.handoverComplete(
          { handoverId: "ho-1", resumed: true },
          { token: "invalid" }
        );
        expect(badHandover.status).toBe(401);

        const okHandover = await client.handoverComplete({
          handoverId: "ho-1",
          resumed: true,
          note: "user verified"
        });
        expect(okHandover.status).toBe(200);
        expect(okHandover.body).toEqual({ ok: true });
        expect(server.getHandoverCompletions()).toEqual([
          { handoverId: "ho-1", resumed: true, note: "user verified" }
        ]);
      } finally {
        await server.close();
      }
    });
  });

  describe("5. fixture-server.ts", () => {
    it("serves all 8 HTML fixtures, substitutes origins, and rejects path traversal", async () => {
      expect(fixtureHandle.primaryOrigin).not.toBe(fixtureHandle.secondaryOrigin);
      expect(fixtureHandle.primaryPort).not.toBe(fixtureHandle.secondaryPort);

      const fixtureFiles = [
        "index.html",
        "dynamic.html",
        "iframe-host.html",
        "iframe-child.html",
        "upload.html",
        "network.html",
        "handover.html",
        "som-large.html"
      ];

      for (const file of fixtureFiles) {
        const res = await fetch(fixtureHandle.url(`/${file}`));
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("text/html");
        const html = await res.text();
        expect(html).toContain("<!DOCTYPE html>");
        if (file === "iframe-host.html") {
          expect(html).toContain(fixtureHandle.secondaryOrigin);
          expect(html).not.toContain("{{SECONDARY_ORIGIN}}");
        }
      }

      const traversalRes = await fetch(fixtureHandle.url("/..%2fpackage.json"));
      expect(traversalRes.status).toBe(403);
      const traversalHtmlRes = await fetch(fixtureHandle.url("/..%2findex.html"));
      expect(traversalHtmlRes.status).toBe(403);
    });

    it("serves all /api/* endpoints including binary, large JSON, slow, status codes, and multipart upload", async () => {
      const jsonRes = await fetch(fixtureHandle.url("/api/json?foo=bar"));
      expect(jsonRes.status).toBe(200);
      const jsonBody = (await jsonRes.json()) as { ok: boolean; query: Record<string, string> };
      expect(jsonBody.ok).toBe(true);
      expect(jsonBody.query).toEqual({ foo: "bar" });

      const echoRes = await fetch(fixtureHandle.url("/api/echo"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ping: 123 })
      });
      expect(echoRes.status).toBe(200);
      const echoBody = (await echoRes.json()) as { ok: boolean; body: string };
      expect(echoBody.ok).toBe(true);
      expect(echoBody.body).toBe('{"ping":123}');

      const seqRes = await fetch(fixtureHandle.url("/api/seq/42"));
      expect(await seqRes.json()).toEqual({ ok: true, seq: 42, id: "seq-42" });

      const slowRes = await fetch(fixtureHandle.url("/api/slow?ms=40"));
      expect(await slowRes.json()).toEqual({ ok: true, delayedMs: 40 });

      const r404 = await fetch(fixtureHandle.url("/api/status/404"));
      expect(r404.status).toBe(404);
      const r500 = await fetch(fixtureHandle.url("/api/status/500"));
      expect(r500.status).toBe(500);

      const pngRes = await fetch(fixtureHandle.url("/api/binary/png"));
      expect(pngRes.status).toBe(200);
      expect(pngRes.headers.get("content-type")).toBe("image/png");
      const pngBuf = Buffer.from(await pngRes.arrayBuffer());
      expect(pngBuf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true);

      const octetRes = await fetch(fixtureHandle.url("/api/binary/octet"));
      expect(octetRes.status).toBe(200);
      const octetBuf = Buffer.from(await octetRes.arrayBuffer());
      expect(octetBuf.byteLength).toBe(256);
      expect(octetBuf[0]).toBe(0);
      expect(octetBuf[255]).toBe(255);

      const largeRes = await fetch(fixtureHandle.url("/api/large?bytes=600000"));
      expect(largeRes.status).toBe(200);
      const largeText = await largeRes.text();
      expect(Buffer.byteLength(largeText, "utf8")).toBeGreaterThan(
        DATA_PLANE_OFFLOAD_THRESHOLD_BYTES
      );

      const form = new FormData();
      const sampleContent = "workbuddy-upload-payload";
      form.append(
        "file",
        new Blob([sampleContent], { type: "text/plain" }),
        "sample.txt"
      );
      const uploadRes = await fetch(fixtureHandle.url("/api/upload"), {
        method: "POST",
        body: form
      });
      expect(uploadRes.status).toBe(200);
      const uploadJson = (await uploadRes.json()) as {
        ok: boolean;
        files: Array<{ filename: string; size: number; sha256: string }>;
      };
      expect(uploadJson.ok).toBe(true);
      expect(uploadJson.files).toHaveLength(1);
      expect(uploadJson.files[0].filename).toBe("sample.txt");
      expect(uploadJson.files[0].size).toBe(sampleContent.length);
      expect(uploadJson.files[0].sha256).toBe(
        crypto.createHash("sha256").update(sampleContent).digest("hex")
      );
    });
  });

  describe("6. browser-harness.ts (chromium-1228 + cross-origin OOPIF + >512KB SoM PNG + HKCU helper)", () => {
    it("launches chromium-1228, verifies iframe-host.html cross-origin isolation, and captures >512KB PNG on som-large.html", async () => {
      const session = await launchBrowserSession({ headless: true });
      try {
        const iframePage = await session.openPage(fixtureHandle.url("/iframe-host.html"));
        expect(await iframePage.title()).toBe("WorkBuddy E2E Iframe Host");
        expect(await iframePage.locator("#host-marker").textContent()).toBe("host-ready");

        // Verify cross-origin isolation from parent page JS:
        // contentDocument is null and accessing contentWindow.document throws SecurityError
        const isolationResult = await iframePage.evaluate(() => {
          const sameFrame = document.getElementById("same-origin-frame") as HTMLIFrameElement;
          const crossFrame = document.getElementById("cross-origin-frame") as HTMLIFrameElement;
          const sameReadable = Boolean(sameFrame.contentDocument?.getElementById("child-heading"));
          const crossContentDocIsNull = crossFrame.contentDocument === null;
          let crossErrorName = "";
          try {
            void crossFrame.contentWindow?.document;
          } catch (err) {
            crossErrorName = err instanceof Error ? err.name : String(err);
          }
          return { sameReadable, crossContentDocIsNull, crossErrorName };
        });
        expect(isolationResult.sameReadable).toBe(true);
        expect(isolationResult.crossContentDocIsNull).toBe(true);
        expect(isolationResult.crossErrorName).toBe("SecurityError");

        const childFrames = iframePage.frames();
        const crossChild = childFrames.find((frame) =>
          frame.url().startsWith(fixtureHandle.secondaryOrigin)
        );
        expect(crossChild).toBeDefined();
        expect(await crossChild!.locator("#child-origin").textContent()).toBe(
          fixtureHandle.secondaryOrigin
        );
        await iframePage.close();

        // Verify som-large.html produces >512KB PNG
        const somPage = await session.openPage(fixtureHandle.url("/som-large.html"));
        await somPage.setViewportSize({ width: 1280, height: 800 });
        const pngBuffer = await somPage.screenshot({ type: "png" });
        expect(pngBuffer.byteLength).toBeGreaterThan(DATA_PLANE_OFFLOAD_THRESHOLD_BYTES);
        await somPage.close();
      } finally {
        await session.close();
      }
    });

    it("creates and cleanly restores HKCU Native Messaging keys on win32 even when callback throws", async () => {
      if (process.platform !== "win32") {
        return;
      }

      const testHostName = "com.workbuddy.bridge.e2e_selfcheck";
      const chromeKey = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${testHostName}`;
      const chromiumKey = `HKCU\\Software\\Chromium\\NativeMessagingHosts\\${testHostName}`;
      const extOrigin = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/";
      const fakeHostExe = path.join(os.tmpdir(), "wb-e2e-selfcheck-host.exe");

      expect(queryWin32RegistryKeyExists(chromeKey)).toBe(false);
      expect(queryWin32RegistryKeyExists(chromiumKey)).toBe(false);

      let capturedManifestPath = "";
      await expect(
        withTempNativeHostWin32(
          {
            hostName: testHostName,
            hostExecutablePath: fakeHostExe,
            allowedOrigins: [extOrigin]
          },
          async (handle) => {
            capturedManifestPath = handle.manifestPath;
            expect(fs.existsSync(handle.manifestPath)).toBe(true);
            const manifestBytes = fs.readFileSync(handle.manifestPath);
            // Verify UTF-8 without BOM (EF BB BF)
            expect(
              manifestBytes[0] === 0xef &&
                manifestBytes[1] === 0xbb &&
                manifestBytes[2] === 0xbf
            ).toBe(false);
            const parsed = JSON.parse(manifestBytes.toString("utf8")) as {
              name: string;
              allowed_origins: string[];
            };
            expect(parsed.name).toBe(testHostName);
            expect(parsed.allowed_origins).toEqual([extOrigin]);

            expect(queryWin32RegistryKeyExists(chromeKey)).toBe(true);
            expect(queryWin32RegistryKeyExists(chromiumKey)).toBe(true);

            throw new Error("intentional-callback-failure");
          }
        )
      ).rejects.toThrow("intentional-callback-failure");

      // Both HKCU keys and temp manifest MUST be cleaned up after exception
      expect(queryWin32RegistryKeyExists(chromeKey)).toBe(false);
      expect(queryWin32RegistryKeyExists(chromiumKey)).toBe(false);
      expect(fs.existsSync(capturedManifestPath)).toBe(false);
    });
  });
});
