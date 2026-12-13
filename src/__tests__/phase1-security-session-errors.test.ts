/**
 * Phase 1 Unit Tests — Filesystem Boundary Sandbox (S1),
 * Streamable HTTP Session Lifecycle (S2), and Typed Error Classes (S3).
 */

import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import {
  IoPathError,
  assertSafeIoPath,
  parseAllowedIoRoots,
} from "../utils/security-utils.js";
import { StreamableSessionManager } from "../transports/http/session-manager.js";
import {
  ConfigurationError,
  ConflictError,
  ErrorCategory,
  PostgresMcpError,
  RateLimitError,
  ResourceNotFoundError,
  TimeoutError,
} from "../types/index.js";
import { formatHandlerErrorResponse } from "../adapters/postgresql/tools/core/error-helpers.js";
import { AuditLogger } from "../audit/logger.js";
import { startHttpServer } from "../cli/server.js";
import type { PostgresAdapter } from "../adapters/postgresql/index.js";

describe("S1: Filesystem Boundary Sandbox (ALLOWED_IO_ROOTS)", () => {
  it("parses comma-separated and JSON-array absolute roots", () => {
    const rootA = tmpdir();
    const csvRoots = parseAllowedIoRoots(`${rootA}, ${rootA}`);
    expect(csvRoots).toEqual([rootA, rootA]);

    const jsonRoots = parseAllowedIoRoots(JSON.stringify([rootA]));
    expect(jsonRoots).toEqual([rootA]);
    expect(parseAllowedIoRoots("")).toBeUndefined();
    expect(parseAllowedIoRoots(undefined)).toBeUndefined();
  });

  it("rejects relative paths and oversized (>50KB) configurations", () => {
    expect(() => parseAllowedIoRoots("./relative/path")).toThrow(
      ConfigurationError,
    );
    expect(() => parseAllowedIoRoots("a".repeat(52_000))).toThrow(
      ConfigurationError,
    );
  });

  it("enforces sandbox containment and blocks traversal, dotfiles, null bytes, and Win32 hazards", () => {
    const sandboxRoot = mkdtempSync(
      join(tmpdir(), `pg-mcp-s1-${randomUUID()}-`),
    );
    const outsideRoot = mkdtempSync(
      join(tmpdir(), `pg-mcp-outside-${randomUUID()}-`),
    );
    try {
      const validFile = join(sandboxRoot, "audit.jsonl");
      expect(assertSafeIoPath(validFile, [sandboxRoot])).toContain(
        "audit.jsonl",
      );

      // Escape root
      expect(() =>
        assertSafeIoPath(join(outsideRoot, "leak.jsonl"), [sandboxRoot]),
      ).toThrow(IoPathError);

      // Traversal
      expect(() =>
        assertSafeIoPath(`${sandboxRoot}/../escape.sql`, [sandboxRoot]),
      ).toThrow(IoPathError);

      // Hidden dotfiles
      expect(() =>
        assertSafeIoPath(join(sandboxRoot, ".env"), [sandboxRoot]),
      ).toThrow(IoPathError);

      // Null byte & percent-encoded smuggling
      expect(() =>
        assertSafeIoPath(join(sandboxRoot, "bad\x00.sql"), [sandboxRoot]),
      ).toThrow(IoPathError);
      expect(() =>
        assertSafeIoPath(`${sandboxRoot}/%2e%2e%2fsecret.sql`, [sandboxRoot]),
      ).toThrow(IoPathError);

      // Win32 reserved device names & ADS
      expect(() =>
        assertSafeIoPath(join(sandboxRoot, "CON.txt"), [sandboxRoot]),
      ).toThrow(IoPathError);
      expect(() =>
        assertSafeIoPath(`${join(sandboxRoot, "audit.jsonl")}:ads`, [
          sandboxRoot,
        ]),
      ).toThrow(IoPathError);

      // Extension enforcement
      expect(() =>
        assertSafeIoPath(join(sandboxRoot, "script.exe"), [sandboxRoot], {
          validateExtension: true,
        }),
      ).toThrow(IoPathError);

      // Symlink block (when OS privileges permit creating a symlink)
      const outsideTarget = join(outsideRoot, "real.sql");
      writeFileSync(outsideTarget, "SELECT 1;");
      const linkPath = join(sandboxRoot, "linked.sql");
      let symlinkCreated = false;
      try {
        symlinkSync(outsideTarget, linkPath);
        symlinkCreated = true;
      } catch {
        // Non-elevated Windows without Developer Mode may disallow symlinks
      }
      if (symlinkCreated) {
        expect(() => assertSafeIoPath(linkPath, [sandboxRoot])).toThrow(
          IoPathError,
        );
      }

      // AuditLogger rejects logPath outside allowedIoRoots
      expect(
        () =>
          new AuditLogger(
            {
              enabled: true,
              logPath: join(outsideRoot, "audit.jsonl"),
              redact: false,
              auditReads: false,
              maxSizeBytes: 1024 * 1024,
            },
            [sandboxRoot],
          ),
      ).toThrow(IoPathError);
    } finally {
      rmSync(sandboxRoot, { recursive: true, force: true });
      rmSync(outsideRoot, { recursive: true, force: true });
    }
  });

  it("hard-gates HTTP transport startup when ALLOWED_IO_ROOTS is missing", async () => {
    const fakeAdapter = {} as unknown as PostgresAdapter;
    await expect(
      startHttpServer(fakeAdapter, undefined, undefined, {
        port: 3999,
        serverHost: "127.0.0.1",
      }),
    ).rejects.toThrow(/HTTP transport requires ALLOWED_IO_ROOTS/);
  });
});

