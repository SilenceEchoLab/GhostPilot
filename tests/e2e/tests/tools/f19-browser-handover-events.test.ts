import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveE2EMode } from "../../src/config.ts";
import { DataPlaneClient } from "../../src/dataplane-client.ts";
import { startFixtureServers } from "../../src/fixture-server.ts";
import type { FixtureServerHandle } from "../../src/fixture-server.ts";
import type { HandoverResult, SnapshotResult } from "../../src/native-codec.ts";
import {
  findMcpTabIdByUrl,
  pollUntil,
  withLiveMcpExtension
} from "../extension/_extension-harness.ts";

const execFileAsync = promisify(execFile);

interface HandoverNotifParams {
  event: string;
  tabId?: number;
  payload?: {
    handoverId?: string;
    tabId?: number;
    reason?: string;
    url?: string;
  };
  dataplane?: {
    port: number;
    token: string;
  };
}

describe.skipIf(resolveE2EMode() === "selfcheck")(
  "F19 — Tool 7: browser_handover & Async Risk Events (Full Stack)",
  () => {
    let fixtures: FixtureServerHandle;

    beforeAll(async () => {
      fixtures = await startFixtureServers();
    });

    afterAll(async () => {
      await fixtures?.close();
    });

    it("emits risk_detected on CAPTCHA fixture, suspends & resumes browser_handover via HTTP & CLI, and handles cancellation", async () => {
      await withLiveMcpExtension(async ({ cfg, mcp, session }) => {
        const page = await session.openPage(fixtures.url("/handover.html"));
        try {
          const tabId = await findMcpTabIdByUrl(mcp, "/handover.html");

          // Trigger snapshot to ensure content script risk scan & perception have run
          const snap = await mcp.callTool<SnapshotResult>("browser_snapshot", { tabId });
          expect(snap.isError).toBe(false);

          // T1.1: Automatic risk_detected event forwarded as MCP notification for data-wb-risk="captcha_slider"
          await pollUntil(async () => {
            return mcp
              .getNotifications()
              .some((n) => n.method === "notifications/risk_detected");
          }, 5_000);
          const riskNotif = mcp
            .getNotifications()
            .find((n) => n.method === "notifications/risk_detected");
          expect(riskNotif).toBeDefined();
          expect(JSON.stringify(riskNotif?.params)).toContain("captcha_slider");

          // T1.2: browser_handover suspends MCP call, activates tab, emits handover_requested, and resumes on HTTP /ipc/handover_complete
          const prevHoCount = mcp
            .getNotifications()
            .filter((n) => n.method === "notifications/handover_requested").length;

          let handoverResolved = false;
          const hoPromise = mcp
            .callTool<HandoverResult>(
              "browser_handover",
              { tabId, reason: "Solve slider CAPTCHA" },
              15_000
            )
            .then((r) => {
              handoverResolved = true;
              return r;
            });

          await pollUntil(async () => {
            const count = mcp
              .getNotifications()
              .filter((n) => n.method === "notifications/handover_requested").length;
            return count > prevHoCount;
          }, 5_000);

          // Confirm browser_handover is genuinely suspended while awaiting human completion
          await delay(150);
          expect(handoverResolved).toBe(false);

          // Simulate human clicking "Complete Manual Verification" in browser tab
          await page.locator("#complete-manual-btn").click();
          expect(await page.locator("#handover-status").textContent()).toBe("HUMAN_VERIFIED");

          const hoNotifs = mcp
            .getNotifications()
            .filter((n) => n.method === "notifications/handover_requested");
          const latestHo = hoNotifs[hoNotifs.length - 1].params as HandoverNotifParams;
          const handoverId1 = latestHo.payload!.handoverId!;
          const dpCfg = latestHo.dataplane!;
          expect(handoverId1).toMatch(/^ho_/);

          const dpClient = DataPlaneClient.fromPort(dpCfg.port, dpCfg.token, "bearer");
          const completeHttp = await dpClient.handoverComplete({
            handoverId: handoverId1,
            resumed: true,
            note: "CAPTCHA solved manually"
          });
          expect(completeHttp.status).toBe(200);

          const hoRes1 = await hoPromise;
          expect(hoRes1.isError).toBe(false);
          expect(hoRes1.parsed).toEqual({
            status: "completed",
            handoverId: handoverId1,
            tabId,
            note: "CAPTCHA solved manually"
          });

          // T1.3: Resume via wb-bridge handover-complete CLI subcommand
          const beforeCliCount = mcp
            .getNotifications()
            .filter((n) => n.method === "notifications/handover_requested").length;

          const hoCliPromise = mcp.callTool<HandoverResult>(
            "browser_handover",
            { tabId, reason: "Verify SMS code" },
            15_000
          );
          await pollUntil(async () => {
            return (
              mcp
                .getNotifications()
                .filter((n) => n.method === "notifications/handover_requested").length >
              beforeCliCount
            );
          }, 5_000);

          const cliNotif = mcp
            .getNotifications()
            .filter((n) => n.method === "notifications/handover_requested")
            .pop()!.params as HandoverNotifParams;

          await execFileAsync(cfg.bridgeBin!, [
            "handover-complete",
            "--port",
            String(cliNotif.dataplane!.port),
            "--token",
            cliNotif.dataplane!.token,
            "--handover-id",
            cliNotif.payload!.handoverId!,
            "--note",
            "SMS verified via CLI"
          ]);

          const hoCliRes = await hoCliPromise;
          expect(hoCliRes.isError).toBe(false);
          expect(hoCliRes.parsed?.note).toBe("SMS verified via CLI");

          // T2.1: Handover canceled (resumed=false) returns isError=true with ERR_HANDOVER_CANCELED
          const beforeCancelCount = mcp
            .getNotifications()
            .filter((n) => n.method === "notifications/handover_requested").length;

          const hoCancelPromise = mcp.callTool(
            "browser_handover",
            { tabId, reason: "Cancel test" },
            15_000
          );
          await pollUntil(async () => {
            return (
              mcp
                .getNotifications()
                .filter((n) => n.method === "notifications/handover_requested").length >
              beforeCancelCount
            );
          }, 5_000);

          const cancelNotif = mcp
            .getNotifications()
            .filter((n) => n.method === "notifications/handover_requested")
            .pop()!.params as HandoverNotifParams;

          await dpClient.handoverComplete({
            handoverId: cancelNotif.payload!.handoverId!,
            resumed: false,
            note: "user declined"
          });

          const cancelRes = await hoCancelPromise;
          expect(cancelRes.isError).toBe(true);
          expect(cancelRes.text).toContain("ERR_HANDOVER_CANCELED");

          // T2.2: Empty reason rejected with ERR_INVALID_PARAMS
          const emptyReason = await mcp.callTool("browser_handover", {
            tabId,
            reason: "   "
          });
          expect(emptyReason.isError).toBe(true);
          expect(emptyReason.text).toContain("ERR_INVALID_PARAMS");

          // T2.3: Non-existent tabId rejected with ERR_NOT_FOUND
          const badTab = await mcp.callTool("browser_handover", {
            tabId: 999_888_777,
            reason: "Missing tab"
          });
          expect(badTab.isError).toBe(true);
          expect(badTab.text).toContain("ERR_NOT_FOUND");
        } finally {
          await page.close().catch(() => {});
        }
      });
    }, 45_000);
  }
);
