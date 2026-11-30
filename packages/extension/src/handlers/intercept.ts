/**
 * Dynamic Network Request Interception Handler (`browser_intercept`) — manages
 * declarativeNetRequest dynamic rules (block, redirect, modifyHeaders, allow).
 */
import { ExtensionError, type InterceptArgs } from "../types/protocol";
import { requireApi, requireNumber, runChromeCall } from "./api-helpers";

const DEFAULT_RESOURCE_TYPES = [
  "main_frame",
  "sub_frame",
  "stylesheet",
  "script",
  "image",
  "font",
  "object",
  "xmlhttprequest",
  "ping",
  "media",
  "websocket",
  "other",
] as unknown as chrome.declarativeNetRequest.ResourceType[];

function buildHeaders(
  headers: Record<string, string>,
): chrome.declarativeNetRequest.ModifyHeaderInfo[] {
  return Object.entries(headers).map(([header, value]) => ({
    header,
    operation: "set" as chrome.declarativeNetRequest.HeaderOperation,
    value,
  }));
}

export async function handleIntercept(args: InterceptArgs): Promise<unknown> {
  const api = requireApi(chrome.declarativeNetRequest, "chrome.declarativeNetRequest");

  switch (args?.action) {
    case "list": {
      const rules = await runChromeCall("declarativeNetRequest.getDynamicRules", () =>
        api.getDynamicRules(),
      );
      return { rules, count: rules.length };
    }
    case "add_rule": {
      if (!args.urlFilter && !args.regexFilter) {
        throw new ExtensionError(
          "ERR_INVALID_PARAMS",
          "browser_intercept add_rule requires urlFilter or regexFilter",
        );
      }
      const existing = await api.getDynamicRules();
      const nextId =
        typeof args.ruleId === "number" && args.ruleId > 0
          ? Math.round(args.ruleId)
          : Math.max(1, ...existing.map((r) => r.id)) + 1;

      const ruleActionType = args.ruleAction ?? "block";
      const action: chrome.declarativeNetRequest.RuleAction = {
        type: ruleActionType as chrome.declarativeNetRequest.RuleActionType,
      };
      if (ruleActionType === "redirect") {
        if (!args.redirectUrl) {
          throw new ExtensionError(
            "ERR_INVALID_PARAMS",
            "browser_intercept add_rule with ruleAction='redirect' requires redirectUrl",
          );
        }
        action.redirect = { url: args.redirectUrl };
      } else if (ruleActionType === "modifyHeaders") {
        if (args.requestHeaders && Object.keys(args.requestHeaders).length > 0) {
          action.requestHeaders = buildHeaders(args.requestHeaders);
        }
        if (args.responseHeaders && Object.keys(args.responseHeaders).length > 0) {
          action.responseHeaders = buildHeaders(args.responseHeaders);
        }
        if (!action.requestHeaders && !action.responseHeaders) {
          throw new ExtensionError(
            "ERR_INVALID_PARAMS",
            "modifyHeaders requires requestHeaders or responseHeaders",
          );
        }
      }

      const rule: chrome.declarativeNetRequest.Rule = {
        id: nextId,
        priority: typeof args.priority === "number" ? args.priority : 1,
        action,
        condition: {
          ...(args.urlFilter ? { urlFilter: args.urlFilter } : {}),
          ...(args.regexFilter ? { regexFilter: args.regexFilter } : {}),
          resourceTypes:
            Array.isArray(args.resourceTypes) && args.resourceTypes.length > 0
              ? (args.resourceTypes as chrome.declarativeNetRequest.ResourceType[])
              : DEFAULT_RESOURCE_TYPES,
        },
      };

      await runChromeCall("declarativeNetRequest.updateDynamicRules", () =>
        api.updateDynamicRules({ removeRuleIds: [nextId], addRules: [rule] }),
      );
      return { rule, ok: true };
    }
    case "remove_rule": {
      const ruleId = requireNumber(args.ruleId, "ruleId", "browser_intercept remove_rule");
      await runChromeCall("declarativeNetRequest.updateDynamicRules", () =>
        api.updateDynamicRules({ removeRuleIds: [ruleId] }),
      );
      return { ok: true };
    }
    case "clear": {
      const existing = await api.getDynamicRules();
      const removeRuleIds = existing.map((r) => r.id);
      if (removeRuleIds.length > 0) {
        await runChromeCall("declarativeNetRequest.updateDynamicRules", () =>
          api.updateDynamicRules({ removeRuleIds }),
        );
      }
      return { cleared: removeRuleIds.length, ok: true };
    }
    default:
      throw new ExtensionError(
        "ERR_INVALID_PARAMS",
        `Unknown intercept action: ${String((args as { action?: unknown })?.action)}`,
      );
  }
}
