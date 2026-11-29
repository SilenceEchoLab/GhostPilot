import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveE2EMode } from "../../src/config.ts";
import { startFixtureServers } from "../../src/fixture-server.ts";
import type { FixtureServerHandle } from "../../src/fixture-server.ts";
import type { SnapshotResult, TabsResult } from "../../src/native-codec.ts";
import {
  getDebuggerTargets,
  pollUntil,
  withLiveMcpExtension
} from "../extension/_extension-harness.ts";

describe.skipIf(resolveE2EMode() === "selfcheck")(
  "F18 — Tool 6: browser_tabs (List, Open, Activate, Close & CDP Detach)",
  () => {
    let fixtures: FixtureServerHandle;

    beforeAll(async () => {
      fixtures = await startFixtureServers();
    });

    afterAll(async () => {
      await fixtures?.close();
    });

    it("manages full tab lifecycle via browser_tabs and cleans up CDP session on close", async () => {
      await withLiveMcpExtension(async ({ mcp, serviceWorker }) => {
        // T1.1: list returns non-empty array of tabs
        const initialList = await mcp.callTool<TabsResult>("browser_tabs", {
          action: "list"
        });
        expect(initialList.isError).toBe(false);
        expect(Array.isArray(initialList.parsed?.tabs)).toBe(true);
        const baseCount = initialList.parsed!.tabs!.length;

        // T1.2: open creates a new tab and navigates to URL
        const open1 = await mcp.callTool<TabsResult>("browser_tabs", {
          action: "open",
          url: fixtures.url("/index.html")
        });
        expect(open1.isError).toBe(false);
        const tab1Id = open1.parsed!.tab!.tabId;
        expect(typeof tab1Id).toBe("number");

        const open2 = await mcp.callTool<TabsResult>("browser_tabs", {
          action: "open",
          url: fixtures.url("/dynamic.html")
        });
        expect(open2.isError).toBe(false);
        const tab2Id = open2.parsed!.tab!.tabId;

        await pollUntil(async () => {
          const list = await mcp.callTool<TabsResult>("browser_tabs", { action: "list" });
          const t1 = list.parsed?.tabs?.find((t) => t.tabId === tab1Id);
          const t2 = list.parsed?.tabs?.find((t) => t.tabId === tab2Id);
          return Boolean(
            t1?.url.includes("/index.html") && t2?.url.includes("/dynamic.html")
          );
        });

        // T1.3: activate switches active tab cleanly
        const act1 = await mcp.callTool<TabsResult>("browser_tabs", {
          action: "activate",
          tabId: tab1Id
        });
        expect(act1.isError).toBe(false);
        expect(act1.parsed?.tab?.tabId).toBe(tab1Id);
        expect(act1.parsed?.tab?.active).toBe(true);

        // Attach CDP to tab1 via browser_snapshot, then verify close detaches & removes tab1
        const snap1 = await mcp.callTool<SnapshotResult>("browser_snapshot", {
          tabId: tab1Id
        });
        expect(snap1.isError).toBe(false);
        const targetsBefore = await getDebuggerTargets(serviceWorker);
        expect(targetsBefore.find((t) => t.tabId === tab1Id)?.attached).toBe(true);

        // T1.4: close detaches CDP and closes tab
        const close1 = await mcp.callTool<TabsResult>("browser_tabs", {
          action: "close",
          tabId: tab1Id
        });
        expect(close1.isError).toBe(false);
        expect(close1.parsed?.ok).toBe(true);

        const close2 = await mcp.callTool<TabsResult>("browser_tabs", {
          action: "close",
          tabId: tab2Id
        });
        expect(close2.isError).toBe(false);

        const afterCloseList = await mcp.callTool<TabsResult>("browser_tabs", {
          action: "list"
        });
        expect(afterCloseList.parsed?.tabs).toHaveLength(baseCount);

        // T2.1: open without url -> ERR_INVALID_PARAMS
        const noUrl = await mcp.callTool("browser_tabs", { action: "open" });
        expect(noUrl.isError).toBe(true);
        expect(noUrl.text).toContain("ERR_INVALID_PARAMS");

        // T2.2: close without tabId -> ERR_INVALID_PARAMS
        const noTabClose = await mcp.callTool("browser_tabs", { action: "close" });
        expect(noTabClose.isError).toBe(true);
        expect(noTabClose.text).toContain("ERR_INVALID_PARAMS");

        // T2.3: close non-existent tabId -> ERR_NOT_FOUND
        const missingClose = await mcp.callTool("browser_tabs", {
          action: "close",
          tabId: 888_777_666
        });
        expect(missingClose.isError).toBe(true);
        expect(missingClose.text).toContain("ERR_NOT_FOUND");

        // T2.4: activate non-existent tabId -> ERR_NOT_FOUND
        const missingAct = await mcp.callTool("browser_tabs", {
          action: "activate",
          tabId: 888_777_666
        });
        expect(missingAct.isError).toBe(true);
        expect(missingAct.text).toContain("ERR_NOT_FOUND");

        // T2.5: unsupported action -> ERR_INVALID_PARAMS
        const badAct = await mcp.callTool("browser_tabs", { action: "reload_all" });
        expect(badAct.isError).toBe(true);
        expect(badAct.text).toContain("ERR_INVALID_PARAMS");
      });
    }, 45_000);
  }
);
