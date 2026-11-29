import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveE2EMode } from "../src/config.ts";
import { startFixtureServers } from "../src/fixture-server.ts";
import type { FixtureServerHandle } from "../src/fixture-server.ts";
import type {
  EvalJSResult,
  InteractResult,
  NetworkListResult,
  SnapshotResult,
  TabsResult
} from "../src/native-codec.ts";
import {
  detachDebuggerTarget,
  findElementIdByText,
  findMcpTabIdByUrl,
  pollUntil,
  withLiveMcpExtension
} from "./extension/_extension-harness.ts";

describe.skipIf(resolveE2EMode() === "selfcheck")(
  "Tier 3 — Pairwise Feature & Tool Combinations (Live Stack)",
  () => {
    let fixtures: FixtureServerHandle;

    beforeAll(async () => {
      fixtures = await startFixtureServers();
    });

    afterAll(async () => {
      await fixtures?.close();
    });

    it("executes cross-feature pairwise workflows across tabs, modifiers, navigations, concurrency, and CDP recovery", async () => {
      await withLiveMcpExtension(async ({ mcp, session, serviceWorker }) => {
        // Pair 1: browser_tabs(open) + browser_snapshot + point-based browser_interact + browser_eval_js
        const openRes = await mcp.callTool<TabsResult>("browser_tabs", {
          action: "open",
          url: fixtures.url("/index.html")
        });
        expect(openRes.isError).toBe(false);
        const tabA = openRes.parsed!.tab!.tabId;
        await pollUntil(async () => {
          const list = await mcp.callTool<TabsResult>("browser_tabs", { action: "list" });
          const t = list.parsed?.tabs?.find((item) => item.tabId === tabA);
          return Boolean(t?.url.includes("/index.html") && t.title === "WorkBuddy E2E Portal");
        });

        const snapA = await mcp.callTool<SnapshotResult>("browser_snapshot", { tabId: tabA });
        const incEl = snapA.parsed!.elementMap!.find((e) => e.name === "Increment Counter")!;
        const centerPoint = {
          x: incEl.box!.x + incEl.box!.width / 2,
          y: incEl.box!.y + incEl.box!.height / 2
        };

        // Click via explicit viewport coordinates + Shift modifier
        const pointClick = await mcp.callTool<InteractResult>("browser_interact", {
          tabId: tabA,
          op: "click",
          point: centerPoint,
          modifiers: ["Shift"]
        });
        expect(pointClick.isError).toBe(false);

        const countCheck = await mcp.callTool<EvalJSResult>("browser_eval_js", {
          tabId: tabA,
          expression: "Number(document.getElementById('click-count').textContent)"
        });
        expect(countCheck.parsed?.result).toBe(1);

        // Pair 2: Link click full-page navigation -> Action Diff urlChanged -> fresh snapshot element IDs
        const navLinkId = findElementIdByText(snapA.parsed!, "Go to Dynamic Page");
        const navClick = await mcp.callTool<InteractResult>("browser_interact", {
          tabId: tabA,
          op: "click",
          elementId: navLinkId
        });
        expect(navClick.isError).toBe(false);
        await pollUntil(async () => {
          const list = await mcp.callTool<TabsResult>("browser_tabs", { action: "list" });
          return Boolean(
            list.parsed?.tabs?.find((t) => t.tabId === tabA)?.url.includes("/dynamic.html")
          );
        });

        const snapAfterNav = await mcp.callTool<SnapshotResult>("browser_snapshot", {
          tabId: tabA
        });
        expect(snapAfterNav.parsed?.title).toBe("WorkBuddy E2E Dynamic Mutations");
        expect(snapAfterNav.parsed?.elements).toContain('button "Slow Fetch (150ms)"');

        // Pair 3: Concurrent multi-tab operations (tabA on dynamic.html + tabB on network.html)
        const pageB = await session.openPage(fixtures.url("/network.html"));
        try {
          const tabB = await findMcpTabIdByUrl(mcp, "/network.html");
          const [conSnapA, conSnapB] = await Promise.all([
            mcp.callTool<SnapshotResult>("browser_snapshot", {
              tabId: tabA,
              includeScreenshot: true
            }),
            mcp.callTool<SnapshotResult>("browser_snapshot", {
              tabId: tabB,
              includeScreenshot: true,
              som: true
            })
          ]);
          expect(conSnapA.isError).toBe(false);
          expect(conSnapB.isError).toBe(false);
          expect(conSnapA.parsed?.title).toContain("Dynamic");
          expect(conSnapB.parsed?.title).toContain("Network");

          // Pair 4: External debugger detach mid-workflow -> seamless re-attach on next interact + network check
          await detachDebuggerTarget(serviceWorker, tabA);
          const reSnapA = await mcp.callTool<SnapshotResult>("browser_snapshot", {
            tabId: tabA
          });
          const slowFetchId = findElementIdByText(reSnapA.parsed!, "Slow Fetch (150ms)");
          const fetchInteract = await mcp.callTool<InteractResult>("browser_interact", {
            tabId: tabA,
            op: "click",
            elementId: slowFetchId
          });
          expect(fetchInteract.isError).toBe(false);
          expect(
            fetchInteract.parsed?.diff.network.some((n) => n.url.includes("/api/slow"))
          ).toBe(true);

          const netListA = await mcp.callTool<NetworkListResult>("browser_network", {
            tabId: tabA,
            action: "list"
          });
          expect(netListA.parsed?.requests.some((r) => r.url.includes("/api/slow"))).toBe(true);
        } finally {
          await pageB.close().catch(() => {});
          await mcp.callTool("browser_tabs", { action: "close", tabId: tabA }).catch(() => {});
        }
      });
    }, 45_000);
  }
);
