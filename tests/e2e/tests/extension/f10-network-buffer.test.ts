import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveE2EMode } from "../../src/config.ts";
import { startFixtureServers } from "../../src/fixture-server.ts";
import type { FixtureServerHandle } from "../../src/fixture-server.ts";
import { NETWORK_BUFFER_CAP } from "../../src/native-codec.ts";
import type {
  InteractResult,
  NetworkGetBodyResult,
  NetworkListResult,
  SnapshotResult
} from "../../src/native-codec.ts";
import {
  findElementIdByText,
  findTabIdByUrl,
  pollUntil,
  sendNativeReq,
  withLiveExtensionBridge
} from "./_extension-harness.ts";

describe.skipIf(resolveE2EMode() === "selfcheck")(
  "F10 — 50-Entry Circular Network Buffer & Response Body Retrieval",
  () => {
    let fixtures: FixtureServerHandle;

    beforeAll(async () => {
      fixtures = await startFixtureServers();
    });

    afterAll(async () => {
      await fixtures?.close();
    });

    it("tracks GET/POST/404/500/binary requests, filters static assets, caps circular buffer at 50, and retrieves bodies", async () => {
      await withLiveExtensionBridge(async ({ session, conn }) => {
        const page = await session.openPage(fixtures.url("/network.html"));
        try {
          const tabId = await findTabIdByUrl(conn, "/network.html");
          const snapRes = await sendNativeReq<SnapshotResult>(conn, "snapshot", {
            tabId,
            payload: { tabId }
          });
          expect(snapRes.ok).toBe(true);
          const snap = snapRes.payload!;

          // T1.1: Captures GET /api/json & POST /api/echo with status 200 and durationMs >= 0
          const btnJson = findElementIdByText(snap, "GET /api/json");
          const btnPost = findElementIdByText(snap, "POST /api/echo");
          await sendNativeReq<InteractResult>(conn, "interact", {
            tabId,
            payload: { tabId, op: "click", elementId: btnJson }
          });
          await sendNativeReq<InteractResult>(conn, "interact", {
            tabId,
            payload: { tabId, op: "click", elementId: btnPost }
          });

          // T2.1: Captures HTTP 404 and 500 error responses accurately
          const btn404 = findElementIdByText(snap, "GET /api/status/404");
          const btn500 = findElementIdByText(snap, "GET /api/status/500");
          await sendNativeReq<InteractResult>(conn, "interact", {
            tabId,
            payload: { tabId, op: "click", elementId: btn404 }
          });
          await sendNativeReq<InteractResult>(conn, "interact", {
            tabId,
            payload: { tabId, op: "click", elementId: btn500 }
          });

          // Static asset (.png query) should be ignored by NetworkMonitor
          await page.evaluate(() => fetch("/favicon.png?cache=1").catch(() => {}));

          const listRes = await sendNativeReq<NetworkListResult>(conn, "network", {
            tabId,
            payload: { tabId, action: "list" }
          });
          expect(listRes.ok).toBe(true);
          const reqs = listRes.payload!.requests;

          const jsonEntry = reqs.find((r) => r.url.includes("/api/json"));
          const postEntry = reqs.find((r) => r.url.includes("/api/echo"));
          const e404 = reqs.find((r) => r.url.includes("/api/status/404"));
          const e500 = reqs.find((r) => r.url.includes("/api/status/500"));
          expect(jsonEntry?.status).toBe(200);
          expect(postEntry?.method).toBe("POST");
          expect(e404?.status).toBe(404);
          expect(e500?.status).toBe(500);
          expect(reqs.some((r) => r.url.includes("favicon.png"))).toBe(false);

          // T1.2: get_body retrieves full JSON response body
          const bodyRes = await sendNativeReq<NetworkGetBodyResult>(conn, "network", {
            tabId,
            payload: { tabId, action: "get_body", requestId: postEntry!.requestId }
          });
          expect(bodyRes.ok).toBe(true);
          expect(bodyRes.payload?.body).toContain("workbuddy");

          // T1.3: Binary response body is returned with base64Encoded=true
          const btnBin = findElementIdByText(snap, "GET /api/binary/octet");
          await sendNativeReq<InteractResult>(conn, "interact", {
            tabId,
            payload: { tabId, op: "click", elementId: btnBin }
          });
          const listBin = await sendNativeReq<NetworkListResult>(conn, "network", {
            tabId,
            payload: { tabId, action: "list" }
          });
          const binEntry = listBin.payload!.requests.find((r) =>
            r.url.includes("/api/binary/octet")
          );
          expect(binEntry).toBeDefined();
          const binBody = await sendNativeReq<NetworkGetBodyResult>(conn, "network", {
            tabId,
            payload: { tabId, action: "get_body", requestId: binEntry!.requestId }
          });
          expect(binBody.ok).toBe(true);
          expect(binBody.payload?.base64Encoded).toBe(true);
          expect(Buffer.from(binBody.payload!.body, "base64").byteLength).toBe(256);

          // T1.4 & T2.2: Burst 60 sequential requests -> buffer strictly capped at latest 50
          const btnBurst = findElementIdByText(snap, "Burst 60 Sequential Requests");
          await sendNativeReq<InteractResult>(conn, "interact", {
            tabId,
            payload: { tabId, op: "click", elementId: btnBurst }
          });
          await pollUntil(async () => {
            const text = await page.locator("#net-log").textContent();
            return text === "BURST_DONE:60";
          }, 10_000);

          const cappedRes = await sendNativeReq<NetworkListResult>(conn, "network", {
            tabId,
            payload: { tabId, action: "list" }
          });
          expect(cappedRes.ok).toBe(true);
          expect(cappedRes.payload!.requests).toHaveLength(NETWORK_BUFFER_CAP);
          expect(cappedRes.payload!.requests[0].url).toContain("/api/seq/11");
          expect(cappedRes.payload!.requests[49].url).toContain("/api/seq/60");

          // T2.3: Missing requestId on get_body returns ERR_NOT_FOUND
          const missingBody = await sendNativeReq(conn, "network", {
            tabId,
            payload: { tabId, action: "get_body", requestId: "nonexistent-req-id" }
          });
          expect(missingBody.ok).toBe(false);
          expect(missingBody.error?.code).toBe("ERR_NOT_FOUND");
        } finally {
          await page.close().catch(() => {});
        }
      });
    }, 30_000);
  }
);
