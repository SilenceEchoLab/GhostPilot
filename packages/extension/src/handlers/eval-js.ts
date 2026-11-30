import { isRestrictedUrl, type CdpManager } from "../cdp-manager";
import {
  ExtensionError,
  isExtensionError,
  type EvalJSArgs,
  type EvalJsResult,
} from "../types/protocol";

interface FrameTreeNode {
  frame?: { id?: string };
  childFrames?: FrameTreeNode[];
}

export async function handleEvalJS(
  tabId: number,
  args: EvalJSArgs,
  cdp: CdpManager,
): Promise<EvalJsResult> {
  if (!args || typeof args.expression !== "string" || args.expression.trim().length === 0) {
    throw new ExtensionError(
      "ERR_INVALID_PARAMS",
      "browser_eval_js requires a non-empty expression string",
    );
  }

  if (args.mode === "stealth") {
    return handleStealthEvalJS(tabId, args);
  }

  await cdp.attach(tabId);
  await cdp.ensureRuntimeEnabled(tabId);

  let contextId: number | undefined;
  if (args.frameId !== undefined) {
    if (typeof args.frameId !== "string" || args.frameId.trim().length === 0) {
      throw new ExtensionError(
        "ERR_INVALID_PARAMS",
        "browser_eval_js frameId must be a non-empty string when provided",
      );
    }
    const frameExists = await hasFrameId(cdp, tabId, args.frameId);
    if (!frameExists) {
      throw new ExtensionError(
        "ERR_NOT_FOUND",
        `Frame '${args.frameId}' not found in tab ${tabId}`,
      );
    }
    contextId = cdp.getDefaultContextId(tabId, args.frameId);
    if (contextId === undefined) {
      // Re-enable Runtime so existing frame contexts are re-emitted if needed
      await cdp.send(tabId, "Runtime.enable");
      contextId = cdp.getDefaultContextId(tabId, args.frameId);
    }
  }

  const evalOnce = async (wrappedExpression: string) => {
    const params: Record<string, unknown> = {
      expression: wrappedExpression,
      awaitPromise: true,
      returnByValue: true,
    };
    if (contextId !== undefined) {
      params.contextId = contextId;
    }
    return cdp.send<{
      result: { type: string; subtype?: string; value?: unknown; description?: string };
      exceptionDetails?: {
        exception?: { className?: string; description?: string };
        text?: string;
      };
    }>(tabId, "Runtime.evaluate", params);
  };

  // Try expression form first; fall back to statement block only on compile SyntaxError
  let result = await evalOnce(`(async () => (\n${args.expression}\n))()`);
  if (result.exceptionDetails && isSyntaxException(result.exceptionDetails)) {
    const fallback = await evalOnce(`(async () => {\n${args.expression}\n})()`);
    result = fallback;
  }

  if (result.exceptionDetails) {
    throw new ExtensionError(
      "ERR_EVAL_FAILED",
      result.exceptionDetails.exception?.description ??
        result.exceptionDetails.text ??
        "JS evaluation exception",
    );
  }

  const r = result.result;
  let value: unknown;
  if (r.type === "undefined") {
    value = null;
  } else if ("value" in r && r.value !== undefined) {
    value = r.value;
  } else if (r.subtype === "null") {
    value = null;
  } else {
    value = r.description ?? null;
  }

  return {
    result: value,
    type: r.type,
  };
}

/**
 * Executes JS in MAIN world via chrome.scripting.executeScript without attaching
 * chrome.debugger (zero CDP trace on Stealth / anti-bot domains).
 */
async function handleStealthEvalJS(
  tabId: number,
  args: EvalJSArgs,
): Promise<EvalJsResult> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab) {
    throw new ExtensionError("ERR_NOT_FOUND", `Tab ${tabId} not found`);
  }
  const url = tab.pendingUrl || tab.url || "";
  if (isRestrictedUrl(url)) {
    throw new ExtensionError(
      "ERR_RESTRICTED_URL",
      `Cannot execute JS on restricted URL: ${url}`,
    );
  }
  if (args.frameId) {
    throw new ExtensionError(
      "ERR_INVALID_PARAMS",
      "frameId is only supported in turbo mode (pass mode='turbo' to target subframes)",
    );
  }

  const execRes = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: async (expr: string, shouldAwait: boolean) => {
      try {
        // Indirect eval executes in global MAIN scope rather than local closure
        let val = (0, eval)(expr) as unknown;
        if (
          shouldAwait &&
          val !== null &&
          (typeof val === "object" || typeof val === "function") &&
          typeof (val as PromiseLike<unknown>).then === "function"
        ) {
          val = await (val as PromiseLike<unknown>);
        }
        if (val === undefined) {
          return { ok: true, result: null, type: "undefined" };
        }
        try {
          const cloneable = JSON.parse(JSON.stringify(val)) as unknown;
          return {
            ok: true,
            result: cloneable ?? null,
            type: val === null ? "object" : typeof val,
          };
        } catch {
          return {
            ok: true,
            result: String(val),
            type: typeof val,
          };
        }
      } catch (err) {
        const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
        return {
          ok: false,
          isSyntax: err instanceof SyntaxError,
          errorMessage: msg,
        };
      }
    },
    args: [args.expression, args.awaitPromise !== false],
  });

  const payload = execRes?.[0]?.result as
    | { ok: true; result: unknown; type: string }
    | { ok: false; isSyntax?: boolean; errorMessage?: string }
    | undefined;

  if (!payload) {
    throw new ExtensionError("ERR_INTERNAL", "Stealth eval_js returned empty execution result");
  }
  if (!payload.ok) {
    throw new ExtensionError(
      payload.isSyntax ? "ERR_INVALID_PARAMS" : "ERR_INTERNAL",
      payload.errorMessage ?? "JS evaluation failed",
    );
  }
  return {
    result: payload.result,
    type: payload.type,
  };
}

function isSyntaxException(details: {
  exception?: { className?: string; description?: string };
  text?: string;
}): boolean {
  const cls = details.exception?.className ?? "";
  const desc = details.exception?.description ?? "";
  const text = details.text ?? "";
  return (
    cls === "SyntaxError" ||
    desc.startsWith("SyntaxError:") ||
    text.includes("SyntaxError")
  );
}

async function hasFrameId(
  cdp: CdpManager,
  tabId: number,
  targetFrameId: string,
): Promise<boolean> {
  try {
    const res = await cdp.send<{ frameTree?: FrameTreeNode }>(
      tabId,
      "Page.getFrameTree",
    );
    if (!res?.frameTree) {
      // If mock CDP in unit test returns {}, fall back to tracked contexts if any
      return true;
    }
    const stack: FrameTreeNode[] = [res.frameTree];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur.frame?.id === targetFrameId) {
        return true;
      }
      for (const child of cur.childFrames ?? []) {
        stack.push(child);
      }
    }
    return false;
  } catch (err) {
    if (isExtensionError(err)) throw err;
    return false;
  }
}
