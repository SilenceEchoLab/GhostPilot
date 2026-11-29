import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveE2EMode } from "../../src/config.ts";
import { startFixtureServers } from "../../src/fixture-server.ts";
import type { FixtureServerHandle } from "../../src/fixture-server.ts";
import type { EvalJSResult, SnapshotResult } from "../../src/native-codec.ts";
import {
  findMcpTabIdByUrl,
  withLiveMcpExtension
} from "../extension/_extension-harness.ts";

describe.skipIf(resolveE2EMode() === "selfcheck")(
  "F15 — Tool 3: browser_eval_js (Main Frame, Cross-Origin Frame, Async & Falsy Values)",
  () => {
    let fixtures: FixtureServerHandle;

    beforeAll(async () => {
      fixtures = await startFixtureServers();
    });

    afterAll(async () => {
      await fixtures?.close();
    });

    it("evaluates sync/async JS, preserves falsy values, targets same-origin & cross-origin frameIds, and maps JS errors", async () => {
      await withLiveMcpExtension(async ({ mcp, session }) => {
        const page = await session.openPage(fixtures.url("/iframe-host.html"));
        try {
          const tabId = await findMcpTabIdByUrl(mcp, "/iframe-host.html");

          // T1.1: Evaluates main-world globals in host frame
          const hostRes = await mcp.callTool<EvalJSResult>("browser_eval_js", {
            tabId,
            expression: "window.__HOST_VALUE__"
          });
          expect(hostRes.isError).toBe(false);
          expect(hostRes.parsed).toEqual({ result: "host-frame-ok", type: "string" });

          // T1.2: Supports top-level await & fetch JSON roundtrip
          const asyncRes = await mcp.callTool<EvalJSResult>("browser_eval_js", {
            tabId,
            expression: "(await (await fetch('/api/json?eval=async')).json()).query.eval"
          });
          expect(asyncRes.isError).toBe(false);
          expect(asyncRes.parsed).toEqual({ result: "async", type: "string" });

          // T1.3: Preserves falsy primitives (false, 0, "", null) accurately
          for (const [expr, expectedVal, expectedType] of [
            ["false", false, "boolean"],
            ["0", 0, "number"],
            ["''", "", "string"],
            ["null", null, "object"]
          ] as const) {
            const r = await mcp.callTool<EvalJSResult>("browser_eval_js", {
              tabId,
              expression: expr
            });
            expect(r.isError).toBe(false);
            expect(r.parsed).toEqual({ result: expectedVal, type: expectedType });
          }

          // T1.4: Multi-statement block with explicit return
          const stmtRes = await mcp.callTool<EvalJSResult>("browser_eval_js", {
            tabId,
            expression: "const xs = [2, 4, 6]; return xs.reduce((a, b) => a + b, 0);"
          });
          expect(stmtRes.isError).toBe(false);
          expect(stmtRes.parsed).toEqual({ result: 12, type: "number" });

          // T1.5: Evaluates inside both same-origin AND cross-origin child iframes by frameId
          const snap = await mcp.callTool<SnapshotResult>("browser_snapshot", { tabId });
          const childBtns = (snap.parsed?.elementMap ?? []).filter(
            (el) => el.role === "button" && el.name === "Child Action" && el.frameId
          );
          expect(childBtns.length).toBe(2);

          const childValues: string[] = [];
          for (const btn of childBtns) {
            const r = await mcp.callTool<EvalJSResult>("browser_eval_js", {
              tabId,
              frameId: btn.frameId,
              expression: "window.__CHILD_VALUE__"
            });
            expect(r.isError).toBe(false);
            childValues.push(String(r.parsed?.result));
          }
          expect(childValues.sort()).toEqual([
            "child-frame-ok:cross",
            "child-frame-ok:same"
          ]);

          // T2.1: Thrown exception returns isError=true (ERR_EVAL_FAILED)
          const thrown = await mcp.callTool("browser_eval_js", {
            tabId,
            expression: "(() => { throw new Error('custom-eval-boom'); })()"
          });
          expect(thrown.isError).toBe(true);
          expect(thrown.text).toContain("ERR_EVAL_FAILED");
          expect(thrown.text).toContain("custom-eval-boom");

          // T2.2: Rejected async promise returns isError=true (ERR_EVAL_FAILED)
          const rejected = await mcp.callTool("browser_eval_js", {
            tabId,
            expression: "await Promise.reject(new Error('rejected-async'))"
          });
          expect(rejected.isError).toBe(true);
          expect(rejected.text).toContain("ERR_EVAL_FAILED");

          // T2.3: Invalid JS syntax returns isError=true (ERR_EVAL_FAILED)
          const syntaxErr = await mcp.callTool("browser_eval_js", {
            tabId,
            expression: "function ((( broken"
          });
          expect(syntaxErr.isError).toBe(true);
          expect(syntaxErr.text).toContain("ERR_EVAL_FAILED");

          // T2.4: Non-existent frameId returns ERR_NOT_FOUND (never silently runs in main frame)
          const missingFrame = await mcp.callTool("browser_eval_js", {
            tabId,
            frameId: "NONEXISTENT_FRAME_ID_999",
            expression: "window.__HOST_VALUE__"
          });
          expect(missingFrame.isError).toBe(true);
          expect(missingFrame.text).toContain("ERR_NOT_FOUND");

          // T2.5: Empty expression rejected with ERR_INVALID_PARAMS
          const emptyExpr = await mcp.callTool("browser_eval_js", {
            tabId,
            expression: "   "
          });
          expect(emptyExpr.isError).toBe(true);
          expect(emptyExpr.text).toContain("ERR_INVALID_PARAMS");
        } finally {
          await page.close().catch(() => {});
        }
      });
    }, 45_000);
  }
);
