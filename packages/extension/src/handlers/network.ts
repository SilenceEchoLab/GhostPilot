import type { NetworkMonitor } from "../network-monitor";
import { redactResponseBody, redactUrl } from "../perception/sanitizer";
import {
  ExtensionError,
  type NativeDataPlaneConfig,
  type NetworkArgs,
  type NetworkGetBodyResult,
  type NetworkListResult,
} from "../types/protocol";

export async function handleNetwork(
  tabId: number,
  args: NetworkArgs,
  monitor: NetworkMonitor,
  _dataplane: NativeDataPlaneConfig | null,
): Promise<NetworkListResult | NetworkGetBodyResult> {
  if (!args || (args.action !== "list" && args.action !== "get_body")) {
    throw new ExtensionError(
      "ERR_INVALID_PARAMS",
      `Unknown network action: ${String((args as { action?: unknown })?.action)}`,
    );
  }

  const shouldRedact = args.redact !== false;

  if (args.action === "list") {
    await monitor.enableForTab(tabId);
    let entries = monitor.getEntries(tabId);

    if (args.urlPattern && args.urlPattern.trim().length > 0) {
      const pattern = args.urlPattern.trim();
      let matcher: (url: string) => boolean;
      if (pattern.startsWith("/") && pattern.endsWith("/") && pattern.length > 2) {
        try {
          const re = new RegExp(pattern.slice(1, -1), "i");
          matcher = (u) => re.test(u);
        } catch {
          const lower = pattern.toLowerCase();
          matcher = (u) => u.toLowerCase().includes(lower);
        }
      } else {
        const lower = pattern.toLowerCase();
        matcher = (u) => u.toLowerCase().includes(lower);
      }
      entries = entries.filter((e) => matcher(e.url));
    }

    return {
      requests: entries.map((e) => ({
        requestId: e.requestId,
        method: e.method,
        url: shouldRedact ? redactUrl(e.url) : e.url,
        status: e.status,
        durationMs: e.durationMs,
      })),
    };
  }

  // get_body
  if (!args.requestId) {
    throw new ExtensionError(
      "ERR_INVALID_PARAMS",
      "browser_network get_body requires requestId",
    );
  }

  const { body, base64Encoded } = await monitor.getResponseBody(tabId, args.requestId);
  if (shouldRedact) {
    const { body: safeBody, redacted } = redactResponseBody(body, base64Encoded);
    return {
      body: safeBody,
      base64Encoded,
      ...(redacted ? { redacted: true } : {}),
    };
  }
  return { body, base64Encoded };
}
