/**
 * E2E Tests: ALLOWED_IO_ROOTS Boundaries (backported from memory-journal-mcp)
 *
 * Verifies path-traversal and outside-root file writes fail closed over live
 * MCP HTTP transport with all temp fixtures strictly confined to `os.tmpdir()`.
 */

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  callToolAndParse,
  createClient,
  startServer,
  stopServer,
} from "./helpers.js";

const PORT = 3185;
const BASE_URL = `http://127.0.0.1:${String(PORT)}`;

test.describe.configure({ mode: "serial" });

test.describe("E2E Boundary: ALLOWED_IO_ROOTS", () => {
  let allowedDir: string;
  let outsideDir: string;

  test.beforeAll(async () => {
    const id = randomUUID().slice(0, 8);
    allowedDir = mkdtempSync(join(tmpdir(), `pg-e2e-io-allowed-${id}-`));
    outsideDir = mkdtempSync(join(tmpdir(), `pg-e2e-io-outside-${id}-`));
    await startServer(
      PORT,
      [
        "--allowed-io-roots",
        allowedDir,
        "--pgbackrest-stanza",
        "e2e",
        "--allow-pgbackrest-restore",
      ],
      "io-boundaries",
      { ALLOWED_IO_ROOTS: allowedDir },
    );
  });

  test.afterAll(() => {
    stopServer(PORT);
    rmSync(allowedDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  test("rejects live pg_backrest_restore targetPath outside ALLOWED_IO_ROOTS", async () => {
    const client = await createClient(BASE_URL);
    try {
      const res = await callToolAndParse(client, "pg_backrest_restore", {
        dryRun: false,
        confirm: true,
        targetPath: outsideDir,
      });
      expect(res.success).toBe(false);
      expect(String(res.error)).toMatch(/allowed|outside|traversal|security|root|path/i);
    } finally {
      await client.close();
    }
  });
});