describe("S2: StreamableSessionManager Lifecycle", () => {
  function createMockTransport(): NodeStreamableHTTPServerTransport & {
    closeMock: ReturnType<typeof vi.fn>;
  } {
    const closeMock = vi.fn().mockResolvedValue(undefined);
    return {
      close: closeMock,
      closeMock,
    } as unknown as NodeStreamableHTTPServerTransport & {
      closeMock: ReturnType<typeof vi.fn>;
    };
  }

  it("evicts idle sessions after timeout while protecting in-flight requests", async () => {
    const mgr = new StreamableSessionManager(new Map(), {
      idleTimeoutMs: 1_000,
      absoluteTtlMs: 10_000,
      sweepIntervalMs: 60_000,
    });

    const tIdle = createMockTransport();
    const tBusy = createMockTransport();
    mgr.register("sid-idle", tIdle, "sub:alice");
    mgr.register("sid-busy", tBusy, "sub:alice");

    const baseNow = Date.now();
    let releaseBusy!: () => void;
    const inFlightPromise = mgr.runInFlight(
      "sid-busy",
      () =>
        new Promise<void>((resolve) => {
          releaseBusy = resolve;
        }),
    );

    const evictedDuringInFlight = mgr.sweep(baseNow + 2_500);
    expect(evictedDuringInFlight).toEqual(["sid-idle"]);
    expect(mgr.size).toBe(1);
    expect(tIdle.closeMock).toHaveBeenCalledTimes(1);
    expect(tBusy.closeMock).not.toHaveBeenCalled();

    releaseBusy();
    await inFlightPromise;

    const afterBusyNow = Date.now() + 2_500;
    const evictedAfterComplete = mgr.sweep(afterBusyNow);
    expect(evictedAfterComplete).toEqual(["sid-busy"]);
    await mgr.closeAll();
  });

  it("detects absolute TTL expiry and enforces per-principal session quotas", async () => {
    const mgr = new StreamableSessionManager(new Map(), {
      idleTimeoutMs: 60_000,
      absoluteTtlMs: 5_000,
    });

    for (let i = 0; i < 50; i++) {
      mgr.register(`sid-${String(i)}`, createMockTransport(), "sub:bob");
    }
    expect(mgr.isPrincipalFull("sub:bob")).toBe(true);
    expect(mgr.isPrincipalFull("sub:carol")).toBe(false);

    expect(mgr.isAbsoluteTtlExpired("sid-0", Date.now() + 6_000)).toBe(true);
    await mgr.evict("sid-0", "ttl");
    expect(mgr.isPrincipalFull("sub:bob")).toBe(false);
    await mgr.closeAll();
  });
});

