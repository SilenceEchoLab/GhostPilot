import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveE2EMode } from "../../src/config.ts";
import { startFixtureServers } from "../../src/fixture-server.ts";
import type { FixtureServerHandle } from "../../src/fixture-server.ts";
import type { InteractResult, SnapshotResult, UploadResult } from "../../src/native-codec.ts";
import {
  findElementIdByText,
  findMcpTabIdByUrl,
  pollUntil,
  withLiveMcpExtension
} from "../extension/_extension-harness.ts";

describe.skipIf(resolveE2EMode() === "selfcheck")(
  "F17 — Tool 5: browser_upload (Single/Multi File CDP Injection & Validation)",
  () => {
    let fixtures: FixtureServerHandle;
    let tmpDir: string;
    let fileA: string;
    let fileB: string;
    let hashA: string;
    let hashB: string;

    beforeAll(async () => {
      fixtures = await startFixtureServers();
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-f17-files-"));
      const contentA = Buffer.from("WorkBuddy single upload content — 简历.txt", "utf8");
      const contentB = Buffer.from("WorkBuddy second attachment payload 2026", "utf8");
      fileA = path.join(tmpDir, "resume.txt");
      fileB = path.join(tmpDir, "cover-letter.txt");
      fs.writeFileSync(fileA, contentA);
      fs.writeFileSync(fileB, contentB);
      hashA = crypto.createHash("sha256").update(contentA).digest("hex");
      hashB = crypto.createHash("sha256").update(contentB).digest("hex");
    });

    afterAll(async () => {
      await fixtures?.close();
      if (tmpDir) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("injects single and multiple files via CDP without OS dialog, verifies multipart upload SHA-256, and rejects invalid inputs", async () => {
      await withLiveMcpExtension(async ({ mcp, session }) => {
        const page = await session.openPage(fixtures.url("/upload.html"));
        try {
          const tabId = await findMcpTabIdByUrl(mcp, "/upload.html");
          const snapRes = await mcp.callTool<SnapshotResult>("browser_snapshot", { tabId });
          const snap = snapRes.parsed!;

          const singleId = findElementIdByText(snap, "Single File");
          const multiId = findElementIdByText(snap, "Multiple Files");
          const nonFileId = findElementIdByText(snap, "Non-File Input");
          const submitId = findElementIdByText(snap, "Submit Upload");

          // T1.1: Single file upload
          const upSingle = await mcp.callTool<UploadResult>("browser_upload", {
            tabId,
            elementId: singleId,
            filePaths: [fileA]
          });
          expect(upSingle.isError).toBe(false);
          expect(upSingle.parsed).toEqual({ ok: true, count: 1 });

          // T1.2: Multi-file upload on <input type="file" multiple>
          const upMulti = await mcp.callTool<UploadResult>("browser_upload", {
            tabId,
            elementId: multiId,
            filePaths: [fileA, fileB]
          });
          expect(upMulti.isError).toBe(false);
          expect(upMulti.parsed).toEqual({ ok: true, count: 2 });

          const selectedText = await page.locator("#selected-files").textContent();
          expect(selectedText).toContain("resume.txt");
          expect(selectedText).toContain("cover-letter.txt");

          // T1.3: Submit multipart form and verify server-side SHA-256 digests
          await mcp.callTool<InteractResult>("browser_interact", {
            tabId,
            op: "click",
            elementId: submitId
          });
          await pollUntil(async () => {
            const resText = await page.locator("#upload-result").textContent();
            return resText !== null && resText !== "PENDING";
          });
          const serverJson = JSON.parse(
            (await page.locator("#upload-result").textContent()) ?? "{}"
          ) as {
            ok: boolean;
            files: Array<{ filename: string; sha256: string }>;
          };
          expect(serverJson.ok).toBe(true);
          expect(serverJson.files).toHaveLength(3);
          expect(serverJson.files.map((f) => f.sha256)).toEqual([hashA, hashA, hashB]);

          // T2.1: Non-file <input type="text"> rejected with ERR_INVALID_PARAMS
          const nonFileRes = await mcp.callTool("browser_upload", {
            tabId,
            elementId: nonFileId,
            filePaths: [fileA]
          });
          expect(nonFileRes.isError).toBe(true);
          expect(nonFileRes.text).toContain("ERR_INVALID_PARAMS");

          // T2.2: Empty filePaths array rejected with ERR_INVALID_PARAMS
          const emptyFilesRes = await mcp.callTool("browser_upload", {
            tabId,
            elementId: singleId,
            filePaths: []
          });
          expect(emptyFilesRes.isError).toBe(true);
          expect(emptyFilesRes.text).toContain("ERR_INVALID_PARAMS");

          // T2.3: Stale elementId rejected with ERR_STALE_ELEMENT
          const staleRes = await mcp.callTool("browser_upload", {
            tabId,
            elementId: 99_999,
            filePaths: [fileA]
          });
          expect(staleRes.isError).toBe(true);
          expect(staleRes.text).toContain("ERR_STALE_ELEMENT");

          // T2.4: Non-existent tabId rejected with ERR_NOT_FOUND
          const badTabRes = await mcp.callTool("browser_upload", {
            tabId: 777_777_777,
            elementId: singleId,
            filePaths: [fileA]
          });
          expect(badTabRes.isError).toBe(true);
          expect(badTabRes.text).toContain("ERR_NOT_FOUND");
        } finally {
          await page.close().catch(() => {});
        }
      });
    }, 45_000);
  }
);
