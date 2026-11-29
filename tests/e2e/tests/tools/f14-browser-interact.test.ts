import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveE2EMode } from "../../src/config.ts";
import { startFixtureServers } from "../../src/fixture-server.ts";
import type { FixtureServerHandle } from "../../src/fixture-server.ts";
import type { InteractResult, SnapshotResult } from "../../src/native-codec.ts";
import {
  findElementIdByText,
  findElementIdsByText,
  findMcpTabIdByUrl,
  withLiveMcpExtension
} from "../extension/_extension-harness.ts";

describe.skipIf(resolveE2EMode() === "selfcheck")(
  "F14 — Tool 2: browser_interact (Click, Hover, Type, PressKey, Scroll, Drag + Diff)",
  () => {
    let fixtures: FixtureServerHandle;

    beforeAll(async () => {
      fixtures = await startFixtureServers();
    });

    afterAll(async () => {
      await fixtures?.close();
    });

    it("executes all 6 interaction ops end-to-end with Action Diff and enforces parameter/stale guards", async () => {
      await withLiveMcpExtension(async ({ mcp, session }) => {
        const page = await session.openPage(fixtures.url("/index.html"));
        try {
          await page.setViewportSize({ width: 1280, height: 800 });
          const tabId = await findMcpTabIdByUrl(mcp, "/index.html");

          const snapRes = await mcp.callTool<SnapshotResult>("browser_snapshot", { tabId });
          const snap = snapRes.parsed!;

          // T1.1: click by elementId increments counter and reports DOM mutation diff
          const incBtnId = findElementIdByText(snap, "Increment Counter");
          const clickRes = await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "click",
            elementId: incBtnId
          });
          expect(clickRes.isError).toBe(false);
          expect(clickRes.parsed?.ok).toBe(true);
          expect(clickRes.parsed?.diff.dom.mutated).toBe(true);
          expect(await page.locator("#click-count").textContent()).toBe("1");

          // T1.2: hover sets #hover-status to HOVERED
          const hoverId = findElementIdByText(snap, "Hover Target");
          const hoverRes = await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "hover",
            elementId: hoverId
          });
          expect(hoverRes.isError).toBe(false);
          expect(await page.locator("#hover-status").textContent()).toBe("HOVERED");

          // T1.3: type (ASCII + CJK) into #username & press_key Enter submits #portal-form
          const userId = findElementIdByText(snap, "Username");
          const typeRes = await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "type",
            elementId: userId,
            text: "alice_陈"
          });
          expect(typeRes.isError).toBe(false);

          const agreeId = findElementIdByText(snap, "Agree to terms");
          await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "click",
            elementId: agreeId
          });

          // Focus username again and press Enter to submit form via keyboard
          await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "click",
            elementId: userId
          });
          const keyRes = await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "press_key",
            key: "Enter"
          });
          expect(keyRes.isError).toBe(false);
          const formText = await page.locator("#form-output").textContent();
          expect(formText).toContain('"username":"alice_陈"');
          expect(formText).toContain('"agree":true');

          // T1.4: drag from #drag-src to #drag-dst updates #drop-status to DROPPED
          const dragSrcId = findElementIdByText(snap, "Drag Me");
          const dragDstId = findElementIdByText(snap, "Drop Here");
          const dragRes = await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "drag",
            elementId: dragSrcId,
            targetElementId: dragDstId
          });
          expect(dragRes.isError).toBe(false);
          expect(await page.locator("#drop-status").textContent()).toBe("DROPPED");

          // T1.5: scroll brings #scroll-bottom-marker into viewport
          expect(findElementIdsByText(snap, "Bottom Marker")).toEqual([]);
          const scrollRes = await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "scroll",
            point: { x: 200, y: 300 },
            deltaY: 1800
          });
          expect(scrollRes.isError).toBe(false);
          expect(Number(await page.locator("#scroll-pos").textContent())).toBeGreaterThan(0);

          const afterScrollSnap = await mcp.callTool<SnapshotResult>("browser_snapshot", {
            tabId
          });
          expect(findElementIdsByText(afterScrollSnap.parsed!, "Bottom Marker").length).toBeGreaterThan(0);

          // T2.1: Passing both elementId AND point violates XOR contract -> ERR_INVALID_PARAMS
          const xorErr = await mcp.callTool("browser_interact", {
            tabId,
            op: "click",
            elementId: 1,
            point: { x: 10, y: 10 }
          });
          expect(xorErr.isError).toBe(true);
          expect(xorErr.text).toContain("ERR_INVALID_PARAMS");

          // T2.2: Missing both elementId and point on click -> ERR_INVALID_PARAMS
          const noTargetErr = await mcp.callTool("browser_interact", {
            tabId,
            op: "click"
          });
          expect(noTargetErr.isError).toBe(true);
          expect(noTargetErr.text).toContain("ERR_INVALID_PARAMS");

          // T2.3: Stale elementId -> ERR_STALE_ELEMENT
          const staleErr = await mcp.callTool("browser_interact", {
            tabId,
            op: "click",
            elementId: 77_777
          });
          expect(staleErr.isError).toBe(true);
          expect(staleErr.text).toContain("ERR_STALE_ELEMENT");

          // T2.4: Unsupported op -> ERR_INVALID_PARAMS
          const badOp = await mcp.callTool("browser_interact", {
            tabId,
            op: "triple_flip"
          });
          expect(badOp.isError).toBe(true);
          expect(badOp.text).toContain("ERR_INVALID_PARAMS");

          // T2.5: press_key without key -> ERR_INVALID_PARAMS
          const noKey = await mcp.callTool("browser_interact", {
            tabId,
            op: "press_key"
          });
          expect(noKey.isError).toBe(true);
          expect(noKey.text).toContain("ERR_INVALID_PARAMS");
        } finally {
          await page.close().catch(() => {});
        }
      });
    }, 45_000);
  }
);
