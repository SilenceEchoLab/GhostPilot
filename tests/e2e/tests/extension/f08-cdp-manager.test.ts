import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveE2EMode } from "../../src/config.ts";
import { startFixtureServers } from "../../src/fixture-server.ts";
import type { FixtureServerHandle } from "../../src/fixture-server.ts";
import type { EvalJSResult, SnapshotResult } from "../../src/native-codec.ts";
import {
  createExtensionTab,
  detachDebuggerTarget,
  findTabIdByUrl,
  isExtensionDebuggerAttached,
  pollUntil,
  removeExtensionTab,
  sendNativeReq,
  withLiveExtensionBridge
} from "./_extension-harness.ts";

describe.skipIf(resolveE2EMode() === "selfcheck")(
  "F8 — CDP Session Manager (chrome.debugger Lifecycle & Guards)",
  () => {
    let fixtures: FixtureServerHandle;

    beforeAll(async () => {
      fixtures = await startFixtureServers();
    });

    afterAll(async () => {
      await fixtures?.close();
    });

    it("attaches CDP on demand, reuses attached session, recovers after external detach, rejects restricted URLs, and detaches on control frame", async () => {
      await withLiveExtensionBridge(async ({ session, conn, serviceWorker }) => {
        const page = await session.openPage(fixtures.url("/index.html"));
        try {
          const tabId = await findTabIdByUrl(conn, "/index.html");

          // T1.1: Attaches debugger on demand when snapshot runs
          expect(await isExtensionDebuggerAttached(serviceWorker, tabId)).toBe(false);
          const snap1 = await sendNativeReq<SnapshotResult>(conn, "snapshot", {
            tabId,
            payload: { tabId }
          });
          expect(snap1.ok).toBe(true);
          expect(await isExtensionDebuggerAttached(serviceWorker, tabId)).toBe(true);

          // T1.2: Reuses existing attached session across subsequent CDP commands
          const evalRes = await sendNativeReq<EvalJSResult>(conn, "eval_js", {
            tabId,
            payload: { tabId, expression: "document.title" }
          });
          expect(evalRes.ok).toBe(true);
          expect(evalRes.payload?.result).toBe("WorkBuddy E2E Portal");

          // T1.3: Recovers cleanly after external debugger detach (e.g. user clicked cancel banner)
          await detachDebuggerTarget(serviceWorker, tabId);
          await pollUntil(async () => {
            return !(await isExtensionDebuggerAttached(serviceWorker, tabId));
          });
          const evalAfterDetach = await sendNativeReq<EvalJSResult>(conn, "eval_js", {
            tabId,
            payload: { tabId, expression: "1 + 2" }
          });
          expect(evalAfterDetach.ok).toBe(true);
          expect(evalAfterDetach.payload?.result).toBe(3);

          // T1.4: Multi-tab simultaneous CDP attachment & detach_all control frame
          const page2 = await session.openPage(fixtures.url("/dynamic.html"));
          const tabId2 = await findTabIdByUrl(conn, "/dynamic.html");
          const snap2 = await sendNativeReq<SnapshotResult>(conn, "snapshot", {
            tabId: tabId2,
            payload: { tabId: tabId2 }
          });
          expect(snap2.ok).toBe(true);
          expect(await isExtensionDebuggerAttached(serviceWorker, tabId2)).toBe(true);

          await conn.send({ type: "control", action: "detach_all" });
          await pollUntil(async () => {
            const [a1, a2] = await Promise.all([
              isExtensionDebuggerAttached(serviceWorker, tabId),
              isExtensionDebuggerAttached(serviceWorker, tabId2)
            ]);
            return !a1 && !a2;
          });
          await page2.close();

          // T2.1: Rejects chrome:// restricted URL with ERR_RESTRICTED_URL
          const chromeTabId = await createExtensionTab(serviceWorker, "chrome://version");
          try {
            const restrictedSnap = await sendNativeReq(conn, "snapshot", {
              tabId: chromeTabId,
              payload: { tabId: chromeTabId }
            });
            expect(restrictedSnap.ok).toBe(false);
            expect(restrictedSnap.error?.code).toBe("ERR_RESTRICTED_URL");
          } finally {
            await removeExtensionTab(serviceWorker, chromeTabId).catch(() => {});
          }

          // T2.2: Rejects about:blank restricted URL with ERR_RESTRICTED_URL
          const blankTabId = await createExtensionTab(serviceWorker, "about:blank");
          try {
            const blankEval = await sendNativeReq(conn, "eval_js", {
              tabId: blankTabId,
              payload: { tabId: blankTabId, expression: "1" }
            });
            expect(blankEval.ok).toBe(false);
            expect(blankEval.error?.code).toBe("ERR_RESTRICTED_URL");
          } finally {
            await removeExtensionTab(serviceWorker, blankTabId).catch(() => {});
          }

          // T2.3: Rejects chrome-extension:// URL with ERR_RESTRICTED_URL
          const extPageTabId = await createExtensionTab(
            serviceWorker,
            `chrome-extension://${session.extensionId}/manifest.json`
          );
          try {
            const extSnap = await sendNativeReq(conn, "snapshot", {
              tabId: extPageTabId,
              payload: { tabId: extPageTabId }
            });
            expect(extSnap.ok).toBe(false);
            expect(extSnap.error?.code).toBe("ERR_RESTRICTED_URL");
          } finally {
            await removeExtensionTab(serviceWorker, extPageTabId).catch(() => {});
          }

          // T2.4: Rejects non-existent tabId with ERR_NOT_FOUND
          const missingRes = await sendNativeReq(conn, "snapshot", {
            tabId: 999_999_999,
            payload: { tabId: 999_999_999 }
          });
          expect(missingRes.ok).toBe(false);
          expect(missingRes.error?.code).toBe("ERR_NOT_FOUND");
        } finally {
          await page.close().catch(() => {});
        }
      });
    }, 30_000);
  }
);
