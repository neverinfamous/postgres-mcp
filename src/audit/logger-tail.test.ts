/**
 * postgres-mcp — Audit Logger Tail Reader Tests
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const readCapState = vi.hoisted(() => ({ maxBytes: null as number | null }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const fh = await actual.open(...args);
      if (readCapState.maxBytes !== null) {
        const cap = readCapState.maxBytes;
        const origRead = fh.read.bind(fh);
        return new Proxy(fh, {
          get(target, prop, receiver) {
            if (prop === "read") {
              return (
                buffer: NodeJS.ArrayBufferView,
                offset?: number,
                length?: number,
                position?: number | null,
              ) =>
                origRead(
                  buffer,
                  offset ?? 0,
                  Math.min(length ?? 0, cap),
                  position ?? null,
                );
            }
            const value = Reflect.get(target, prop, receiver) as unknown;
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      }
      return fh;
    },
  };
});

import { parseAuditEntry } from "./logger-codec.js";
import { readRecentAuditJsonlWithMeta } from "./logger-tail.js";

function makeEntryLine(requestId: string): string {
  return JSON.stringify({
    timestamp: "2026-12-25T00:00:00.000Z",
    requestId,
    tool: "pg_list_tables",
    category: "read",
    scope: "read",
    user: null,
    scopes: [],
    durationMs: 3,
    success: true,
  });
}

describe("readRecentAuditJsonlWithMeta", () => {
  let tempDir: string;

  beforeEach(async () => {
    readCapState.maxBytes = null;
    tempDir = await mkdtemp(join(tmpdir(), "pg-audit-tail-"));
  });

  afterEach(async () => {
    readCapState.maxBytes = null;
    await rm(tempDir, { recursive: true, force: true });
  });

  it("skips trailing blank and malformed lines without reducing requested count", async () => {
    const logPath = join(tempDir, "mcp-audit.jsonl");
    const lines = [
      makeEntryLine("req-1"),
      makeEntryLine("req-2"),
      "{not valid json",
      "\r",
      "",
    ];
    await writeFile(logPath, lines.join("\n"), "utf8");

    const res = await readRecentAuditJsonlWithMeta({
      logPath,
      count: 2,
      tailReadBytes: 65_536,
      allowedIoRoots: [tempDir],
      assertNotSymlink: async () => null,
      parseAuditEntry,
    });

    expect(res.tailTruncated).toBe(false);
    expect(res.entries.map((e) => e.requestId)).toEqual(["req-1", "req-2"]);
  });

  it("loops on short fh.read calls until the full tail window is read", async () => {
    const logPath = join(tempDir, "short-read.jsonl");
    const content = `${makeEntryLine("req-a")}\n${makeEntryLine("req-b")}\n`;
    await writeFile(logPath, content, "utf8");
    readCapState.maxBytes = 17;

    const res = await readRecentAuditJsonlWithMeta({
      logPath,
      count: 2,
      tailReadBytes: 65_536,
      allowedIoRoots: [tempDir],
      assertNotSymlink: async () => null,
      parseAuditEntry,
    });

    expect(res.entries.map((e) => e.requestId)).toEqual(["req-a", "req-b"]);
  });

  it("skips lines exceeding JSON bracket depth 64 without crashing", async () => {
    const logPath = join(tempDir, "deep-line.jsonl");
    const deepLine = `${'{"a":'.repeat(65)}1${"}".repeat(65)}`;
    await writeFile(
      logPath,
      `${makeEntryLine("req-ok-1")}\n${deepLine}\n${makeEntryLine("req-ok-2")}\n`,
      "utf8",
    );

    const res = await readRecentAuditJsonlWithMeta({
      logPath,
      count: 3,
      tailReadBytes: 65_536,
      allowedIoRoots: [tempDir],
      assertNotSymlink: async () => null,
      parseAuditEntry,
    });

    expect(res.entries.map((e) => e.requestId)).toEqual(["req-ok-1", "req-ok-2"]);
  });
});
