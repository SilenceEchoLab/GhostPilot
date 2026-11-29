import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveE2EMode } from "../../src/config.ts";
import { startFixtureServers } from "../../src/fixture-server.ts";
import type { FixtureServerHandle } from "../../src/fixture-server.ts";
import type { InteractResult, SnapshotResult } from "../../src/native-codec.ts";
import {
  findElementIdByText,
  findTabIdByUrl,
  sendNativeReq,
  withLiveExtensionBridge
} from "./_extension-harness.ts";

describe.skipIf(resolveE2EMode() === "selfcheck")(
  "F11 — Action Diff & DOM Stabilization (300ms Quiet / 1200ms Cap)",
  () => {
    let fixtures: FixtureServerHandle;

    beforeAll(async () => {
      fixtures = await startFixtureServers();
    });

    afterAll(async () => {
      await fixtures?.close();
    });

    it("waits for 300ms quiet window, caps 50ms ticker at 1200ms, tracks network delta, and detects SPA/full URL transitions", async () => {
      await withLiveExtensionBridge(async ({ session, conn }) => {
        const page = await session.openPage(fixtures.url("/dynamic.html"));
        try {
          const tabId = await findTabIdByUrl(conn, "/dynamic.html");
          const snapRes = await sendNativeReq<SnapshotResult>(conn, "snapshot", {
            tabId,
            payload: { tabId }
          });
          const snap = snapRes.payload!;

          // T1.1: Delayed 200ms DOM mutation captured within 300ms quiet window
          const delayedId = findElementIdByText(snap, "Delayed Mutate (200ms)");
          const r1 = await sendNativeReq<InteractResult>(conn, "interact", {
            tabId,
            payload: { tabId, op: "click", elementId: delayedId }
          });
          expect(r1.ok).toBe(true);
          expect(r1.payload?.diff.dom.mutated).toBe(true);
          expect(r1.payload?.diff.dom.added).toBeGreaterThanOrEqual(3);
          expect(r1.payload?.diff.stabilized).toBe(true);
          expect(r1.payload?.diff.timedOut).toBe(false);

          // T1.2: Burst mutations at 100/250/400ms all coalesce before stabilization resolves
          const burstId = findElementIdByText(snap, "Burst Mutate (100/250/400ms)");
          const r2 = await sendNativeReq<InteractResult>(conn, "interact", {
            tabId,
            payload: { tabId, op: "click", elementId: burstId }
          });
          expect(r2.ok).toBe(true);
          expect(r2.payload?.diff.stabilized).toBe(true);
          expect(await page.locator("#burst-step").textContent()).toBe("3");

          // T1.3: Async fetch triggered by interaction appears in diff.network delta
          const fetchId = findElementIdByText(snap, "Slow Fetch (150ms)");
          const r3 = await sendNativeReq<InteractResult>(conn, "interact", {
            tabId,
            payload: { tabId, op: "click", elementId: fetchId }
          });
          expect(r3.ok).toBe(true);
          expect(
            r3.payload?.diff.network.some((n) => n.url.includes("/api/slow"))
          ).toBe(true);

          // T1.4: SPA history.pushState updates urlAfter and sets urlChanged=true
          const spaId = findElementIdByText(snap, "SPA PushState");
          const r4 = await sendNativeReq<InteractResult>(conn, "interact", {
            tabId,
            payload: { tabId, op: "click", elementId: spaId }
          });
          expect(r4.ok).toBe(true);
          expect(r4.payload?.diff.urlChanged).toBe(true);
          expect(r4.payload?.diff.urlAfter).toContain("?tab=details");

          // T2.1: Continuous 50ms ticker hits 1200ms max cap cleanly with timedOut=true
          const tickerId = findElementIdByText(snap, "Toggle 50ms Ticker");
          const t0 = Date.now();
          const r5 = await sendNativeReq<InteractResult>(conn, "interact", {
            tabId,
            payload: { tabId, op: "click", elementId: tickerId }
          });
          const elapsed = Date.now() - t0;
          expect(r5.ok).toBe(true);
          expect(r5.payload?.diff.timedOut).toBe(true);
          expect(r5.payload?.diff.stabilized).toBe(false);
          expect(elapsed).toBeGreaterThanOrEqual(1_100);
          expect(elapsed).toBeLessThan(3_500);

          // Stop ticker -> quiet stabilization resumes
          const r6 = await sendNativeReq<InteractResult>(conn, "interact", {
            tabId,
            payload: { tabId, op: "click", elementId: tickerId }
          });
          expect(r6.ok).toBe(true);
          expect(r6.payload?.diff.timedOut).toBe(false);
        } finally {
          await page.close().catch(() => {});
        }
      });
    }, 30_000);
  }
);
