import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type E2ERunMode = "live" | "selfcheck";
export type E2EModeSetting = "auto" | E2ERunMode;

export interface ArtifactResolution {
  bridgeBin: string | null;
  bridgeCandidates: string[];
  extensionDistDir: string | null;
  extensionManifestPath: string | null;
  extensionCandidates: string[];
}

export interface E2EConfig {
  mode: E2ERunMode;
  requestedMode: E2EModeSetting;
  repoRoot: string;
  e2eRoot: string;
  fixturesDir: string;
  selfcheckServerPath: string;
  bridgeBin: string | null;
  extensionDistDir: string | null;
  extensionManifestPath: string | null;
  chromiumExecutablePath: string;
  artifacts: ArtifactResolution;
}

export interface LaunchTarget {
  command: string;
  args: string[];
  mode: E2ERunMode;
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExistingDir(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function getE2ERoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

export function getRepoRoot(): string {
  return path.resolve(getE2ERoot(), "..", "..");
}

export function resolveArtifacts(env: NodeJS.ProcessEnv = process.env): ArtifactResolution {
  const repoRoot = getRepoRoot();
  const explicitBridge = env.WB_BRIDGE_BIN?.trim();
  const bridgeCandidates = explicitBridge
    ? [path.resolve(explicitBridge)]
    : process.platform === "win32"
      ? [
          path.join(repoRoot, "packages", "bridge", "dist", "ghostpilot.exe"),
          path.join(repoRoot, "release", "ghostpilot.exe"),
          path.join(repoRoot, "packages", "bridge", "dist", "wb-bridge.exe"),
          path.join(repoRoot, "packages", "bridge", "wb-bridge.exe")
        ]
      : [
          path.join(repoRoot, "packages", "bridge", "dist", "ghostpilot"),
          path.join(repoRoot, "release", "ghostpilot"),
          path.join(repoRoot, "packages", "bridge", "dist", "wb-bridge"),
          path.join(repoRoot, "packages", "bridge", "wb-bridge")
        ];

  const bridgeBin = bridgeCandidates.find((candidate) => isExistingFile(candidate)) ?? null;

  const explicitExt = env.WB_EXT_DIST?.trim();
  const extensionCandidates = explicitExt
    ? [path.resolve(explicitExt)]
    : [path.join(repoRoot, "packages", "extension", "dist")];

  let extensionDistDir: string | null = null;
  let extensionManifestPath: string | null = null;
  for (const candidate of extensionCandidates) {
    const manifestPath = path.join(candidate, "manifest.json");
    if (isExistingDir(candidate) && isExistingFile(manifestPath)) {
      extensionDistDir = candidate;
      extensionManifestPath = manifestPath;
      break;
    }
  }

  return {
    bridgeBin,
    bridgeCandidates,
    extensionDistDir,
    extensionManifestPath,
    extensionCandidates
  };
}

function parseModeSetting(rawMode: string | undefined): E2EModeSetting {
  const normalized = (rawMode ?? "auto").trim().toLowerCase();
  if (normalized === "auto" || normalized === "live" || normalized === "selfcheck") {
    return normalized;
  }
  throw new Error(
    `Invalid WB_E2E_MODE: "${rawMode ?? ""}". Expected one of "auto", "live", or "selfcheck".`
  );
}

export function resolveE2EMode(env: NodeJS.ProcessEnv = process.env): E2ERunMode {
  const requested = parseModeSetting(env.WB_E2E_MODE);
  if (requested === "selfcheck") {
    return "selfcheck";
  }

  const artifacts = resolveArtifacts(env);
  if (requested === "live") {
    const missing: string[] = [];
    if (!artifacts.bridgeBin) {
      missing.push(`wb-bridge binary (checked: ${artifacts.bridgeCandidates.join(", ")})`);
    }
    if (!artifacts.extensionDistDir) {
      missing.push(
        `unpacked extension dist/manifest.json (checked: ${artifacts.extensionCandidates.join(", ")})`
      );
    }
    if (missing.length > 0) {
      throw new Error(
        `WB_E2E_MODE="live" cannot run because required build artifacts are missing: ${missing.join("; ")}. Refusing to downgrade to "selfcheck".`
      );
    }
    return "live";
  }

  return artifacts.bridgeBin && artifacts.extensionDistDir ? "live" : "selfcheck";
}

function getChromiumBinarySubpaths(): string[] {
  if (process.platform === "win32") {
    return [path.join("chrome-win64", "chrome.exe"), path.join("chrome-win", "chrome.exe")];
  }
  if (process.platform === "darwin") {
    return [
      path.join("chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
      path.join("chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing")
    ];
  }
  return [path.join("chrome-linux", "chrome"), path.join("chrome-linux64", "chrome")];
}

function findChromiumInRevisionDir(revisionDir: string): string | null {
  for (const subpath of getChromiumBinarySubpaths()) {
    const candidate = path.join(revisionDir, subpath);
    if (isExistingFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function resolveChromiumExecutable(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.WB_CHROMIUM_BIN?.trim();
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (!isExistingFile(resolved)) {
      throw new Error(`WB_CHROMIUM_BIN does not exist or is not a file: ${resolved}`);
    }
    return resolved;
  }

  const browsersPathEnv = env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  const cacheRoot =
    browsersPathEnv && browsersPathEnv !== "0"
      ? path.resolve(browsersPathEnv)
      : process.platform === "win32"
        ? path.join(env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "ms-playwright")
        : path.join(os.homedir(), ".cache", "ms-playwright");

  const preferredDir = path.join(cacheRoot, "chromium-1228");
  const preferredExe = findChromiumInRevisionDir(preferredDir);
  if (preferredExe) {
    return preferredExe;
  }

  if (isExistingDir(cacheRoot)) {
    const revisions = fs
      .readdirSync(cacheRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^chromium-\d+$/.test(entry.name))
      .map((entry) => ({
        name: entry.name,
        revision: Number.parseInt(entry.name.slice("chromium-".length), 10)
      }))
      .sort((a, b) => b.revision - a.revision);

    for (const rev of revisions) {
      const candidate = findChromiumInRevisionDir(path.join(cacheRoot, rev.name));
      if (candidate) {
        return candidate;
      }
    }
  }

  throw new Error(
    `Could not locate Playwright Chromium executable under ${cacheRoot} (preferred: ${preferredDir}). Set WB_CHROMIUM_BIN or PLAYWRIGHT_BROWSERS_PATH.`
  );
}

export function resolveE2EConfig(env: NodeJS.ProcessEnv = process.env): E2EConfig {
  const e2eRoot = getE2ERoot();
  const repoRoot = getRepoRoot();
  const requestedMode = parseModeSetting(env.WB_E2E_MODE);
  const mode = resolveE2EMode(env);
  const artifacts = resolveArtifacts(env);
  const chromiumExecutablePath = resolveChromiumExecutable(env);

  return {
    mode,
    requestedMode,
    repoRoot,
    e2eRoot,
    fixturesDir: path.join(e2eRoot, "fixtures"),
    selfcheckServerPath: path.join(e2eRoot, "src", "selfcheck-server.ts"),
    bridgeBin: artifacts.bridgeBin,
    extensionDistDir: artifacts.extensionDistDir,
    extensionManifestPath: artifacts.extensionManifestPath,
    chromiumExecutablePath,
    artifacts
  };
}

export function getMcpLaunchTarget(config: E2EConfig): LaunchTarget {
  if (config.mode === "live") {
    if (!config.bridgeBin) {
      throw new Error("Cannot construct live MCP launch target without bridgeBin.");
    }
    return {
      command: config.bridgeBin,
      args: [],
      mode: "live"
    };
  }

  return {
    command: process.execPath,
    args: [config.selfcheckServerPath],
    mode: "selfcheck"
  };
}
