# WorkBuddy Browser Automation Toolset — E2E Test Suite (`tests/e2e`)

Opaque-box end-to-end test infrastructure for the WorkBuddy Browser Automation Toolset (`wb-bridge` + WorkBuddy Chrome MV3 extension + 7 Phase-1 MCP tools).

## Prerequisites

- **Node.js**: `v24.13.0+` (used for both Vitest and direct `.ts` execution of `src/selfcheck-server.ts`)
- **Playwright Chromium Cache**: Local `chromium-1228` installation (e.g. `%LOCALAPPDATA%\ms-playwright\chromium-1228\chrome-win64\chrome.exe` on Windows). Set `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` when installing dependencies so Playwright does not download a redundant browser revision.

Install dependencies without downloading browsers:

```powershell
Set-Location d:\WorkSpace\CoffeeTalk\gemini-bot\tests\e2e
$env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = "1"
npm install --no-audit --no-fund
```

## Environment Variables

- `WB_E2E_MODE=auto|live|selfcheck` (default: `auto`):
  - `auto`: selects `live` when **both** the `wb-bridge` binary and the unpacked extension `dist/manifest.json` exist on disk; otherwise falls back to `selfcheck`.
  - `live`: requires **both** real artifacts to exist and throws immediately if either is missing (never downgrades to `selfcheck`).
  - `selfcheck`: exercises the harness drivers, codecs, HTTP Data Plane client, fixture servers, Chromium launcher, and loopback `selfcheck-server.ts`. Never fakes `live` mode product results.
- `WB_BRIDGE_BIN`: optional explicit path to `wb-bridge.exe` (or `wb-bridge` on POSIX).
- `WB_EXT_DIST`: optional explicit path to the unpacked extension `dist/` directory containing `manifest.json`.
- `WB_CHROMIUM_BIN`: optional explicit path to the Chromium executable (`chrome.exe`).

## Commands

```powershell
# Typecheck all TypeScript sources and tests
npm run typecheck

# Run the E2E-M1 infrastructure & driver self-check suite
npm run test:selfcheck

# Run all registered E2E tests (auto mode)
npm test

# Force live mode against built packages/bridge and packages/extension artifacts
$env:WB_E2E_MODE = "live"
npm test
```

## Directory Layout

- `src/config.ts`: mode selection, artifact discovery, and Chromium executable resolution.
- `src/mcp-client.ts`: opaque-box MCP stdio JSON-RPC 2.0 client with strict stdout framing checks and separate stderr capture.
- `src/native-codec.ts`: 4-byte LE uint32 Native Messaging codec, IPC server/client (Named Pipe / UDS), `MockNativeExtension`, and Phase-1 wire types.
- `src/dataplane-client.ts`: HTTP Data Plane client (`DataPlaneClient`) and loopback receiver (`MockDataPlaneServer`).
- `src/fixture-server.ts`: dual-origin (`127.0.0.1:0` primary + secondary) HTTP server for HTML fixtures and `/api/*` test endpoints.
- `src/browser-harness.ts`: Playwright `chromium-1228` persistent context harness (`--headless=new` + MV3 extension support) and Windows HKCU Native Messaging backup/restore helper.
- `src/selfcheck-server.ts`: standalone Node 24 loopback MCP stdio server (`wb-e2e-selfcheck`) with fault-injection flags (`--corrupt-stdout`, `--hang-ping`).
- `fixtures/`: self-contained HTML test pages (`index.html`, `dynamic.html`, `iframe-host.html`, `iframe-child.html`, `upload.html`, `network.html`, `handover.html`, `som-large.html`).
- `tests/`: Vitest E2E test suites (`harness.selfcheck.test.ts` and Tier 1-4 test suites).
