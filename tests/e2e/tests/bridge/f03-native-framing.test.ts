import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { resolveE2EConfig, resolveE2EMode } from "../../src/config.ts";
import { McpClient } from "../../src/mcp-client.ts";
import {
  MockNativeExtension,
  resolveTestIpcPath
} from "../../src/native-codec.ts";
import type { EvalJSResult, SnapshotResult, TabsResult } from "../../src/native-codec.ts";

describe.skipIf(resolveE2EMode() === "selfcheck")(
  "F3 — Chrome Native Messaging Framing & Correlation",
  () => {
    async function setupBridgeAndRelay() {
      const cfg = resolveE2EConfig();
      const ipcPath = resolveTestIpcPath("wb-f03");
      const mcp = McpClient.spawn(cfg.bridgeBin!, [], {
        env: { ...process.env, WB_BRIDGE_IPC: ipcPath }
      });
      await mcp.initialize();
      const ext = MockNativeExtension.spawnNativeHost(cfg.bridgeBin!, ipcPath, [
        "--native-host"
      ]);
      await ext.waitForDataPlaneConfig();
      return { cfg, ipcPath, mcp, ext };
    }

    // ── Tier 1: Core Happy Paths (>=5) ──────────────────────────────────────

    it("T1.1 relays 4-byte LE framed requests and responses through wb-bridge --native-host", async () => {
      const { mcp, ext } = await setupBridgeAndRelay();
      try {
        ext.onAction("snapshot", (req) => ({
          url: "https://workbuddy.example/app",
          title: `Snap-${req.tabId}`,
          elements: '[1] button "Search"',
          network: []
        }));

        const res = await mcp.callTool<SnapshotResult>("browser_snapshot", { tabId: 42 });
        expect(res.isError).toBe(false);
        expect(res.parsed?.title).toBe("Snap-42");
        expect(res.parsed?.elements).toContain('[1] button "Search"');
      } finally {
        await ext.close().catch(() => {});
        await mcp.dispose();
      }
    });

    it("T1.2 replies with pong immediately when extension sends ping over native messaging", async () => {
      const { mcp, ext } = await setupBridgeAndRelay();
      try {
        const pong = await ext.sendPing(3_000);
        expect(pong).toEqual({ type: "pong" });
      } finally {
        await ext.close().catch(() => {});
        await mcp.dispose();
      }
    });

    it("T1.3 preserves multibyte UTF-8 CJK and emoji characters across 4-byte LE framing", async () => {
      const { mcp, ext } = await setupBridgeAndRelay();
      try {
        const cjkText = "资深前端架构师 🚀 Boss直聘 · 美团外卖";
        ext.onAction("eval_js", (req) => ({
          result: `${String(req.payload?.expression)} => ${cjkText}`,
          type: "string"
        }));

        const res = await mcp.callTool<EvalJSResult>("browser_eval_js", {
          tabId: 1,
          expression: "'你好世界'"
        });
        expect(res.isError).toBe(false);
        expect(res.parsed?.result).toBe(`'你好世界' => ${cjkText}`);
      } finally {
        await ext.close().catch(() => {});
        await mcp.dispose();
      }
    });

    it("T1.4 correlates 10 concurrent native requests with distinct reqIds without cross-talk", async () => {
      const { mcp, ext } = await setupBridgeAndRelay();
      try {
        const seenReqIds = new Set<string>();
        ext.onAction("eval_js", async (req) => {
          seenReqIds.add(req.reqId);
          const idx = Number(req.payload?.expression ?? 0);
          await delay((10 - idx) * 8);
          return { result: idx * 100, type: "number" };
        });

        const calls = Array.from({ length: 10 }, (_, idx) =>
          mcp.callTool<EvalJSResult>("browser_eval_js", {
            tabId: idx + 1,
            expression: String(idx)
          })
        );
        const results = await Promise.all(calls);
        expect(seenReqIds.size).toBe(10);
        results.forEach((r, idx) => {
          expect(r.isError).toBe(false);
          expect(r.parsed?.result).toBe(idx * 100);
        });
      } finally {
        await ext.close().catch(() => {});
        await mcp.dispose();
      }
    });

    it("T1.5 forwards async risk_detected NativeEvent to MCP notifications and stderr", async () => {
      const { mcp, ext } = await setupBridgeAndRelay();
      try {
        await ext.emitEvent("risk_detected", 88, {
          reason: "captcha_slider",
          url: "https://www.zhipin.com/verify"
        });

        const deadline = Date.now() + 3_000;
        while (Date.now() < deadline) {
          if (mcp.getNotifications().some((n) => n.method === "notifications/risk_detected")) {
            break;
          }
          await delay(50);
        }

        const note = mcp
          .getNotifications()
          .find((n) => n.method === "notifications/risk_detected");
        expect(note).toBeDefined();
        expect(mcp.getStderr()).toContain("risk_detected");
        mcp.assertNoStdoutCorruption();
      } finally {
        await ext.close().catch(() => {});
        await mcp.dispose();
      }
    });

    // ── Tier 2: Error, Timeout & Disconnect Paths (>=5) ─────────────────────

    it("T2.1 enforces per-request timeoutMs and returns ERR_TIMEOUT when extension stalls", async () => {
      const { mcp, ext } = await setupBridgeAndRelay();
      try {
        ext.onAction("interact", async () => {
          await delay(2_000);
          return { ok: true };
        });

        const res = await mcp.callTool("browser_interact", {
          tabId: 1,
          op: "click",
          elementId: 1,
          timeoutMs: 180
        });
        expect(res.isError).toBe(true);
        expect(res.text).toContain("ERR_TIMEOUT");
      } finally {
        await ext.close().catch(() => {});
        await mcp.dispose();
      }
    });

    it("T2.2 propagates extension DomainError code and message when ok=false", async () => {
      const { mcp, ext } = await setupBridgeAndRelay();
      try {
        ext.onAction("interact", () => {
          throw { code: "ERR_STALE_ELEMENT", message: "Element 99 detached" };
        });

        const res = await mcp.callTool("browser_interact", {
          tabId: 1,
          op: "click",
          elementId: 99
        });
        expect(res.isError).toBe(true);
        expect(res.text).toContain("ERR_STALE_ELEMENT");
        expect(res.text).toContain("Element 99 detached");
      } finally {
        await ext.close().catch(() => {});
        await mcp.dispose();
      }
    });

    it("T2.3 fails in-flight request fast with ERR_NATIVE_DISCONNECTED if extension disconnects mid-call", async () => {
      const { mcp, ext } = await setupBridgeAndRelay();
      try {
        ext.onAction("eval_js", async () => {
          setTimeout(() => {
            void ext.close();
          }, 50);
          await delay(5_000);
          return { result: null, type: "object" };
        });

        const res = await mcp.callTool("browser_eval_js", {
          tabId: 1,
          expression: "hang()"
        });
        expect(res.isError).toBe(true);
        expect(res.text).toContain("ERR_NATIVE_DISCONNECTED");
      } finally {
        await ext.close().catch(() => {});
        await mcp.dispose();
      }
    });

    it("T2.4 ignores unknown/unmatched resp reqIds without crashing active requests", async () => {
      const { mcp, ext } = await setupBridgeAndRelay();
      try {
        ext.onAction("tabs", () => ({ tabs: [] }));
        await ext.connection.send({
          type: "resp",
          reqId: "req_bogus_unmatched",
          ok: true,
          payload: {}
        });

        const res = await mcp.callTool("browser_tabs", { action: "list" });
        expect(res.isError).toBe(false);
      } finally {
        await ext.close().catch(() => {});
        await mcp.dispose();
      }
    });

    it("T2.5 recovers cleanly when a new native extension session reconnects after disconnect", async () => {
      const { cfg, ipcPath, mcp, ext } = await setupBridgeAndRelay();
      let ext2: MockNativeExtension | undefined;
      try {
        await ext.close();
        await delay(80);

        ext2 = MockNativeExtension.spawnNativeHost(cfg.bridgeBin!, ipcPath, [
          "--native-host"
        ]);
        await ext2.waitForDataPlaneConfig();
        ext2.onAction("tabs", () => ({
          tabs: [{ tabId: 2, url: "https://reconnected.local", title: "Reconnected", active: true }]
        }));

        const res = await mcp.callTool<TabsResult>("browser_tabs", { action: "list" });
        expect(res.isError).toBe(false);
        expect(res.parsed?.tabs?.[0]?.url).toBe("https://reconnected.local");
      } finally {
        await ext2?.close().catch(() => {});
        await mcp.dispose();
      }
    });
  }
);
