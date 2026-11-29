import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { resolveE2EMode } from "../../src/config.ts";
import { IpcRelayServer } from "../../src/native-codec.ts";
import type { TabsResult } from "../../src/native-codec.ts";
import {
  EXPECTED_EXTENSION_ID,
  getKeepaliveAlarms,
  isExtensionDebuggerAttached,
  sendNativeReq,
  withLiveExtensionBridge,
  withLiveExtensionManualRelay
} from "./_extension-harness.ts";

interface SwAlarmsGlobal {
  chrome: {
    alarms: {
      create(
        name: string,
        alarmInfo: { delayInMinutes?: number; periodInMinutes?: number }
      ): Promise<void>;
    };
  };
}

describe.skipIf(resolveE2EMode() === "selfcheck")(
  "F7 — MV3 Service Worker Triple Keepalive (Live Chromium + Extension)",
  () => {
    it("verifies deterministic extensionId, automatic Native Port connection, 1-min alarm, ping/pong, and lazy reconnect", async () => {
      await withLiveExtensionBridge(async ({ session, conn, serviceWorker }) => {
        // T1.1: Deterministic Extension ID matches manifest RSA key
        expect(session.extensionId).toBe(EXPECTED_EXTENSION_ID);

        // T1.2: 1-minute chrome.alarms keepalive registered on SW boot
        const alarms = await getKeepaliveAlarms(serviceWorker);
        const keepaliveAlarm = alarms.find((a) => a.name === "wb-keepalive");
        expect(keepaliveAlarm).toBeDefined();
        expect(keepaliveAlarm?.periodInMinutes).toBe(1);

        // T1.3: SW immediately replies pong when bridge sends ping
        const pongPromise = conn.waitForFrame((f) => f.type === "pong", 3_000);
        await conn.send({ type: "ping" });
        const pong = await pongPromise;
        expect(pong).toEqual({ type: "pong" });

        // T1.4: SW silently accepts incoming pong without disconnecting or erroring
        await conn.send({ type: "pong" });
        const tabsRes = await sendNativeReq<TabsResult>(conn, "tabs", {
          payload: { action: "list" }
        });
        expect(tabsRes.ok).toBe(true);

        // T1.5: SW emits periodic 15s keepalive ping while Native Port is connected
        const swPing = await conn.waitForFrame((f) => f.type === "ping", 18_000);
        expect(swPing).toEqual({ type: "ping" });
      });
    }, 30_000);

    it("handles missing relay on boot gracefully and lazy-reconnects when alarm fires", async () => {
      await withLiveExtensionManualRelay(async ({ ipcPath, serviceWorker }) => {
        // Initially no IPC relay is listening -> native host exits, port disconnects cleanly
        await delay(400);

        // Start IPC relay now, then trigger the keepalive alarm listener in SW to verify lazy reconnect
        const relay = await IpcRelayServer.listen(ipcPath);
        try {
          const reconnectedPromise = relay.waitForConnection(8_000);
          await serviceWorker.evaluate(async () => {
            const api = (globalThis as unknown as SwAlarmsGlobal).chrome;
            await api.alarms.create("wb-keepalive", { delayInMinutes: 0.01, periodInMinutes: 1 });
          });
          const conn = await reconnectedPromise;
          try {
            const res = await sendNativeReq<TabsResult>(conn, "tabs", {
              payload: { action: "list" }
            });
            expect(res.ok).toBe(true);
            expect(Array.isArray(res.payload?.tabs)).toBe(true);
          } finally {
            await conn.close().catch(() => {});
          }
        } finally {
          await relay.close().catch(() => {});
        }
      });
    }, 25_000);

    it("detaches active CDP sessions automatically when Native Port disconnects", async () => {
      await withLiveExtensionManualRelay(async ({ ipcPath, session, serviceWorker }) => {
        const relay = await IpcRelayServer.listen(ipcPath);
        try {
          await serviceWorker.evaluate(async () => {
            const api = (globalThis as unknown as SwAlarmsGlobal).chrome;
            await api.alarms.create("wb-keepalive", { delayInMinutes: 0.01, periodInMinutes: 1 });
          });
          const conn = await relay.waitForConnection(8_000);
          const page = await session.openPage("data:text/html,<title>DetachTest</title><button>Hi</button>");
          try {
            const tabsRes = await sendNativeReq<TabsResult>(conn, "tabs", {
              payload: { action: "list" }
            });
            const dataTab = tabsRes.payload?.tabs?.find((t) => t.title === "DetachTest");
            expect(dataTab).toBeDefined();

            const snap = await sendNativeReq(conn, "snapshot", {
              tabId: dataTab!.tabId,
              payload: { tabId: dataTab!.tabId }
            });
            expect(snap.ok).toBe(true);

            // Disconnect relay -> port.onDisconnect -> detachAll()
            await conn.close();
            await relay.close();

            const deadline = Date.now() + 4_000;
            let stillAttached = true;
            while (Date.now() < deadline) {
              stillAttached = await isExtensionDebuggerAttached(
                serviceWorker,
                dataTab!.tabId
              );
              if (!stillAttached) {
                break;
              }
              await delay(100);
            }
            expect(stillAttached).toBe(false);
          } finally {
            await page.close().catch(() => {});
          }
        } finally {
          await relay.close().catch(() => {});
        }
      });
    }, 25_000);
  }
);
