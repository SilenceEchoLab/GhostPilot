import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveE2EMode } from "../../src/config.ts";
import { startFixtureServers } from "../../src/fixture-server.ts";
import type { FixtureServerHandle } from "../../src/fixture-server.ts";
import type { InteractResult, SnapshotResult } from "../../src/native-codec.ts";
import {
  findElementIdByText,
  findElementIdsByText,
  findTabIdByUrl,
  sendNativeReq,
  withLiveExtensionBridge
} from "./_extension-harness.ts";

describe.skipIf(resolveE2EMode() === "selfcheck")(
  "F9 — AXTree + DOM Page Perception & WeakMap Element ID Mapping",
  () => {
    let fixtures: FixtureServerHandle;

    beforeAll(async () => {
      fixtures = await startFixtureServers();
    });

    afterAll(async () => {
      await fixtures?.close();
    });

    it("perceives interactive controls, filters hidden/offscreen nodes, penetrates cross-origin iframes, and guards Main World isolation", async () => {
      await withLiveExtensionBridge(async ({ session, conn }) => {
        const page = await session.openPage(fixtures.url("/index.html"));
        try {
          const tabId = await findTabIdByUrl(conn, "/index.html");
          const snapRes = await sendNativeReq<SnapshotResult>(conn, "snapshot", {
            tabId,
            payload: { tabId }
          });
          expect(snapRes.ok).toBe(true);
          const snap = snapRes.payload!;

          // T1.1: Captures semantic roles and names for buttons, links, inputs, selects, checkboxes
          expect(snap.title).toBe("WorkBuddy E2E Portal");
          expect(snap.elements).toContain('textbox "Username"');
          expect(snap.elements).toContain('combobox "Role"');
          expect(snap.elements).toContain('checkbox "Agree to terms"');
          expect(snap.elements).toContain('button "Submit Form"');
          expect(snap.elements).toContain('button "Increment Counter"');

          // T1.2: Assigns contiguous 1-based element IDs with positive bounding boxes
          expect(Array.isArray(snap.elementMap)).toBe(true);
          expect(snap.elementMap!.length).toBeGreaterThan(5);
          snap.elementMap!.forEach((el, idx) => {
            expect(el.id).toBe(idx + 1);
            expect(el.box!.width).toBeGreaterThan(0);
            expect(el.box!.height).toBeGreaterThan(0);
          });

          // T2.1 & T2.2: Filters out display:none (#hidden-el) and offscreen (#offscreen-btn, #scroll-bottom-marker)
          expect(findElementIdsByText(snap, "Hidden Button")).toEqual([]);
          expect(findElementIdsByText(snap, "Offscreen Button")).toEqual([]);
          expect(findElementIdsByText(snap, "Bottom Marker")).toEqual([]);

          // T1.3: Zero MAIN-world window pollution (__wbElementMap & data-wb-* absent in page JS)
          const mainWorldClean = await page.evaluate(() => ({
            hasWbMap: "__wbElementMap" in window,
            hasWbDocHelper: "__wbGetElement" in document,
            hasDataAttr: document.querySelector("[data-wb-id]") !== null
          }));
          expect(mainWorldClean).toEqual({
            hasWbMap: false,
            hasWbDocHelper: false,
            hasDataAttr: false
          });

          // T2.3: Stale / out-of-range elementId fails fast with ERR_STALE_ELEMENT
          const staleClick = await sendNativeReq<InteractResult>(conn, "interact", {
            tabId,
            payload: { tabId, op: "click", elementId: 99999 }
          });
          expect(staleClick.ok).toBe(false);
          expect(staleClick.error?.code).toBe("ERR_STALE_ELEMENT");

          // T2.4: Removing DOM element after snapshot triggers ERR_STALE_ELEMENT on interact
          const btnId = findElementIdByText(snap, "Increment Counter");
          await page.evaluate(() => {
            document.getElementById("action-btn")?.remove();
          });
          const detachedClick = await sendNativeReq<InteractResult>(conn, "interact", {
            tabId,
            payload: { tabId, op: "click", elementId: btnId }
          });
          expect(detachedClick.ok).toBe(false);
          expect(detachedClick.error?.code).toBe("ERR_STALE_ELEMENT");
        } finally {
          await page.close().catch(() => {});
        }

        // T1.4 & T1.5: Penetrates both same-origin and cross-origin iframes and tags frameIds
        const iframePage = await session.openPage(fixtures.url("/iframe-host.html"));
        try {
          const iframeTabId = await findTabIdByUrl(conn, "/iframe-host.html");
          const ifSnapRes = await sendNativeReq<SnapshotResult>(conn, "snapshot", {
            tabId: iframeTabId,
            payload: { tabId: iframeTabId }
          });
          expect(ifSnapRes.ok).toBe(true);
          const ifSnap = ifSnapRes.payload!;

          const childButtons = findElementIdsByText(ifSnap, "Child Action");
          // Both same-origin and cross-origin child iframes contain "Child Action"
          expect(childButtons.length).toBeGreaterThanOrEqual(2);

          const distinctFrameIds = new Set(
            (ifSnap.elementMap ?? []).map((e) => e.frameId).filter(Boolean)
          );
          expect(distinctFrameIds.size).toBeGreaterThanOrEqual(3);
        } finally {
          await iframePage.close().catch(() => {});
        }
      });
    }, 30_000);
  }
);
