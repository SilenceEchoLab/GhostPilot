import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveE2EMode } from "../../src/config.ts";
import { MockDataPlaneServer } from "../../src/dataplane-client.ts";
import { startFixtureServers } from "../../src/fixture-server.ts";
import type { FixtureServerHandle } from "../../src/fixture-server.ts";
import { DATA_PLANE_OFFLOAD_THRESHOLD_BYTES } from "../../src/native-codec.ts";
import type { SnapshotResult } from "../../src/native-codec.ts";
import {
  decodeScreenshotBase64,
  findTabIdByUrl,
  sendNativeReq,
  withLiveExtensionBridge
} from "./_extension-harness.ts";

describe.skipIf(resolveE2EMode() === "selfcheck")(
  "F12 — Screenshot, Set-of-Mark Overlay & >512KB Data Plane Offload",
  () => {
    let fixtures: FixtureServerHandle;

    beforeAll(async () => {
      fixtures = await startFixtureServers();
    });

    afterAll(async () => {
      await fixtures?.close();
    });

    it("captures inline PNG screenshots, renders & cleans up SoM overlays, rejects invalid som args, and offloads >512KB PNGs", async () => {
      const mockDp = await MockDataPlaneServer.start();
      try {
        await withLiveExtensionBridge(async ({ session, conn }) => {
          // T2.1: som=true without includeScreenshot=true rejected with ERR_INVALID_PARAMS
          const smallPage = await session.openPage(fixtures.url("/index.html"));
          try {
            const tabId = await findTabIdByUrl(conn, "/index.html");
            const badSom = await sendNativeReq(conn, "snapshot", {
              tabId,
              payload: { tabId, som: true, includeScreenshot: false }
            });
            expect(badSom.ok).toBe(false);
            expect(badSom.error?.code).toBe("ERR_INVALID_PARAMS");

            // T1.1: Plain inline screenshot (<512KB) returned directly in payload.screenshot
            const plainSnap = await sendNativeReq<SnapshotResult>(conn, "snapshot", {
              tabId,
              payload: { tabId, includeScreenshot: true, som: false }
            });
            expect(plainSnap.ok).toBe(true);
            expect(plainSnap.payload?.screenshot).toBeDefined();
            expect(plainSnap.payload?.uploadId).toBeUndefined();
            const decodedPlain = decodeScreenshotBase64(plainSnap.payload!.screenshot!);
            expect(decodedPlain.format).toBe("png");

            // T1.2: SoM screenshot renders red numbered boxes (image differs from plain) and removes #__wb-som-overlay afterward
            const somSnap = await sendNativeReq<SnapshotResult>(conn, "snapshot", {
              tabId,
              payload: { tabId, includeScreenshot: true, som: true }
            });
            expect(somSnap.ok).toBe(true);
            expect(somSnap.payload?.screenshot).not.toBe(plainSnap.payload?.screenshot);

            const overlayLeftBehind = await smallPage.evaluate(
              () => document.getElementById("__wb-som-overlay") !== null
            );
            expect(overlayLeftBehind).toBe(false);
          } finally {
            await smallPage.close().catch(() => {});
          }

          // T2.2: >512KB screenshot without dataplane_config fails with ERR_UPLOAD_FAILED
          const largePage = await session.openPage(fixtures.url("/som-large.html"));
          try {
            await largePage.setViewportSize({ width: 1280, height: 800 });
            const largeTabId = await findTabIdByUrl(conn, "/som-large.html");

            const noDpSnap = await sendNativeReq<SnapshotResult>(conn, "snapshot", {
              tabId: largeTabId,
              payload: { tabId: largeTabId, includeScreenshot: true, som: true }
            });
            expect(noDpSnap.ok).toBe(false);
            expect(noDpSnap.error?.code).toBe("ERR_UPLOAD_FAILED");

            // Verify SoM overlay was still removed in finally block even when upload failed!
            expect(
              await largePage.evaluate(
                () => document.getElementById("__wb-som-overlay") !== null
              )
            ).toBe(false);

            // T1.3: Configure Data Plane -> >512KB SoM screenshot offloads via HTTP POST /upload and returns uploadId
            await conn.send({
              type: "dataplane_config",
              port: mockDp.port,
              token: mockDp.token
            });

            const offloaded = await sendNativeReq<SnapshotResult>(conn, "snapshot", {
              tabId: largeTabId,
              payload: { tabId: largeTabId, includeScreenshot: true, som: true }
            });
            expect(offloaded.ok).toBe(true);
            expect(offloaded.payload?.screenshot).toBeUndefined();
            expect(offloaded.payload?.uploadId).toBeDefined();

            const stored = mockDp.getUpload(offloaded.payload!.uploadId!);
            expect(stored).toBeDefined();
            expect(stored!.byteLength).toBeGreaterThan(DATA_PLANE_OFFLOAD_THRESHOLD_BYTES);
            expect(decodeScreenshotBase64(stored!.data).format).toBe("png");
          } finally {
            await largePage.close().catch(() => {});
          }
        });
      } finally {
        await mockDp.close();
      }
    }, 30_000);
  }
);
