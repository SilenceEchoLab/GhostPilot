import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  launchBrowserSession,
  withTempNativeHostWin32
} from "../src/browser-harness.ts";
import { resolveE2EConfig, resolveE2EMode } from "../src/config.ts";
import { DataPlaneClient } from "../src/dataplane-client.ts";
import { startFixtureServers } from "../src/fixture-server.ts";
import type { FixtureServerHandle } from "../src/fixture-server.ts";
import { McpClient } from "../src/mcp-client.ts";
import {
  DATA_PLANE_OFFLOAD_THRESHOLD_BYTES,
  NATIVE_HOST_NAME,
  NETWORK_BUFFER_CAP,
  resolveTestIpcPath
} from "../src/native-codec.ts";
import type {
  EvalJSResult,
  HandoverResult,
  InteractResult,
  NetworkGetBodyResult,
  NetworkListResult,
  SnapshotResult,
  TabsResult,
  UploadResult
} from "../src/native-codec.ts";
import {
  EXPECTED_EXTENSION_ID,
  decodeScreenshotBase64,
  findElementIdByText,
  findMcpTabIdByUrl,
  isExtensionDebuggerAttached,
  pollUntil,
  withLiveMcpExtension
} from "./extension/_extension-harness.ts";

describe.skipIf(resolveE2EMode() === "selfcheck")(
  "Tier 4 — 10 Real-World Application Workload Scenarios",
  () => {
    let fixtures: FixtureServerHandle;
    let tmpDir: string;

    beforeAll(async () => {
      fixtures = await startFixtureServers();
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-tier4-"));
    });

    afterAll(async () => {
      await fixtures?.close();
      if (tmpDir) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("executes Scenarios 1–9 end-to-end in a live Harness <-> wb-bridge <-> Extension <-> Chromium session", async () => {
      await withLiveMcpExtension(async ({ mcp, session }) => {
        // ── Scenario 1: Interactive Portal Login & Form Submission ──────────
        const p1 = await session.openPage(fixtures.url("/index.html"));
        try {
          const tabId = await findMcpTabIdByUrl(mcp, "/index.html");
          const s1 = (await mcp.callTool<SnapshotResult>("browser_snapshot", { tabId })).parsed!;

          await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "type",
            elementId: findElementIdByText(s1, "Username"),
            text: "workbuddy_ops"
          });
          await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "type",
            elementId: findElementIdByText(s1, "Secret"),
            text: "s3cr3t!"
          });
          await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "click",
            elementId: findElementIdByText(s1, "Agree to terms")
          });
          const submitDiff = await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "click",
            elementId: findElementIdByText(s1, "Submit Form")
          });
          expect(submitDiff.parsed?.diff.dom.mutated).toBe(true);
          const formJson = JSON.parse(
            (await p1.locator("#form-output").textContent()) ?? "{}"
          ) as { username: string; hasSecret: boolean; agree: boolean };
          expect(formJson).toMatchObject({
            username: "workbuddy_ops",
            hasSecret: true,
            agree: true
          });
        } finally {
          await p1.close().catch(() => {});
        }

        // ── Scenario 2 & 8: SPA Dynamic Transitions + 50ms Live Ticker Cap ──
        const p2 = await session.openPage(fixtures.url("/dynamic.html"));
        try {
          const tabId = await findMcpTabIdByUrl(mcp, "/dynamic.html");
          const s2 = (await mcp.callTool<SnapshotResult>("browser_snapshot", { tabId })).parsed!;

          await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "click",
            elementId: findElementIdByText(s2, "Delayed Mutate (200ms)")
          });
          const spaRes = await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "click",
            elementId: findElementIdByText(s2, "SPA PushState")
          });
          expect(spaRes.parsed?.diff.urlChanged).toBe(true);
          const itemCount = await mcp.callTool<EvalJSResult>("browser_eval_js", {
            tabId,
            expression: "document.querySelectorAll('#delayed-list li').length"
          });
          expect(itemCount.parsed?.result).toBe(3);

          // Scenario 8: Start 50ms ticker -> 1200ms stabilization cap prevents hang
          const tickerBtn = findElementIdByText(s2, "Toggle 50ms Ticker");
          const tickRes = await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "click",
            elementId: tickerBtn
          });
          expect(tickRes.parsed?.diff.timedOut).toBe(true);
          // Stop ticker cleanly
          await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "click",
            elementId: tickerBtn
          });
        } finally {
          await p2.close().catch(() => {});
        }

        // ── Scenario 3: Cross-Origin Iframe Perception, Click & eval_js ─────
        const p3 = await session.openPage(fixtures.url("/iframe-host.html"));
        try {
          const tabId = await findMcpTabIdByUrl(mcp, "/iframe-host.html");
          const s3 = (await mcp.callTool<SnapshotResult>("browser_snapshot", { tabId })).parsed!;

          const childButtons = (s3.elementMap ?? []).filter(
            (el) => el.role === "button" && el.name === "Child Action" && el.frameId
          );
          expect(childButtons.length).toBe(2);

          // Click the cross-origin iframe button via top-level CDP coordinates and verify via frameId eval_js
          for (const btn of childButtons) {
            const valRes = await mcp.callTool<EvalJSResult>("browser_eval_js", {
              tabId,
              frameId: btn.frameId,
              expression: "window.__CHILD_VALUE__"
            });
            if (valRes.parsed?.result === "child-frame-ok:cross") {
              const clickChild = await mcp.callTool<InteractResult>("browser_interact", {
                tabId,
                op: "click",
                elementId: btn.id
              });
              expect(clickChild.isError).toBe(false);
              const clicksAfter = await mcp.callTool<EvalJSResult>("browser_eval_js", {
                tabId,
                frameId: btn.frameId,
                expression: "document.getElementById('child-clicks').textContent"
              });
              expect(clicksAfter.parsed?.result).toBe("1");
            }
          }
        } finally {
          await p3.close().catch(() => {});
        }

        // ── Scenario 4: File Upload + API Submit + Network Response Body ────
        const p4 = await session.openPage(fixtures.url("/upload.html"));
        try {
          const samplePath = path.join(tmpDir, "candidate-cv.txt");
          const payload = Buffer.from("Candidate Profile: Senior Go + Chromium Engineer", "utf8");
          fs.writeFileSync(samplePath, payload);
          const expectedSha = crypto.createHash("sha256").update(payload).digest("hex");

          const tabId = await findMcpTabIdByUrl(mcp, "/upload.html");
          const s4 = (await mcp.callTool<SnapshotResult>("browser_snapshot", { tabId })).parsed!;

          const up = await mcp.callTool<UploadResult>("browser_upload", {
            tabId,
            elementId: findElementIdByText(s4, "Single File"),
            filePaths: [samplePath]
          });
          expect(up.parsed).toEqual({ ok: true, count: 1 });

          await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "click",
            elementId: findElementIdByText(s4, "Submit Upload")
          });
          await pollUntil(async () => {
            const txt = await p4.locator("#upload-result").textContent();
            return txt !== null && txt !== "PENDING";
          });

          const netList = await mcp.callTool<NetworkListResult>("browser_network", {
            tabId,
            action: "list"
          });
          const uploadReq = netList.parsed!.requests.find((r) => r.url.includes("/api/upload"));
          expect(uploadReq?.status).toBe(200);

          const bodyRes = await mcp.callTool<NetworkGetBodyResult>("browser_network", {
            tabId,
            action: "get_body",
            requestId: uploadReq!.requestId
          });
          expect(bodyRes.parsed?.body).toContain(expectedSha);
        } finally {
          await p4.close().catch(() => {});
        }

        // ── Scenario 5: High-Density SoM Screenshot (>512KB Data Plane) ─────
        const p5 = await session.openPage(fixtures.url("/som-large.html"));
        try {
          await p5.setViewportSize({ width: 1280, height: 800 });
          const tabId = await findMcpTabIdByUrl(mcp, "/som-large.html");
          const s5 = await mcp.callTool<SnapshotResult>("browser_snapshot", {
            tabId,
            includeScreenshot: true,
            som: true
          });
          expect(s5.isError).toBe(false);
          expect(s5.parsed?.uploadId).toBeUndefined();
          const img = decodeScreenshotBase64(s5.parsed!.screenshot!);
          expect(img.format).toBe("png");
          expect(img.bytes.byteLength).toBeGreaterThan(DATA_PLANE_OFFLOAD_THRESHOLD_BYTES);
        } finally {
          await p5.close().catch(() => {});
        }

        // ── Scenario 6: Multi-Tab Comparison & Tab Lifecycle Cleanup ────────
        const openT1 = await mcp.callTool<TabsResult>("browser_tabs", {
          action: "open",
          url: fixtures.url("/index.html")
        });
        const openT2 = await mcp.callTool<TabsResult>("browser_tabs", {
          action: "open",
          url: fixtures.url("/network.html")
        });
        const tid1 = openT1.parsed!.tab!.tabId;
        const tid2 = openT2.parsed!.tab!.tabId;
        try {
          await pollUntil(async () => {
            const list = await mcp.callTool<TabsResult>("browser_tabs", { action: "list" });
            return Boolean(
              list.parsed?.tabs?.find((t) => t.tabId === tid1)?.title &&
                list.parsed?.tabs?.find((t) => t.tabId === tid2)?.title
            );
          });
          await mcp.callTool("browser_tabs", { action: "activate", tabId: tid1 });
          const snapT1 = await mcp.callTool<SnapshotResult>("browser_snapshot", { tabId: tid1 });
          const snapT2 = await mcp.callTool<SnapshotResult>("browser_snapshot", { tabId: tid2 });
          expect(snapT1.parsed?.title).not.toBe(snapT2.parsed?.title);
        } finally {
          await mcp.callTool("browser_tabs", { action: "close", tabId: tid1 });
          await mcp.callTool("browser_tabs", { action: "close", tabId: tid2 });
        }

        // ── Scenario 7: Manual Handover Takeover (CAPTCHA Suspend/Resume) ───
        const p7 = await session.openPage(fixtures.url("/handover.html"));
        try {
          const tabId = await findMcpTabIdByUrl(mcp, "/handover.html");
          await mcp.callTool<SnapshotResult>("browser_snapshot", { tabId });
          await pollUntil(async () =>
            mcp.getNotifications().some((n) => n.method === "notifications/risk_detected")
          );

          const beforeHo = mcp
            .getNotifications()
            .filter((n) => n.method === "notifications/handover_requested").length;
          const hoCall = mcp.callTool<HandoverResult>("browser_handover", {
            tabId,
            reason: "Complete slider verification"
          });
          await pollUntil(async () => {
            return (
              mcp
                .getNotifications()
                .filter((n) => n.method === "notifications/handover_requested").length > beforeHo
            );
          });

          await p7.locator("#complete-manual-btn").click();
          const hoEvt = mcp
            .getNotifications()
            .filter((n) => n.method === "notifications/handover_requested")
            .pop()!.params as {
            payload: { handoverId: string };
            dataplane: { port: number; token: string };
          };
          const dp = DataPlaneClient.fromPort(hoEvt.dataplane.port, hoEvt.dataplane.token);
          await dp.handoverComplete({
            handoverId: hoEvt.payload.handoverId,
            resumed: true,
            note: "Verified by operator"
          });
          const hoDone = await hoCall;
          expect(hoDone.parsed?.status).toBe("completed");
        } finally {
          await p7.close().catch(() => {});
        }

        // ── Scenario 9: Network Circular Buffer Saturation (>50) & Errors ───
        const p9 = await session.openPage(fixtures.url("/network.html"));
        try {
          const tabId = await findMcpTabIdByUrl(mcp, "/network.html");
          const s9 = (await mcp.callTool<SnapshotResult>("browser_snapshot", { tabId })).parsed!;
          await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "click",
            elementId: findElementIdByText(s9, "Burst 60 Sequential Requests")
          });
          await pollUntil(async () => {
            return (await p9.locator("#net-log").textContent()) === "BURST_DONE:60";
          }, 10_000);
          await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "click",
            elementId: findElementIdByText(s9, "GET /api/status/404")
          });
          const s9After = (await mcp.callTool<SnapshotResult>("browser_snapshot", { tabId }))
            .parsed!;
          expect(s9After.network).toHaveLength(NETWORK_BUFFER_CAP);
          expect(s9After.network[s9After.network.length - 1].status).toBe(404);
        } finally {
          await p9.close().catch(() => {});
        }
      });
    }, 90_000);

    it("Scenario 10: Full Harness Session Teardown -> Clean CDP Detach Across Multiple Attached Tabs", async () => {
      const cfg = resolveE2EConfig();
      const ipcPath = resolveTestIpcPath("wb-tier4-teardown");
      const mcp = McpClient.spawn(cfg.bridgeBin!, [], {
        env: { ...process.env, WB_BRIDGE_IPC: ipcPath }
      });
      await mcp.initialize();

      await withTempNativeHostWin32(
        {
          hostName: NATIVE_HOST_NAME,
          hostExecutablePath: cfg.bridgeBin!,
          allowedOrigins: [`chrome-extension://${EXPECTED_EXTENSION_ID}/`]
        },
        async () => {
          const prevIpc = process.env.WB_BRIDGE_IPC;
          process.env.WB_BRIDGE_IPC = ipcPath;
          const session = await launchBrowserSession({
            executablePath: cfg.chromiumExecutablePath,
            extensionDistPath: cfg.extensionDistDir,
            headless: true
          });
          try {
            const sw = session.serviceWorker!;
            await pollUntil(async () => {
              const r = await mcp.callTool<TabsResult>("browser_tabs", { action: "list" }, 2_000);
              return !r.isError && Array.isArray(r.parsed?.tabs);
            }, 12_000);

            const pageA = await session.openPage(fixtures.url("/index.html"));
            const pageB = await session.openPage(fixtures.url("/dynamic.html"));
            const tidA = await findMcpTabIdByUrl(mcp, "/index.html");
            const tidB = await findMcpTabIdByUrl(mcp, "/dynamic.html");

            await mcp.callTool("browser_snapshot", { tabId: tidA });
            await mcp.callTool("browser_snapshot", { tabId: tidB });

            expect(await isExtensionDebuggerAttached(sw, tidA)).toBe(true);
            expect(await isExtensionDebuggerAttached(sw, tidB)).toBe(true);

            // Harness closes MCP stdin -> wb-bridge sends detach_all & closes IPC -> relay exits -> extension detaches all tabs
            await mcp.closeStdin();
            const exit = await mcp.waitForExit(5_000);
            expect(exit.code).toBe(0);
            mcp.assertNoStdoutCorruption();

            await pollUntil(async () => {
              const [attA, attB] = await Promise.all([
                isExtensionDebuggerAttached(sw, tidA),
                isExtensionDebuggerAttached(sw, tidB)
              ]);
              return !attA && !attB;
            }, 5_000);

            await pageA.close().catch(() => {});
            await pageB.close().catch(() => {});
            await delay(50);
          } finally {
            await session.close().catch(() => {});
            if (prevIpc === undefined) {
              delete process.env.WB_BRIDGE_IPC;
            } else {
              process.env.WB_BRIDGE_IPC = prevIpc;
            }
          }
        }
      );
      await mcp.dispose();
    }, 45_000);
  }
);
