import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { resolveE2EConfig, resolveE2EMode } from "../../src/config.ts";
import { McpClient } from "../../src/mcp-client.ts";
import {
  MockNativeExtension,
  resolveTestIpcPath
} from "../../src/native-codec.ts";
import type { TabsResult } from "../../src/native-codec.ts";

describe.skipIf(resolveE2EMode() === "selfcheck")(
  "F4 — Dual-Mode IPC Bridging & Exit Cleanup",
  () => {
    // ── Tier 1: Core Happy Paths (>=5) ──────────────────────────────────────

    it("T1.1 auto-detects Native Host relay mode when invoked with chrome-extension://<id>/ origin", async () => {
      const cfg = resolveE2EConfig();
      const ipcPath = resolveTestIpcPath("wb-f04-origin");
      const mcp = McpClient.spawn(cfg.bridgeBin!, [], {
        env: { ...process.env, WB_BRIDGE_IPC: ipcPath }
      });
      let ext: MockNativeExtension | undefined;
      try {
        await mcp.initialize();
        ext = MockNativeExtension.spawnNativeHost(cfg.bridgeBin!, ipcPath, [
          "chrome-extension://lfpnoblmnfnpjlpddgkddccoepohphge/"
        ]);
        const dpCfg = await ext.waitForDataPlaneConfig();
        expect(dpCfg.port).toBeGreaterThan(0);
        expect(dpCfg.token).toMatch(/^[0-9a-f]{64}$/);
      } finally {
        await ext?.close().catch(() => {});
        await mcp.dispose();
      }
    });

    it("T1.2 auto-detects Native Host relay mode when chrome-extension:// is the 2nd CLI arg (Windows Chrome behavior)", async () => {
      const cfg = resolveE2EConfig();
      const ipcPath = resolveTestIpcPath("wb-f04-winarg");
      const mcp = McpClient.spawn(cfg.bridgeBin!, [], {
        env: { ...process.env, WB_BRIDGE_IPC: ipcPath }
      });
      let ext: MockNativeExtension | undefined;
      try {
        await mcp.initialize();
        ext = MockNativeExtension.spawnNativeHost(cfg.bridgeBin!, ipcPath, [
          "--parent-window=0",
          "chrome-extension://lfpnoblmnfnpjlpddgkddccoepohphge/"
        ]);
        const dpCfg = await ext.waitForDataPlaneConfig();
        expect(dpCfg.port).toBeGreaterThan(0);
      } finally {
        await ext?.close().catch(() => {});
        await mcp.dispose();
      }
    });

    it("T1.3 pushes detach_all control frame and closes relay when MCP stdin closes", async () => {
      const cfg = resolveE2EConfig();
      const ipcPath = resolveTestIpcPath("wb-f04-eof");
      const mcp = McpClient.spawn(cfg.bridgeBin!, [], {
        env: { ...process.env, WB_BRIDGE_IPC: ipcPath }
      });
      let ext: MockNativeExtension | undefined;
      try {
        await mcp.initialize();
        ext = MockNativeExtension.spawnNativeHost(cfg.bridgeBin!, ipcPath, [
          "--native-host"
        ]);
        await ext.waitForDataPlaneConfig();

        await mcp.closeStdin();
        const ctrl = await ext.waitForControl("detach_all", 4_000);
        expect(ctrl).toEqual({ type: "control", action: "detach_all" });
        await ext.waitForDisconnect(4_000);
        const exit = await mcp.waitForExit(4_000);
        expect(exit.code).toBe(0);
      } finally {
        await ext?.close().catch(() => {});
        await mcp.dispose();
      }
    });

    it("T1.4 isolates concurrent wb-bridge instances via distinct WB_BRIDGE_IPC endpoints", async () => {
      const cfg = resolveE2EConfig();
      const ipcA = resolveTestIpcPath("wb-f04-isoA");
      const ipcB = resolveTestIpcPath("wb-f04-isoB");
      const mcpA = McpClient.spawn(cfg.bridgeBin!, [], {
        env: { ...process.env, WB_BRIDGE_IPC: ipcA }
      });
      const mcpB = McpClient.spawn(cfg.bridgeBin!, [], {
        env: { ...process.env, WB_BRIDGE_IPC: ipcB }
      });
      let extA: MockNativeExtension | undefined;
      let extB: MockNativeExtension | undefined;
      try {
        await Promise.all([mcpA.initialize(), mcpB.initialize()]);
        extA = MockNativeExtension.spawnNativeHost(cfg.bridgeBin!, ipcA);
        extB = MockNativeExtension.spawnNativeHost(cfg.bridgeBin!, ipcB);
        const [dpA, dpB] = await Promise.all([
          extA.waitForDataPlaneConfig(),
          extB.waitForDataPlaneConfig()
        ]);
        expect(dpA.port).not.toBe(dpB.port);
        expect(dpA.token).not.toBe(dpB.token);

        extA.onAction("tabs", () => ({
          tabs: [{ tabId: 1, url: "https://a.local", title: "A", active: true }]
        }));
        extB.onAction("tabs", () => ({
          tabs: [{ tabId: 2, url: "https://b.local", title: "B", active: true }]
        }));

        const [resA, resB] = await Promise.all([
          mcpA.callTool<TabsResult>("browser_tabs", { action: "list" }),
          mcpB.callTool<TabsResult>("browser_tabs", { action: "list" })
        ]);
        expect(resA.parsed?.tabs?.[0]?.title).toBe("A");
        expect(resB.parsed?.tabs?.[0]?.title).toBe("B");
      } finally {
        await Promise.allSettled([extA?.close(), extB?.close()]);
        await Promise.allSettled([mcpA.dispose(), mcpB.dispose()]);
      }
    });

    it("T1.5 supersedes an older relay session cleanly when a newer relay connects", async () => {
      const cfg = resolveE2EConfig();
      const ipcPath = resolveTestIpcPath("wb-f04-supersede");
      const mcp = McpClient.spawn(cfg.bridgeBin!, [], {
        env: { ...process.env, WB_BRIDGE_IPC: ipcPath }
      });
      let extOld: MockNativeExtension | undefined;
      let extNew: MockNativeExtension | undefined;
      try {
        await mcp.initialize();
        extOld = MockNativeExtension.spawnNativeHost(cfg.bridgeBin!, ipcPath);
        await extOld.waitForDataPlaneConfig();
        extOld.onAction("tabs", () => ({
          tabs: [{ tabId: 1, url: "https://old.local", title: "Old", active: true }]
        }));

        extNew = MockNativeExtension.spawnNativeHost(cfg.bridgeBin!, ipcPath);
        await extNew.waitForDataPlaneConfig();
        extNew.onAction("tabs", () => ({
          tabs: [{ tabId: 2, url: "https://new.local", title: "New", active: true }]
        }));

        await extOld.waitForDisconnect(4_000);
        const res = await mcp.callTool<TabsResult>("browser_tabs", { action: "list" });
        expect(res.parsed?.tabs?.[0]?.title).toBe("New");
      } finally {
        await Promise.allSettled([extOld?.close(), extNew?.close()]);
        await mcp.dispose();
      }
    });

    // ── Tier 2: Error, Failure & Signal Paths (>=5) ─────────────────────────

    it("T2.1 --native-host exits with non-zero code when no MCP server listens on WB_BRIDGE_IPC", async () => {
      const cfg = resolveE2EConfig();
      const missingIpc = resolveTestIpcPath("wb-f04-nobody");
      const child = spawn(cfg.bridgeBin!, ["--native-host"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, WB_BRIDGE_IPC: missingIpc }
      });

      const code = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("Relay did not fail fast on missing IPC"));
        }, 5_000);
        child.once("close", (exitCode) => {
          clearTimeout(timer);
          resolve(exitCode);
        });
      });
      expect(code).not.toBe(0);
    });

    it("T2.2 short unknown CLI arguments (<17 chars) do not panic and start MCP server cleanly", async () => {
      const cfg = resolveE2EConfig();
      const ipcPath = resolveTestIpcPath("wb-f04-shortarg");
      const mcp = McpClient.spawn(cfg.bridgeBin!, ["x"], {
        env: { ...process.env, WB_BRIDGE_IPC: ipcPath }
      });
      try {
        const init = await mcp.initialize();
        expect(init.serverInfo.name).toBe("ghostpilot");
      } finally {
        await mcp.dispose();
      }
    });

    it("T2.3 terminating MCP server terminates connected native host relay without hanging", async () => {
      const cfg = resolveE2EConfig();
      const ipcPath = resolveTestIpcPath("wb-f04-kill");
      const mcp = McpClient.spawn(cfg.bridgeBin!, [], {
        env: { ...process.env, WB_BRIDGE_IPC: ipcPath }
      });
      let ext: MockNativeExtension | undefined;
      try {
        await mcp.initialize();
        ext = MockNativeExtension.spawnNativeHost(cfg.bridgeBin!, ipcPath);
        await ext.waitForDataPlaneConfig();

        mcp.kill("SIGTERM");
        await mcp.waitForExit(4_000);
        await ext.waitForDisconnect(4_000);
      } finally {
        await ext?.close().catch(() => {});
        await mcp.dispose();
      }
    });

    it("T2.4 relay stdin EOF exits relay process cleanly without crashing MCP server", async () => {
      const cfg = resolveE2EConfig();
      const ipcPath = resolveTestIpcPath("wb-f04-relay-eof");
      const mcp = McpClient.spawn(cfg.bridgeBin!, [], {
        env: { ...process.env, WB_BRIDGE_IPC: ipcPath }
      });
      let ext: MockNativeExtension | undefined;
      try {
        await mcp.initialize();
        ext = MockNativeExtension.spawnNativeHost(cfg.bridgeBin!, ipcPath);
        await ext.waitForDataPlaneConfig();

        await ext.close();
        await delay(100);
        // MCP server remains alive and answers ping
        expect(await mcp.ping()).toEqual({});
      } finally {
        await mcp.dispose();
      }
    });

    it("T2.5 handover-complete CLI fails fast with non-zero exit on missing required flags", async () => {
      const cfg = resolveE2EConfig();
      const child = spawn(cfg.bridgeBin!, ["handover-complete", "--port", "0"], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
      const code = await new Promise<number | null>((resolve) => {
        child.once("close", (c) => resolve(c));
      });
      expect(code).not.toBe(0);
    });
  }
);
