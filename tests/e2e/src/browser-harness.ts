import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import type { BrowserContext, Page, Worker } from "playwright";
import { resolveChromiumExecutable } from "./config.ts";
import { NATIVE_HOST_NAME } from "./native-codec.ts";

export interface BrowserSessionOptions {
  executablePath?: string;
  extensionDistPath?: string | null;
  headless?: boolean;
  userDataDir?: string;
  serviceWorkerTimeoutMs?: number;
  extraArgs?: string[];
}

export interface BrowserSession {
  context: BrowserContext;
  userDataDir: string;
  extensionId: string | null;
  serviceWorker: Worker | null;
  openPage(url: string): Promise<Page>;
  close(): Promise<void>;
}

export interface NativeHostRegistrationOptions {
  hostName?: string;
  hostExecutablePath: string;
  allowedOrigins: string[];
  description?: string;
  manifestDir?: string;
  registryRoots?: string[];
}

export interface NativeHostBackupHandle {
  hostName: string;
  manifestPath: string;
  registryPaths: string[];
  restore(): Promise<void>;
}

interface RegistrySnapshot {
  fullKey: string;
  existed: boolean;
  hadDefaultValue: boolean;
  previousValue?: string;
}

const DEFAULT_WIN32_REGISTRY_ROOTS = [
  "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts",
  "HKCU\\Software\\Chromium\\NativeMessagingHosts"
] as const;

const ALLOWED_ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}\/$/;

async function removeDirWithRetries(targetDir: string): Promise<void> {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      fs.rmSync(targetDir, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const retryable = code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY";
      if (!retryable || attempt === maxAttempts) {
        throw err;
      }
      await delay(100);
    }
  }
}

export async function launchBrowserSession(
  options?: BrowserSessionOptions
): Promise<BrowserSession> {
  const executablePath = options?.executablePath ?? resolveChromiumExecutable();
  const headless = options?.headless ?? true;
  const serviceWorkerTimeoutMs = options?.serviceWorkerTimeoutMs ?? 15_000;
  const ownsUserDataDir = !options?.userDataDir;
  const userDataDir =
    options?.userDataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "wb-e2e-profile-"));

  const args: string[] = [];
  if (headless) {
    args.push("--headless=new");
  }
  args.push(
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding"
  );

  let resolvedExtDir: string | null = null;
  let ignoreDefaultArgs: string[] | undefined;

  if (options?.extensionDistPath) {
    resolvedExtDir = path.resolve(options.extensionDistPath);
    const manifestPath = path.join(resolvedExtDir, "manifest.json");
    if (!fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile()) {
      if (ownsUserDataDir) {
        await removeDirWithRetries(userDataDir).catch(() => {});
      }
      throw new Error(
        `Extension manifest.json not found at ${manifestPath}. Cannot launch extension session.`
      );
    }
    args.push(
      `--disable-extensions-except=${resolvedExtDir}`,
      `--load-extension=${resolvedExtDir}`
    );
    ignoreDefaultArgs = ["--disable-extensions"];
  }

  if (options?.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }

  let context: BrowserContext | null = null;
  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      executablePath,
      headless,
      ignoreDefaultArgs,
      args
    });

    let serviceWorker: Worker | null = null;
    let extensionId: string | null = null;
    if (resolvedExtDir) {
      serviceWorker =
        context.serviceWorkers()[0] ??
        (await context.waitForEvent("serviceworker", { timeout: serviceWorkerTimeoutMs }));
      extensionId = new URL(serviceWorker.url()).hostname;
    }

    const activeContext = context;
    let closed = false;

    return {
      context: activeContext,
      userDataDir,
      extensionId,
      serviceWorker,
      async openPage(url: string): Promise<Page> {
        const page = await activeContext.newPage();
        await page.goto(url, { waitUntil: "load" });
        return page;
      },
      async close(): Promise<void> {
        if (closed) {
          return;
        }
        closed = true;
        await activeContext.close();
        if (ownsUserDataDir) {
          await removeDirWithRetries(userDataDir);
        }
      }
    };
  } catch (err) {
    if (context) {
      await context.close().catch(() => {});
    }
    if (ownsUserDataDir) {
      await removeDirWithRetries(userDataDir).catch(() => {});
    }
    throw err;
  }
}

function runRegExe(
  args: string[]
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      "reg.exe",
      args,
      { windowsHide: true, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ exitCode: 0, stdout, stderr });
          return;
        }
        const exitCode =
          typeof (error as { code?: unknown }).code === "number"
            ? ((error as { code: number }).code)
            : 1;
        if (exitCode === 1) {
          resolve({ exitCode: 1, stdout: stdout ?? "", stderr: stderr ?? "" });
          return;
        }
        reject(
          new Error(
            `reg.exe ${args.join(" ")} failed (exit=${exitCode}): ${stderr || error.message}`
          )
        );
      }
    );
  });
}

