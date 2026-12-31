/**
 * postgres-mcp — Server Observability Unit Tests
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { join } from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { AuditLogger } from "../../audit/index.js";
import { startBackgroundSystemDb } from "../observability.js";

describe("startBackgroundSystemDb", () => {
  let tempDir: string | undefined;

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it("disables SQLite queue in Split-Path readPath mode", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "pg-obs-test-"));
    const readPath = join(tempDir, "mcp-audit.jsonl");
    await writeFile(readPath, "", "utf-8");

    const disableSqliteQueue = vi.fn();
    const auditLogger = { disableSqliteQueue } as unknown as AuditLogger;

    const handle = startBackgroundSystemDb(
      {
        enabled: true,
        logPath: "/tmp/exporter-audit.jsonl",
        readPath,
        redact: true,
        auditReads: false,
      },
      auditLogger,
      [tempDir],
    );

    expect(handle).toBeNull();
    expect(disableSqliteQueue).toHaveBeenCalledTimes(1);
  });
});
