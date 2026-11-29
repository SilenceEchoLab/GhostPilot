import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveE2EMode } from "../../src/config.ts";
import { startFixtureServers } from "../../src/fixture-server.ts";
import type { FixtureServerHandle } from "../../src/fixture-server.ts";
import { DATA_PLANE_OFFLOAD_THRESHOLD_BYTES } from "../../src/native-codec.ts";
import type { SnapshotResult } from "../../src/native-codec.ts";
import {
  createExtensionTab,
  decodeScreenshotBase64,
  findElementIdsByText,
  findMcpTabIdByUrl,
  removeExtensionTab,
  withLiveMcpExtension
} from "../extension/_extension-harness.ts";

describe.skipIf(resolveE2EMode() === "selfcheck")(
  "F13 — Tool 1: browser_snapshot (Full MCP -> Bridge -> Extension -> Chromium)",
  () => {
    let fixtures: FixtureServerHandle;

    beforeAll(async () => {
      fixtures = await startFixtureServers();
    });

    afterAll(async () => {
      await fixtures?.close();
    });

    it("executes browser_snapshot across standard, cross-origin iframe, SoM, >512KB Data Plane merge, and error cases", async () => {
      await withLiveMcpExtension(async ({ mcp, session, serviceWorker }) => {
        const portalPage = await session.openPage(fixtures.url("/index.html"));
        try {
          const tabId = await findMcpTabIdByUrl(mcp, "/index.html");

          // Enable network monitoring on tabId first, then trigger an API call
          await mcp.callTool("browser_network", { tabId, action: "list" });
          await portalPage.evaluate(() => fetch("/api/json?snap=1"));

          // T1.1: Standard snapshot returns url, title, numbered elements, and network array
          const snap1 = await mcp.callTool<SnapshotResult>("browser_snapshot", { tabId });
          expect(snap1.isError).toBe(false);
          expect(snap1.parsed?.url).toContain("/index.html");
          expect(snap1.parsed?.title).toBe("WorkBuddy E2E Portal");
          expect(snap1.parsed?.elements).toContain('button "Submit Form"');
          expect(Array.isArray(snap1.parsed?.network)).toBe(true);
          expect(snap1.parsed?.network.some((n) => n.url.includes("/api/json?snap=1"))).toBe(true);
          expect(snap1.parsed?.screenshot).toBeUndefined();

          // T1.2: includeScreenshot=true returns valid PNG base64
          const snap2 = await mcp.callTool<SnapshotResult>("browser_snapshot", {
            tabId,
            includeScreenshot: true
          });
          expect(snap2.isError).toBe(false);
          expect(snap2.parsed?.screenshot).toBeDefined();
          expect(decodeScreenshotBase64(snap2.parsed!.screenshot!).format).toBe("png");

          // T1.3: includeScreenshot=true + som=true renders SoM boxes and cleans up DOM
          const snap3 = await mcp.callTool<SnapshotResult>("browser_snapshot", {
            tabId,
            includeScreenshot: true,
            som: true
          });
          expect(snap3.isError).toBe(false);
          expect(snap3.parsed?.screenshot).not.toBe(snap2.parsed?.screenshot);
          expect(
            await portalPage.evaluate(() => document.getElementById("__wb-som-overlay"))
          ).toBeNull();

          // T2.1: som=true without includeScreenshot=true returns isError=true (ERR_INVALID_PARAMS)
          const badSom = await mcp.callTool("browser_snapshot", {
            tabId,
            som: true
          });
          expect(badSom.isError).toBe(true);
          expect(badSom.text).toContain("ERR_INVALID_PARAMS");
        } finally {
          await portalPage.close().catch(() => {});
        }

        // T1.4: >512KB screenshot on som-large.html offloads via HTTP Data Plane & merges transparently in wb-bridge
        const largePage = await session.openPage(fixtures.url("/som-large.html"));
        try {
          await largePage.setViewportSize({ width: 1280, height: 800 });
          const largeTabId = await findMcpTabIdByUrl(mcp, "/som-large.html");
          const largeSnap = await mcp.callTool<SnapshotResult>("browser_snapshot", {
            tabId: largeTabId,
            includeScreenshot: true,
            som: true
          });
          expect(largeSnap.isError).toBe(false);
          expect(largeSnap.parsed?.uploadId).toBeUndefined();
          expect(largeSnap.parsed?.screenshot).toBeDefined();
          const decoded = decodeScreenshotBase64(largeSnap.parsed!.screenshot!);
          expect(decoded.format).toBe("png");
          expect(decoded.bytes.byteLength).toBeGreaterThan(DATA_PLANE_OFFLOAD_THRESHOLD_BYTES);
        } finally {
          await largePage.close().catch(() => {});
        }

        // T1.5: Cross-origin iframe elements perceived with frameIds
        const iframePage = await session.openPage(fixtures.url("/iframe-host.html"));
        try {
          const ifTabId = await findMcpTabIdByUrl(mcp, "/iframe-host.html");
          const ifSnap = await mcp.callTool<SnapshotResult>("browser_snapshot", {
            tabId: ifTabId
          });
          expect(ifSnap.isError).toBe(false);
          expect(findElementIdsByText(ifSnap.parsed!, "Child Action").length).toBeGreaterThanOrEqual(2);
        } finally {
          await iframePage.close().catch(() => {});
        }

        // T2.2 & T2.3: Non-existent tabId (ERR_NOT_FOUND) & restricted URL (ERR_RESTRICTED_URL)
        const notFound = await mcp.callTool("browser_snapshot", { tabId: 888_888_888 });
        expect(notFound.isError).toBe(true);
        expect(notFound.text).toContain("ERR_NOT_FOUND");

        const restrictedTabId = await createExtensionTab(serviceWorker, "chrome://version");
        try {
          const restricted = await mcp.callTool("browser_snapshot", { tabId: restrictedTabId });
          expect(restricted.isError).toBe(true);
          expect(restricted.text).toContain("ERR_RESTRICTED_URL");
        } finally {
          await removeExtensionTab(serviceWorker, restrictedTabId).catch(() => {});
        }
      });
    }, 45_000);
  }
);
