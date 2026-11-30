import { describe, expect, it } from "vitest";
import { resolveE2EConfig, resolveE2EMode } from "../../src/config.ts";
import { McpClient, McpRpcError } from "../../src/mcp-client.ts";
import {
  MockNativeExtension,
  resolveTestIpcPath
} from "../../src/native-codec.ts";
import type { TabsResult } from "../../src/native-codec.ts";

const EXPECTED_TOOLS = [
  "browser_snapshot",
  "browser_interact",
  "browser_eval_js",
  "browser_network",
  "browser_upload",
  "browser_tabs",
  "browser_handover",
  "browser_scan_virtual_list",
  "browser_extract_content",
  "browser_windows",
  "browser_cookies",
  "browser_storage",
  "browser_downloads",
  "browser_history",
  "browser_bookmarks",
  "browser_clipboard",
  "browser_intercept",
  "browser_query",
  "browser_console"
] as const;

describe.skipIf(resolveE2EMode() === "selfcheck")(
  "F2 — MCP stdio JSON-RPC 2.0 Server (wb-bridge)",
  () => {
    function spawnBridge() {
      const cfg = resolveE2EConfig();
      const ipcPath = resolveTestIpcPath("wb-f02");
      const mcp = McpClient.spawn(cfg.bridgeBin!, [], {
        env: { ...process.env, WB_BRIDGE_IPC: ipcPath }
      });
      return { cfg, ipcPath, mcp };
    }

    // ── Tier 1: Core Happy Paths (>=5) ──────────────────────────────────────

    it("T1.1 completes initialize handshake with protocolVersion 2024-11-05 and serverInfo ghostpilot", async () => {
      const { mcp } = spawnBridge();
      try {
        const res = await mcp.initialize();
        expect(res.protocolVersion).toBe("2024-11-05");
        expect(res.serverInfo.name).toBe("ghostpilot");
        expect(res.capabilities.tools).toBeDefined();
        mcp.notifyInitialized();
        mcp.assertNoStdoutCorruption();
      } finally {
        await mcp.dispose();
      }
    });

    it("T1.2 responds to ping with empty object and logs strictly to stderr", async () => {
      const { mcp } = spawnBridge();
      try {
        await mcp.initialize();
        const pong = await mcp.ping();
        expect(pong).toEqual({});
        expect(mcp.getStderr()).toContain("ghostpilot");
        mcp.assertNoStdoutCorruption();
      } finally {
        await mcp.dispose();
      }
    });

    it("T1.3 lists all 19 MCP tools with valid JSON Schema definitions", async () => {
      const { mcp } = spawnBridge();
      try {
        await mcp.initialize();
        const tools = await mcp.listTools();
        expect(tools.map((t) => t.name)).toEqual([...EXPECTED_TOOLS]);
        for (const tool of tools) {
          expect(tool.description.length).toBeGreaterThan(10);
          expect(tool.inputSchema.type).toBe("object");
          expect(Array.isArray(tool.inputSchema.required)).toBe(true);
        }
        mcp.assertNoStdoutCorruption();
      } finally {
        await mcp.dispose();
      }
    });

    it("T1.4 routes tools/call to connected native extension and returns structured CallToolResult", async () => {
      const { ipcPath, mcp } = spawnBridge();
      let ext: MockNativeExtension | undefined;
      try {
        await mcp.initialize();
        ext = await MockNativeExtension.connectToIpc(ipcPath);
        await ext.waitForDataPlaneConfig();
        ext.onAction("tabs", () => ({
          tabs: [{ tabId: 10, url: "https://example.com", title: "Example", active: true }]
        }));

        const res = await mcp.callTool<TabsResult>("browser_tabs", { action: "list" });
        expect(res.isError).toBe(false);
        expect(res.parsed?.tabs).toEqual([
          { tabId: 10, url: "https://example.com", title: "Example", active: true }
        ]);
        mcp.assertNoStdoutCorruption();
      } finally {
        await ext?.close().catch(() => {});
        await mcp.dispose();
      }
    });

    it("T1.5 correlates concurrent out-of-order pipelined tools/call requests accurately", async () => {
      const { ipcPath, mcp } = spawnBridge();
      let ext: MockNativeExtension | undefined;
      try {
        await mcp.initialize();
        ext = await MockNativeExtension.connectToIpc(ipcPath);
        await ext.waitForDataPlaneConfig();
        ext.onAction("eval_js", async (req) => {
          const expr = String(req.payload?.expression ?? "");
          if (expr === "slow") {
            await new Promise((r) => setTimeout(r, 80));
            return { result: "slow-done", type: "string" };
          }
          return { result: `fast:${expr}`, type: "string" };
        });

        const [rSlow, rFast1, rFast2] = await Promise.all([
          mcp.callTool<{ result: string }>("browser_eval_js", { tabId: 1, expression: "slow" }),
          mcp.callTool<{ result: string }>("browser_eval_js", { tabId: 1, expression: "a" }),
          mcp.callTool<{ result: string }>("browser_eval_js", { tabId: 1, expression: "b" })
        ]);
        expect(rSlow.parsed?.result).toBe("slow-done");
        expect(rFast1.parsed?.result).toBe("fast:a");
        expect(rFast2.parsed?.result).toBe("fast:b");
        mcp.assertNoStdoutCorruption();
      } finally {
        await ext?.close().catch(() => {});
        await mcp.dispose();
      }
    });

    it("T1.6 exits cleanly with code 0 when stdin reaches EOF", async () => {
      const { mcp } = spawnBridge();
      try {
        await mcp.initialize();
        await mcp.closeStdin();
        const exit = await mcp.waitForExit(5_000);
        expect(exit.code).toBe(0);
        mcp.assertNoStdoutCorruption();
      } finally {
        await mcp.dispose();
      }
    });

    // ── Tier 2: Error, Boundary & Validation Paths (>=5) ────────────────────

    it("T2.1 rejects unknown JSON-RPC method with -32601 Method Not Found", async () => {
      const { mcp } = spawnBridge();
      try {
        await mcp.initialize();
        await expect(mcp.request("unknown/method", {})).rejects.toMatchObject({
          name: "McpRpcError",
          code: -32601
        });
        mcp.assertNoStdoutCorruption();
      } finally {
        await mcp.dispose();
      }
    });

    it("T2.2 rejects unknown tool name in tools/call with -32602 Invalid Params RPC error", async () => {
      const { mcp } = spawnBridge();
      try {
        await mcp.initialize();
        await expect(mcp.callTool("browser_nonexistent", {})).rejects.toBeInstanceOf(McpRpcError);
        await expect(mcp.callTool("browser_nonexistent", {})).rejects.toMatchObject({
          code: -32602
        });
        mcp.assertNoStdoutCorruption();
      } finally {
        await mcp.dispose();
      }
    });

    it("T2.3 rejects notifications/initialized sent with a request id with -32600 Invalid Request", async () => {
      const { mcp } = spawnBridge();
      try {
        await mcp.initialize();
        await expect(mcp.request("notifications/initialized", {})).rejects.toMatchObject({
          code: -32600
        });
        mcp.assertNoStdoutCorruption();
      } finally {
        await mcp.dispose();
      }
    });

    it("T2.4 rejects malformed tools/call params (missing tool name) with -32602", async () => {
      const { mcp } = spawnBridge();
      try {
        await mcp.initialize();
        await expect(mcp.request("tools/call", {})).rejects.toMatchObject({
          code: -32602
        });
        mcp.assertNoStdoutCorruption();
      } finally {
        await mcp.dispose();
      }
    });

    it("T2.5 returns CallToolResult isError=true with ERR_NATIVE_DISCONNECTED when extension is offline", async () => {
      const { mcp } = spawnBridge();
      try {
        await mcp.initialize();
        const res = await mcp.callTool("browser_tabs", { action: "list" });
        expect(res.isError).toBe(true);
        expect(res.text).toContain("ERR_NATIVE_DISCONNECTED");
        mcp.assertNoStdoutCorruption();
      } finally {
        await mcp.dispose();
      }
    });
  }
);
