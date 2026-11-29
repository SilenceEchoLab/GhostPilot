import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { resolveE2EConfig, resolveE2EMode } from "../../src/config.ts";
import { DataPlaneClient } from "../../src/dataplane-client.ts";
import { McpClient } from "../../src/mcp-client.ts";
import {
  DATA_PLANE_OFFLOAD_THRESHOLD_BYTES,
  MockNativeExtension,
  resolveTestIpcPath
} from "../../src/native-codec.ts";
import type { HandoverResult, SnapshotResult } from "../../src/native-codec.ts";

const execFileAsync = promisify(execFile);

describe.skipIf(resolveE2EMode() === "selfcheck")(
  "F5 — Local HTTP Data Plane (>512KB Offload & Handover IPC)",
  () => {
    async function setupWithDataPlane() {
      const cfg = resolveE2EConfig();
      const ipcPath = resolveTestIpcPath("wb-f05");
      const mcp = McpClient.spawn(cfg.bridgeBin!, [], {
        env: { ...process.env, WB_BRIDGE_IPC: ipcPath }
      });
      await mcp.initialize();
      const ext = await MockNativeExtension.connectToIpc(ipcPath);
      const dpCfg = await ext.waitForDataPlaneConfig();
      const dp = DataPlaneClient.fromPort(dpCfg.port, dpCfg.token, "bearer");
      return { cfg, ipcPath, mcp, ext, dpCfg, dp };
    }

    // ── Tier 1: Core Happy Paths (>=5) ──────────────────────────────────────

    it("T1.1 serves GET /health with 200 {ok:true} without requiring auth", async () => {
      const { mcp, ext, dpCfg } = await setupWithDataPlane();
      try {
        const unauthClient = DataPlaneClient.fromPort(dpCfg.port, undefined, "none");
        const health = await unauthClient.health();
        expect(health.status).toBe(200);
        expect(health.body).toEqual({ ok: true });
      } finally {
        await ext.close().catch(() => {});
        await mcp.dispose();
      }
    });

    it("T1.2 accepts >512KB JSON base64 POST /upload (Bearer auth) and merges into browser_snapshot", async () => {
      const { mcp, ext, dp } = await setupWithDataPlane();
      try {
        const rawBytes = Buffer.alloc(420_000, 0x5a); // base64 is 560,000 bytes > 512KB
        const b64 = rawBytes.toString("base64");
        expect(b64.length).toBeGreaterThan(DATA_PLANE_OFFLOAD_THRESHOLD_BYTES);

        ext.onAction("snapshot", async (req) => {
          const up = await dp.upload(req.reqId, b64, { authMode: "bearer" });
          expect(up.status).toBe(200);
          return {
            url: "https://example.com/large",
            title: "Large Snap",
            elements: '[1] button "OK"',
            network: [],
            uploadId: up.body.uploadId
          };
        });

        const snap = await mcp.callTool<SnapshotResult>("browser_snapshot", {
          tabId: 1,
          includeScreenshot: true
        });
        expect(snap.isError).toBe(false);
        expect(snap.parsed?.uploadId).toBeUndefined();
        expect(snap.parsed?.screenshot).toBe(b64);
      } finally {
        await ext.close().catch(() => {});
        await mcp.dispose();
      }
    });

    it("T1.3 accepts X-WB-Token header auth and raw octet-stream POST /upload with X-WB-ReqId", async () => {
      const { mcp, ext, dpCfg } = await setupWithDataPlane();
      try {
        const payload = Buffer.from("raw-binary-image-bytes-workbuddy", "utf8");
        const res = await fetch(`http://127.0.0.1:${dpCfg.port}/upload`, {
          method: "POST",
          headers: {
            "X-WB-Token": dpCfg.token,
            "X-WB-ReqId": "req_raw_1",
            "Content-Type": "application/octet-stream"
          },
          body: payload
        });
        expect(res.status).toBe(200);
        const json = (await res.json()) as { ok: boolean; uploadId: string };
        expect(json.ok).toBe(true);
        expect(json.uploadId).toMatch(/^upl_/);
      } finally {
        await ext.close().catch(() => {});
        await mcp.dispose();
      }
    });

    it("T1.4 suspends browser_handover until POST /ipc/handover_complete arrives and returns note", async () => {
      const { mcp, ext, dp } = await setupWithDataPlane();
      try {
        ext.onAction("handover", async (req) => {
          const handoverId = String(req.payload?.handoverId ?? "");
          setTimeout(() => {
            void dp.handoverComplete({
              handoverId,
              resumed: true,
              note: "2FA completed by user"
            });
          }, 80);
          return { ok: true };
        });

        const res = await mcp.callTool<HandoverResult>("browser_handover", {
          tabId: 7,
          reason: "Enter SMS OTP"
        });
        expect(res.isError).toBe(false);
        expect(res.parsed).toMatchObject({
          status: "completed",
          tabId: 7,
          note: "2FA completed by user"
        });
      } finally {
        await ext.close().catch(() => {});
        await mcp.dispose();
      }
    });

    it("T1.5 unblocks browser_handover via wb-bridge handover-complete CLI subcommand", async () => {
      const { cfg, mcp, ext, dpCfg } = await setupWithDataPlane();
      try {
        ext.onAction("handover", async (req) => {
          const handoverId = String(req.payload?.handoverId ?? "");
          setTimeout(() => {
            void execFileAsync(cfg.bridgeBin!, [
              "handover-complete",
              "--port",
              String(dpCfg.port),
              "--token",
              dpCfg.token,
              "--handover-id",
              handoverId,
              "--note",
              "cli-resumed"
            ]);
          }, 80);
          return { ok: true };
        });

        const res = await mcp.callTool<HandoverResult>("browser_handover", {
          tabId: 3,
          reason: "Manual slider"
        });
        expect(res.isError).toBe(false);
        expect(res.parsed?.status).toBe("completed");
        expect(res.parsed?.note).toBe("cli-resumed");
      } finally {
        await ext.close().catch(() => {});
        await mcp.dispose();
      }
    });

    // ── Tier 2: Auth, Validation & Error Paths (>=5) ────────────────────────

    it("T2.1 rejects unauthenticated and wrong-token requests to /upload and /ipc/handover_complete with 401", async () => {
      const { mcp, ext, dp } = await setupWithDataPlane();
      try {
        const noAuthUp = await dp.upload("r1", "YWJj", { authMode: "none" });
        expect(noAuthUp.status).toBe(401);

        const badTokUp = await dp.upload("r1", "YWJj", { token: "00".repeat(32) });
        expect(badTokUp.status).toBe(401);

        const badHo = await dp.handoverComplete(
          { handoverId: "ho_1", resumed: true },
          { token: "bad-token" }
        );
        expect(badHo.status).toBe(401);
      } finally {
        await ext.close().catch(() => {});
        await mcp.dispose();
      }
    });

    it("T2.2 rejects wrong HTTP methods (POST /health, GET /upload, GET /ipc/handover_complete) with 405", async () => {
      const { mcp, ext, dpCfg } = await setupWithDataPlane();
      try {
        const base = `http://127.0.0.1:${dpCfg.port}`;
        const headers = { Authorization: `Bearer ${dpCfg.token}` };

        const r1 = await fetch(`${base}/health`, { method: "POST" });
        expect(r1.status).toBe(405);

        const r2 = await fetch(`${base}/upload`, { method: "GET", headers });
        expect(r2.status).toBe(405);

        const r3 = await fetch(`${base}/ipc/handover_complete`, {
          method: "GET",
          headers
        });
        expect(r3.status).toBe(405);
      } finally {
        await ext.close().catch(() => {});
        await mcp.dispose();
      }
    });

    it("T2.3 rejects invalid base64 or missing reqId on POST /upload with 400", async () => {
      const { mcp, ext, dp } = await setupWithDataPlane();
      try {
        const emptyReq = await dp.upload("", "YWJj");
        expect(emptyReq.status).toBe(400);

        const badB64 = await dp.upload("req_bad_b64", "%%%not-base64%%%");
        expect(badB64.status).toBe(400);
      } finally {
        await ext.close().catch(() => {});
        await mcp.dispose();
      }
    });

    it("T2.4 returns CallToolResult isError=true (ERR_UPLOAD_FAILED) when snapshot uploadId does not exist", async () => {
      const { mcp, ext } = await setupWithDataPlane();
      try {
        ext.onAction("snapshot", () => ({
          url: "https://example.com",
          title: "Missing Upload",
          elements: "",
          network: [],
          uploadId: "upl_nonexistent_999"
        }));

        const res = await mcp.callTool("browser_snapshot", {
          tabId: 1,
          includeScreenshot: true
        });
        expect(res.isError).toBe(true);
        expect(res.text).toContain("ERR_UPLOAD_FAILED");
      } finally {
        await ext.close().catch(() => {});
        await mcp.dispose();
      }
    });

    it("T2.5 returns CallToolResult isError=true (ERR_HANDOVER_CANCELED) when resumed=false", async () => {
      const { mcp, ext, dp } = await setupWithDataPlane();
      try {
        ext.onAction("handover", async (req) => {
          const handoverId = String(req.payload?.handoverId ?? "");
          setTimeout(() => {
            void dp.handoverComplete({
              handoverId,
              resumed: false,
              note: "user aborted"
            });
          }, 50);
          return { ok: true };
        });

        const res = await mcp.callTool("browser_handover", {
          tabId: 2,
          reason: "Confirm login"
        });
        expect(res.isError).toBe(true);
        expect(res.text).toContain("ERR_HANDOVER_CANCELED");
      } finally {
        await ext.close().catch(() => {});
        await mcp.dispose();
      }
    });
  }
);