async function queryRegistryDefault(fullKey: string): Promise<RegistrySnapshot> {
  const res = await runRegExe(["query", fullKey, "/ve"]);
  if (res.exitCode === 1) {
    return {
      fullKey,
      existed: false,
      hadDefaultValue: false
    };
  }

  const lines = res.stdout.split(/\r?\n/);
  for (const line of lines) {
    const match = /^\s*(?:\(Default\)|\(默认\)|\S+)\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)$/i.exec(line);
    if (match) {
      const value = match[1].trim();
      if (value === "(value not set)" || value === "(数值未设置)") {
        return {
          fullKey,
          existed: true,
          hadDefaultValue: false
        };
      }
      return {
        fullKey,
        existed: true,
        hadDefaultValue: true,
        previousValue: value
      };
    }
  }

  return {
    fullKey,
    existed: true,
    hadDefaultValue: false
  };
}

async function restoreRegistrySnapshot(snapshot: RegistrySnapshot): Promise<void> {
  if (snapshot.existed && snapshot.hadDefaultValue && snapshot.previousValue !== undefined) {
    const res = await runRegExe([
      "add",
      snapshot.fullKey,
      "/ve",
      "/t",
      "REG_SZ",
      "/d",
      snapshot.previousValue,
      "/f"
    ]);
    if (res.exitCode !== 0) {
      throw new Error(`Failed to restore registry value at ${snapshot.fullKey}: ${res.stderr}`);
    }
    return;
  }

  if (snapshot.existed && !snapshot.hadDefaultValue) {
    await runRegExe(["delete", snapshot.fullKey, "/ve", "/f"]);
    return;
  }

  await runRegExe(["delete", snapshot.fullKey, "/f"]);
}

export async function registerTempNativeHostWin32(
  options: NativeHostRegistrationOptions
): Promise<NativeHostBackupHandle> {
  if (process.platform !== "win32") {
    throw new Error("registerTempNativeHostWin32 is Windows-only");
  }

  const hostName = options.hostName?.trim() || NATIVE_HOST_NAME;
  if (!options.allowedOrigins || options.allowedOrigins.length === 0) {
    throw new Error("allowedOrigins must contain at least one chrome-extension://<id>/ origin");
  }
  for (const origin of options.allowedOrigins) {
    if (!ALLOWED_ORIGIN_RE.test(origin)) {
      throw new Error(
        `Invalid Native Messaging allowed_origin "${origin}". Expected chrome-extension://<32 lowercase a-p chars>/`
      );
    }
  }

  const roots =
    options.registryRoots && options.registryRoots.length > 0
      ? options.registryRoots
      : [...DEFAULT_WIN32_REGISTRY_ROOTS];
  const fullKeys = roots.map((root) => `${root}\\${hostName}`);

  const snapshots: RegistrySnapshot[] = [];
  for (const fullKey of fullKeys) {
    snapshots.push(await queryRegistryDefault(fullKey));
  }

  const ownsManifestDir = !options.manifestDir;
  const manifestDir =
    options.manifestDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "wb-e2e-nm-"));
  fs.mkdirSync(manifestDir, { recursive: true });

  const manifestPath = path.join(manifestDir, `${hostName}.json`);
  const manifestContent = JSON.stringify(
    {
      name: hostName,
      description: options.description ?? "WorkBuddy E2E Temporary Native Messaging Host",
      path: path.resolve(options.hostExecutablePath),
      type: "stdio",
      allowed_origins: options.allowedOrigins
    },
    null,
    2
  );
  // Write UTF-8 explicitly without BOM
  fs.writeFileSync(manifestPath, `${manifestContent}\n`, { encoding: "utf8" });

  const appliedSnapshots: RegistrySnapshot[] = [];
  try {
    for (let i = 0; i < fullKeys.length; i += 1) {
      const fullKey = fullKeys[i];
      const addRes = await runRegExe([
        "add",
        fullKey,
        "/ve",
        "/t",
        "REG_SZ",
        "/d",
        manifestPath,
        "/f"
      ]);
      if (addRes.exitCode !== 0) {
        throw new Error(`reg.exe add failed for ${fullKey}: ${addRes.stderr}`);
      }
      appliedSnapshots.push(snapshots[i]);
    }
  } catch (err) {
    for (const snap of appliedSnapshots.reverse()) {
      await restoreRegistrySnapshot(snap).catch(() => {});
    }
    if (ownsManifestDir) {
      fs.rmSync(manifestDir, { recursive: true, force: true });
    } else {
      fs.rmSync(manifestPath, { force: true });
    }
    throw err;
  }

  let restored = false;
  return {
    hostName,
    manifestPath,
    registryPaths: fullKeys,
    async restore(): Promise<void> {
      if (restored) {
        return;
      }
      restored = true;
      const errors: Error[] = [];
      for (const snap of [...snapshots].reverse()) {
        try {
          await restoreRegistrySnapshot(snap);
        } catch (err) {
          errors.push(err instanceof Error ? err : new Error(String(err)));
        }
      }
      if (ownsManifestDir) {
        fs.rmSync(manifestDir, { recursive: true, force: true });
      } else {
        fs.rmSync(manifestPath, { force: true });
      }
      if (errors.length > 0) {
        throw new AggregateError(errors, "Failed to restore one or more registry keys");
      }
    }
  };
}

export async function withTempNativeHostWin32<T>(
  options: NativeHostRegistrationOptions,
  fn: (handle: NativeHostBackupHandle) => Promise<T>
): Promise<T> {
  const handle = await registerTempNativeHostWin32(options);
  try {
    return await fn(handle);
  } finally {
    await handle.restore();
  }
}
