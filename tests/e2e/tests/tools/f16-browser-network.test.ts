import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveE2EMode } from "../../src/config.ts";
import { startFixtureServers } from "../../src/fixture-server.ts";
import type { FixtureServerHandle } from "../../src/fixture-server.ts";
import { DATA_PLANE_OFFLOAD_THRESHOLD_BYTES } from "../../src/native-codec.ts";
import type {
  InteractResult,
  NetworkGetBodyResult,
  NetworkListResult,
  SnapshotResult
} from "../../src/native-codec.ts";
import {
  findElementIdByText,
  findMcpTabIdByUrl,
  pollUntil,
  withLiveMcpExtension
} from "../extension/_extension-harness.ts";

describe.skipIf(resolveE2EMode() === "selfcheck")(
  "F16 — Tool 4: browser_network (List & GetBody over MCP)",
  () => {
    let fixtures: FixtureServerHandle;

    beforeAll(async () => {
      fixtures = await startFixtureServers();
    });

    afterAll(async () => {
      await fixtures?.close();
    });

    it("lists network summaries, fetches JSON/binary/>512KB response bodies, and enforces error contracts", async () => {
      await withLiveMcpExtension(async ({ mcp, session }) => {
        const page = await session.openPage(fixtures.url("/network.html"));
        try {
          const tabId = await findMcpTabIdByUrl(mcp, "/network.html");

          // T1.1: Initial list enables network monitor and returns non-null requests array
          const initList = await mcp.callTool<NetworkListResult>("browser_network", {
            tabId,
            action: "list"
          });
          expect(initList.isError).toBe(false);
          expect(Array.isArray(initList.parsed?.requests)).toBe(true);

          const snapRes = await mcp.callTool<SnapshotResult>("browser_snapshot", { tabId });
          const snap = snapRes.parsed!;

          // T1.2: Trigger GET /api/json & POST /api/echo and inspect get_body
          await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "click",
            elementId: findElementIdByText(snap, "POST /api/echo")
          });
          await pollUntil(async () => {
            const text = await page.locator("#net-log").textContent();
            return Boolean(text?.startsWith("post -> 200"));
          });

          const list1 = await mcp.callTool<NetworkListResult>("browser_network", {
            tabId,
            action: "list"
          });
          const echoReq = list1.parsed!.requests.find((r) => r.url.includes("/api/echo"));
          expect(echoReq).toBeDefined();

          const echoBody = await mcp.callTool<NetworkGetBodyResult>("browser_network", {
            tabId,
            action: "get_body",
            requestId: echoReq!.requestId
          });
          expect(echoBody.isError).toBe(false);
          expect(echoBody.parsed?.base64Encoded).toBe(false);
          const parsedEcho = JSON.parse(echoBody.parsed!.body) as {
            ok: boolean;
            body: string;
          };
          expect(parsedEcho.ok).toBe(true);
          expect(parsedEcho.body).toBe('{"hello":"workbuddy"}');

          // T1.3: Binary octet-stream get_body returns base64Encoded=true
          await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "click",
            elementId: findElementIdByText(snap, "GET /api/binary/octet")
          });
          await pollUntil(async () => {
            const text = await page.locator("#net-log").textContent();
            return Boolean(text?.startsWith("binary -> 200"));
          });
          const list2 = await mcp.callTool<NetworkListResult>("browser_network", {
            tabId,
            action: "list"
          });
          const binReq = list2.parsed!.requests.find((r) => r.url.includes("/api/binary/octet"));
          const binBody = await mcp.callTool<NetworkGetBodyResult>("browser_network", {
            tabId,
            action: "get_body",
            requestId: binReq!.requestId
          });
          expect(binBody.isError).toBe(false);
          expect(binBody.parsed?.base64Encoded).toBe(true);
          expect(Buffer.from(binBody.parsed!.body, "base64").byteLength).toBe(256);

          // T1.4: >512KB JSON response body retrieved intact via get_body
          await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "click",
            elementId: findElementIdByText(snap, "GET /api/large")
          });
          await pollUntil(async () => {
            const text = await page.locator("#net-log").textContent();
            return Boolean(text?.startsWith("large -> 200"));
          });
          const list3 = await mcp.callTool<NetworkListResult>("browser_network", {
            tabId,
            action: "list"
          });
          const largeReq = list3.parsed!.requests.find((r) => r.url.includes("/api/large"));
          const largeBody = await mcp.callTool<NetworkGetBodyResult>("browser_network", {
            tabId,
            action: "get_body",
            requestId: largeReq!.requestId
          });
          expect(largeBody.isError).toBe(false);
          expect(largeBody.parsed!.body.length).toBeGreaterThan(
            DATA_PLANE_OFFLOAD_THRESHOLD_BYTES
          );

          // T1.5: HTTP 404/500 statuses recorded accurately
          await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "click",
            elementId: findElementIdByText(snap, "GET /api/status/500")
          });
          const list4 = await mcp.callTool<NetworkListResult>("browser_network", {
            tabId,
            action: "list"
          });
          expect(list4.parsed?.requests.some((r) => r.status === 500)).toBe(true);

          // T2.1: get_body without requestId -> ERR_INVALID_PARAMS
          const noReqId = await mcp.callTool("browser_network", {
            tabId,
            action: "get_body"
          });
          expect(noReqId.isError).toBe(true);
          expect(noReqId.text).toContain("ERR_INVALID_PARAMS");

          // T2.2: get_body with unknown requestId -> ERR_NOT_FOUND
          const badReqId = await mcp.callTool("browser_network", {
            tabId,
            action: "get_body",
            requestId: "req-does-not-exist-999"
          });
          expect(badReqId.isError).toBe(true);
          expect(badReqId.text).toContain("ERR_NOT_FOUND");

          // T2.3: Invalid action -> ERR_INVALID_PARAMS
          const badAction = await mcp.callTool("browser_network", {
            tabId,
            action: "clear_all"
          });
          expect(badAction.isError).toBe(true);
          expect(badAction.text).toContain("ERR_INVALID_PARAMS");
        } finally {
          await page.close().catch(() => {});
        }
      });
    }, 45_000);
  }
);
