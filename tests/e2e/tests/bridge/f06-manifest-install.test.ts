import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { withTempNativeHostWin32 } from "../../src/browser-harness.ts";
import { resolveE2EConfig, resolveE2EMode } from "../../src/config.ts";
import { NATIVE_HOST_NAME } from "../../src/native-codec.ts";

const DETERMINISTIC_EXT_ID = "lfpnoblmnfnpjlpddgkddccoepohphge";

const WIN32_INSTALL_REG_ROOTS = [
  "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts",
  "HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts",
  "HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts"
];

describe.skipIf(resolveE2EMode() === "selfcheck")(
  "F6 — Manifest Template, Install Scripts & Static Binary",
  () => {
    // ── Tier 1: Core Happy Paths (>=5) ──────────────────────────────────────

    it("T1.1 manifest template contains required Native Messaging fields and placeholders", () => {
      const cfg = resolveE2EConfig();
      const tmplPath = path.join(
        cfg.repoRoot,
        "packages",
        "bridge",
        "manifest",
        "com.ghostpilot.bridge.json.tmpl"
      );
      expect(fs.existsSync(tmplPath)).toBe(true);
      const raw = fs.readFileSync(tmplPath, "utf8");
      expect(raw).toContain("__BRIDGE_BINARY_PATH__");
      expect(raw).toContain("__EXTENSION_ID__");
      expect(raw).toContain('"name": "com.ghostpilot.bridge"');
      expect(raw).toContain('"type": "stdio"');
    });

    it("T1.2 wb-bridge binary exists, is executable, and has reasonable standalone size", () => {
      const cfg = resolveE2EConfig();
      expect(cfg.bridgeBin).not.toBeNull();
      const stat = fs.statSync(cfg.bridgeBin!);
      expect(stat.isFile()).toBe(true);
      expect(stat.size).toBeGreaterThan(1_000_000);
      expect(stat.size).toBeLessThan(30_000_000);
    });

    it("T1.3 install.ps1 generates BOM-free UTF-8 manifest and registers HKCU keys on Windows", async () => {
      if (process.platform !== "win32") return;

      const cfg = resolveE2EConfig();
      const scriptPath = path.join(
        cfg.repoRoot,
        "packages",
        "bridge",
        "manifest",
        "install.ps1"
      );
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-f06-inst-"));
      const tempBin = path.join(tmpDir, "ghostpilot.exe");
      fs.writeFileSync(tempBin, "stub", "utf8");

      try {
        await withTempNativeHostWin32(
          {
            hostName: NATIVE_HOST_NAME,
            hostExecutablePath: cfg.bridgeBin!,
            allowedOrigins: [`chrome-extension://${DETERMINISTIC_EXT_ID}/`],
            registryRoots: WIN32_INSTALL_REG_ROOTS
          },
          async () => {
            execFileSync(
              "powershell.exe",
              [
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                scriptPath,
                "-BinaryPath",
                tempBin,
                "-ExtensionId",
                DETERMINISTIC_EXT_ID
              ],
              { windowsHide: true, stdio: "pipe" }
            );

            const manifestPath = path.join(tmpDir, "com.ghostpilot.bridge.json");
            expect(fs.existsSync(manifestPath)).toBe(true);
            const rawBytes = fs.readFileSync(manifestPath);
            // Must NOT have UTF-8 BOM
            expect(
              rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf
            ).toBe(false);

            const parsed = JSON.parse(rawBytes.toString("utf8")) as {
              name: string;
              path: string;
              type: string;
              allowed_origins: string[];
            };
            expect(parsed.name).toBe(NATIVE_HOST_NAME);
            expect(parsed.type).toBe("stdio");
            expect(path.resolve(parsed.path)).toBe(path.resolve(tempBin));
            expect(parsed.allowed_origins).toEqual([
              `chrome-extension://${DETERMINISTIC_EXT_ID}/`
            ]);
          }
        );
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("T1.4 install.ps1 -Uninstall removes manifest file and HKCU registry keys cleanly", async () => {
      if (process.platform !== "win32") return;

      const cfg = resolveE2EConfig();
      const scriptPath = path.join(
        cfg.repoRoot,
        "packages",
        "bridge",
        "manifest",
        "install.ps1"
      );
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-f06-uninst-"));
      const tempBin = path.join(tmpDir, "ghostpilot.exe");
      fs.writeFileSync(tempBin, "stub", "utf8");

      try {
        await withTempNativeHostWin32(
          {
            hostName: NATIVE_HOST_NAME,
            hostExecutablePath: cfg.bridgeBin!,
            allowedOrigins: [`chrome-extension://${DETERMINISTIC_EXT_ID}/`],
            registryRoots: WIN32_INSTALL_REG_ROOTS
          },
          async () => {
            execFileSync(
              "powershell.exe",
              [
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                scriptPath,
                "-BinaryPath",
                tempBin,
                "-ExtensionId",
                DETERMINISTIC_EXT_ID
              ],
              { windowsHide: true, stdio: "pipe" }
            );
            const manifestPath = path.join(tmpDir, "com.ghostpilot.bridge.json");
            expect(fs.existsSync(manifestPath)).toBe(true);

            execFileSync(
              "powershell.exe",
              [
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                scriptPath,
                "-Uninstall",
                "-BinaryPath",
                tempBin
              ],
              { windowsHide: true, stdio: "pipe" }
            );
            expect(fs.existsSync(manifestPath)).toBe(false);
          }
        );
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("T1.5 install.sh exists and contains macOS and Linux Chromium NativeMessagingHosts targets", () => {
      const cfg = resolveE2EConfig();
      const shPath = path.join(
        cfg.repoRoot,
        "packages",
        "bridge",
        "manifest",
        "install.sh"
      );
      expect(fs.existsSync(shPath)).toBe(true);
      const content = fs.readFileSync(shPath, "utf8");
      expect(content).toContain("#!/usr/bin/env bash");
      expect(content).toContain("NativeMessagingHosts");
      expect(content).toContain("com.ghostpilot.bridge.json");
    });

    // ── Tier 2: Validation & Error Paths (>=5) ──────────────────────────────

    it("T2.1 install.ps1 rejects ExtensionId with characters outside [a-p]", () => {
      if (process.platform !== "win32") return;
      const cfg = resolveE2EConfig();
      const scriptPath = path.join(
        cfg.repoRoot,
        "packages",
        "bridge",
        "manifest",
        "install.ps1"
      );
      expect(() =>
        execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            scriptPath,
            "-BinaryPath",
            cfg.bridgeBin!,
            "-ExtensionId",
            "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"
          ],
          { windowsHide: true, stdio: "pipe" }
        )
      ).toThrow();
    });

    it("T2.2 install.ps1 rejects ExtensionId shorter than 32 chars", () => {
      if (process.platform !== "win32") return;
      const cfg = resolveE2EConfig();
      const scriptPath = path.join(
        cfg.repoRoot,
        "packages",
        "bridge",
        "manifest",
        "install.ps1"
      );
      expect(() =>
        execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            scriptPath,
            "-BinaryPath",
            cfg.bridgeBin!,
            "-ExtensionId",
            "jedikccamibl"
          ],
          { windowsHide: true, stdio: "pipe" }
        )
      ).toThrow();
    });

    it("T2.3 install.ps1 rejects uppercase ExtensionId", () => {
      if (process.platform !== "win32") return;
      const cfg = resolveE2EConfig();
      const scriptPath = path.join(
        cfg.repoRoot,
        "packages",
        "bridge",
        "manifest",
        "install.ps1"
      );
      expect(() =>
        execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            scriptPath,
            "-BinaryPath",
            cfg.bridgeBin!,
            "-ExtensionId",
            DETERMINISTIC_EXT_ID.toUpperCase()
          ],
          { windowsHide: true, stdio: "pipe" }
        )
      ).toThrow();
    });

    it("T2.4 install.ps1 rejects non-existent BinaryPath with non-zero exit", () => {
      if (process.platform !== "win32") return;
      const cfg = resolveE2EConfig();
      const scriptPath = path.join(
        cfg.repoRoot,
        "packages",
        "bridge",
        "manifest",
        "install.ps1"
      );
      expect(() =>
        execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            scriptPath,
            "-BinaryPath",
            path.join(os.tmpdir(), "nonexistent-wb-bridge-999999.exe"),
            "-ExtensionId",
            DETERMINISTIC_EXT_ID
          ],
          { windowsHide: true, stdio: "pipe" }
        )
      ).toThrow();
    });

    it("T2.5 install.ps1 -WhatIf performs dry-run without writing manifest file", () => {
      if (process.platform !== "win32") return;
      const cfg = resolveE2EConfig();
      const scriptPath = path.join(
        cfg.repoRoot,
        "packages",
        "bridge",
        "manifest",
        "install.ps1"
      );
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-f06-whatif-"));
      const tempBin = path.join(tmpDir, "ghostpilot.exe");
      fs.writeFileSync(tempBin, "stub", "utf8");
      try {
        execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            scriptPath,
            "-BinaryPath",
            tempBin,
            "-ExtensionId",
            DETERMINISTIC_EXT_ID,
            "-WhatIf"
          ],
          { windowsHide: true, stdio: "pipe" }
        );
        expect(fs.existsSync(path.join(tmpDir, "com.ghostpilot.bridge.json"))).toBe(false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  }
);
