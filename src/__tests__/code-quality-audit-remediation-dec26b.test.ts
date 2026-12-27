/**
 * Regression tests for the second December 26, 2026 fresh full-repo code-quality audit remediation.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import type { PostgresAdapter } from "../adapters/postgresql/postgres-adapter.js";
import type { RequestContext } from "../types/index.js";
import { normalizeParams } from "../codemode/api/normalize.js";
import { MigrationRisksSchema } from "../adapters/postgresql/schemas/introspection/input.js";
import { enforceQueryExportLimit } from "../adapters/postgresql/schemas/backup-query-helpers.js";
import {
  CreateTableSchema,
  DescribeTableSchema,
  DropTableSchema,
} from "../adapters/postgresql/schemas/core/queries.js";
import {
  CreateIndexSchema,
  GetIndexesSchema,
} from "../adapters/postgresql/schemas/core/index-schemas.js";
import { createConstraintAnalysisTool } from "../adapters/postgresql/tools/introspection/analysis.js";
import { createSchemaSnapshotTool } from "../adapters/postgresql/tools/introspection/snapshot.js";
import { createListSequencesTool } from "../adapters/postgresql/tools/schema/objects.js";
import { createLocksTool } from "../adapters/postgresql/tools/performance/monitoring.js";

const mockCtx = {
  timestamp: new Date(),
  requestId: "test-req-dec26b",
} as RequestContext;

describe("code-quality audit remediation (Dec 26 fresh pass)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("chmodDirNoFollow rethrows ELOOP and ENOTDIR on POSIX instead of swallowing them", async () => {
    const origPlatform = process.platform;
    if (origPlatform === "win32") {
      Object.defineProperty(process, "platform", { value: "linux" });
    }
    try {
      const eloopErr = Object.assign(new Error("Too many levels of symbolic links"), {
        code: "ELOOP",
      });
      const enotdirErr = Object.assign(new Error("Not a directory"), {
        code: "ENOTDIR",
      });
      const openMock = vi
        .fn()
        .mockRejectedValueOnce(eloopErr)
        .mockRejectedValueOnce(enotdirErr);

      vi.doMock("node:fs/promises", async () => {
        const actual =
          await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
        return { ...actual, open: openMock };
      });

      const { chmodDirNoFollow } = await import("../audit/backup-sidecar.js");
      await expect(chmodDirNoFollow("/tmp/swapped-dir", 0o700)).rejects.toMatchObject({
        code: "ELOOP",
      });
      await expect(chmodDirNoFollow("/tmp/not-a-dir", 0o700)).rejects.toMatchObject({
        code: "ENOTDIR",
      });
    } finally {
      if (origPlatform === "win32") {
        Object.defineProperty(process, "platform", { value: origPlatform });
      }
      vi.doUnmock("node:fs/promises");
    }
  });

  it("normalizes single-string and string-array positional args for migrationRisks", () => {
    const single = normalizeParams(
      "migrationRisks",
      ["ALTER TABLE users ADD COLUMN age int"],
      "introspection",
    );
    const parsedSingle = MigrationRisksSchema.parse(single);
    expect(parsedSingle.statements).toEqual(["ALTER TABLE users ADD COLUMN age int"]);

    const arrayArg = normalizeParams(
      "migrationRisks",
      [["ALTER TABLE users DROP COLUMN old", "CREATE INDEX idx_a ON users(a)"]],
      "introspection",
    );
    const parsedArray = MigrationRisksSchema.parse(arrayArg);
    expect(parsedArray.statements).toEqual([
      "ALTER TABLE users DROP COLUMN old",
      "CREATE INDEX idx_a ON users(a)",
    ]);
  });

  it("strips trailing semicolon cleanly when query contains PostgreSQL E'...' backslash escapes", () => {
    const escapedQuote = enforceQueryExportLimit("SELECT E'it\\'s' AS label;", 100);
    expect(escapedQuote).toContain("SELECT E'it\\'s' AS label");
    expect(escapedQuote).not.toContain(";\n) AS _mcp_export");
    expect(escapedQuote).toContain("LIMIT 101");

    const escapedBackslash = enforceQueryExportLimit("SELECT E'\\\\' AS label;", 50);
    expect(escapedBackslash).toContain("SELECT E'\\\\' AS label");
    expect(escapedBackslash).not.toContain(";\n) AS _mcp_export");
    expect(escapedBackslash).toContain("LIMIT 51");
  });

  it("leaves plain qualified identifiers unfenced in pg_constraint_analysis, pg_list_sequences, pg_schema_snapshot, and pg_locks while fencing adversarial values", async () => {
    const constraintAdapter = {
      executeQuery: vi
        .fn()
        // redundant_indexes
        .mockResolvedValueOnce({ rows: [] })
        // missing_fks
        .mockResolvedValueOnce({ rows: [] })
        // missing_pk
        .mockResolvedValueOnce({
          rows: [
            { schema: "public", table_name: "users" },
            { schema: "public", table_name: "evil<tag>" },
          ],
        })
        // unindexed_fk
        .mockResolvedValueOnce({
          rows: [
            {
              schema: "public",
              table_name: "orders",
              constraint_name: "orders_user_id_fkey",
              columns: ["user_id"],
            },
          ],
        })
        // missing_not_null
        .mockResolvedValueOnce({ rows: [] }),
    } as unknown as PostgresAdapter;

    const constraintTool = createConstraintAnalysisTool(constraintAdapter);
    const constraintResult = (await constraintTool.handler({}, mockCtx)) as {
      findings: { table: string; suggestion: string }[];
    };
    const plainMissingPk = constraintResult.findings[0]!;
    const evilMissingPk = constraintResult.findings[1]!;
    const unindexedFk = constraintResult.findings[2]!;
    expect(plainMissingPk.table).toBe("public.users");
    expect(plainMissingPk.table).not.toContain("<untrusted_remote_content_");
    expect(evilMissingPk.table).toContain("<untrusted_remote_content_");
    expect(unindexedFk.table).toBe("public.orders");
    expect(unindexedFk.suggestion).toBe("CREATE INDEX ON public.orders (user_id)");

    const seqAdapter = {
      executeQuery: vi.fn().mockResolvedValueOnce({
        rows: [
          {
            schema: "public",
            name: "users_id_seq",
            owned_by: "users.id",
            total_count: 2,
          },
          {
            schema: "public",
            name: "evil_seq",
            owned_by: "users.id;DROP",
            total_count: 2,
          },
        ],
      }),
    } as unknown as PostgresAdapter;
    const seqTool = createListSequencesTool(seqAdapter);
    const seqResult = (await seqTool.handler({}, mockCtx)) as {
      sequences: { owned_by: string }[];
    };
    expect(seqResult.sequences[0]?.owned_by).toBe("users.id");
    expect(seqResult.sequences[1]?.owned_by).toContain("<untrusted_remote_content_");

    const snapAdapter = {
      executeQuery: vi.fn().mockResolvedValueOnce({
        rows: [
          { schema: "public", name: "orders_id_seq", owned_by: "orders.id" },
          { schema: "public", name: "bad_seq", owned_by: "orders.id<script>" },
        ],
      }),
    } as unknown as PostgresAdapter;
    const snapTool = createSchemaSnapshotTool(snapAdapter);
    const snapResult = (await snapTool.handler(
      { sections: ["sequences"] },
      mockCtx,
    )) as {
      snapshot: { sequences: { owned_by: string }[] };
    };
    expect(snapResult.snapshot.sequences[0]?.owned_by).toBe("orders.id");
    expect(snapResult.snapshot.sequences[1]?.owned_by).toContain(
      "<untrusted_remote_content_",
    );

    const locksAdapter = {
      executeQuery: vi.fn().mockResolvedValueOnce({
        rows: [
          { pid: 10, relation: "public.users", usename: "postgres" },
          { pid: 11, relation: "public.users<evil>", usename: "postgres" },
        ],
      }),
    } as unknown as PostgresAdapter;
    const locksTool = createLocksTool(locksAdapter);
    const locksResult = (await locksTool.handler({}, mockCtx)) as {
      locks: { relation: string }[];
    };
    expect(locksResult.locks[0]?.relation).toBe("public.users");
    expect(locksResult.locks[1]?.relation).toContain("<untrusted_remote_content_");
  });

  it("rejects conflicting explicit schema and multi-dot table names across core table/index schemas", () => {
    expect(
      DescribeTableSchema.safeParse({ schema: "public", table: "other.users" }).success,
    ).toBe(false);
    expect(DescribeTableSchema.safeParse({ table: "a.b.c" }).success).toBe(false);
    expect(DescribeTableSchema.safeParse({ table: "public.users" }).success).toBe(true);

    expect(
      DropTableSchema.safeParse({ schema: "public", table: "other.users" }).success,
    ).toBe(false);
    expect(DropTableSchema.safeParse({ table: "a.b.c" }).success).toBe(false);

    expect(
      CreateTableSchema.safeParse({
        schema: "public",
        table: "other.users",
        columns: [{ name: "id", type: "int" }],
      }).success,
    ).toBe(false);
    expect(
      CreateTableSchema.safeParse({
        table: "a.b.c",
        columns: [{ name: "id", type: "int" }],
      }).success,
    ).toBe(false);

    expect(
      GetIndexesSchema.safeParse({ schema: "public", table: "other.users" }).success,
    ).toBe(false);
    expect(GetIndexesSchema.safeParse({ table: "a.b.c" }).success).toBe(false);

    expect(
      CreateIndexSchema.safeParse({
        schema: "public",
        table: "other.users",
        columns: ["id"],
      }).success,
    ).toBe(false);
    expect(
      CreateIndexSchema.safeParse({
        table: "a.b.c",
        columns: ["id"],
      }).success,
    ).toBe(false);
  });
});