describe("S3: Typed Error Classes & SQLSTATE Mapping", () => {
  it("constructs TimeoutError, RateLimitError, ConflictError, ConfigurationError, and ResourceNotFoundError", () => {
    const timeoutErr = new TimeoutError(
      "Statement timed out",
      { query: "SELECT pg_sleep(60)" },
      { timeoutMs: 5000 },
    );
    expect(timeoutErr).toBeInstanceOf(PostgresMcpError);
    expect(timeoutErr.category).toBe(ErrorCategory.TIMEOUT);
    expect(timeoutErr.code).toBe("TIMEOUT_ERROR");
    expect(timeoutErr.recoverable).toBe(true);
    expect(timeoutErr.details?.["timeoutMs"]).toBe(5000);

    const rateErr = new RateLimitError(
      "Too many requests",
      undefined,
      { retryAfterMs: 1000, limit: 100 },
    );
    expect(rateErr.category).toBe(ErrorCategory.RATE_LIMIT);
    expect(rateErr.code).toBe("RATE_LIMIT_ERROR");
    expect(rateErr.recoverable).toBe(true);
    expect(rateErr.details).toEqual({ retryAfterMs: 1000, limit: 100 });

    const conflictErr = new ConflictError(
      "Version mismatch",
      { expectedVersion: 1, currentVersion: 2 },
      { code: "VERSION_CONFLICT", conflictType: "version_mismatch" },
    );
    expect(conflictErr.category).toBe(ErrorCategory.CONFLICT);
    expect(conflictErr.code).toBe("VERSION_CONFLICT");
    expect(conflictErr.recoverable).toBe(true);
    expect(conflictErr.details?.["conflictType"]).toBe("version_mismatch");

    const cfgErr = new ConfigurationError("Invalid YAML");
    expect(cfgErr.category).toBe(ErrorCategory.CONFIGURATION);
    expect(cfgErr.recoverable).toBe(false);

    const notFoundErr = new ResourceNotFoundError(
      "Row missing",
      undefined,
      { resourceType: "row", resourceName: "42" },
    );
    expect(notFoundErr.category).toBe(ErrorCategory.RESOURCE);
    expect(notFoundErr.details).toEqual({
      resourceType: "row",
      resourceName: "42",
    });
  });

  it("maps PostgreSQL SQLSTATE 57014, 55P03, 40001, 40P01, and 53300 to typed ErrorResponses", () => {
    const makePgErr = (code: string, message: string): Error =>
      Object.assign(new Error(message), { code });

    const qTimeout = formatHandlerErrorResponse(
      makePgErr("57014", "canceling statement due to statement timeout"),
      { tool: "pg_read_query" },
    );
    expect(qTimeout.category).toBe(ErrorCategory.TIMEOUT);
    expect(qTimeout.code).toBe("QUERY_TIMEOUT");
    expect(qTimeout.recoverable).toBe(true);

    const lockTimeout = formatHandlerErrorResponse(
      makePgErr("55P03", "canceling statement due to lock timeout"),
      { tool: "pg_write_query" },
    );
    expect(lockTimeout.category).toBe(ErrorCategory.TIMEOUT);
    expect(lockTimeout.code).toBe("LOCK_TIMEOUT");

    const deadlock = formatHandlerErrorResponse(
      makePgErr("40P01", "deadlock detected"),
      { tool: "pg_write_query" },
    );
    expect(deadlock.category).toBe(ErrorCategory.CONFLICT);
    expect(deadlock.code).toBe("DEADLOCK_DETECTED");
    expect(deadlock.recoverable).toBe(true);

    const serialization = formatHandlerErrorResponse(
      makePgErr("40001", "could not serialize access due to concurrent update"),
      { tool: "pg_write_query" },
    );
    expect(serialization.category).toBe(ErrorCategory.CONFLICT);
    expect(serialization.code).toBe("SERIALIZATION_FAILURE");

    const connSaturation = formatHandlerErrorResponse(
      makePgErr("53300", "sorry, too many clients already"),
      { tool: "pg_read_query" },
    );
    expect(connSaturation.category).toBe(ErrorCategory.RATE_LIMIT);
    expect(connSaturation.code).toBe("TOO_MANY_CONNECTIONS");
    expect(connSaturation.recoverable).toBe(true);
  });
});
