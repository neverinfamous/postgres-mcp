/**
 * Regression & static invariant tests for the 2026-12-26 fresh full-repo
 * code-quality audit in `postgres-mcp`.
 */

import { describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PostgresAdapter } from "../adapters/postgresql/postgres-adapter.js";
import type { RequestContext } from "../types/index.js";
import {
  sanitizeTableName,
  InvalidIdentifierError,
} from "../utils/identifiers.js";
import {
  EnableVersioningSchema,
  DisableVersioningSchema,
  CheckVersionSchema,
  ConditionalUpdateSchema,
} from "../adapters/postgresql/schemas/versioning.js";
import { CopyExportSchema } from "../adapters/postgresql/schemas/backup.js";
import {
  createCreateSequenceTool,
  createDropSequenceTool,
} from "../adapters/postgresql/tools/schema/objects.js";
import { createFtsIndexTool } from "../adapters/postgresql/tools/text/fts.js";
import { createGeometryColumnTool } from "../adapters/postgresql/tools/postgis/setup.js";
import {
  createAttachPartitionTool,
  createDetachPartitionTool,
} from "../adapters/postgresql/tools/partitioning/info.js";
import { createVectorClusterTool } from "../adapters/postgresql/tools/vector/cluster.js";
import { createSecuritySensitiveTablesTool } from "../adapters/postgresql/tools/security/data-protection.js";
import { createWalReceiverTool } from "../adapters/postgresql/tools/replication/slots-and-wal.js";
import { validateAstOrError } from "../codemode/ast-validator.js";

const CTX: RequestContext = {
  requestId: "audit-2026-12-26",
  timestamp: new Date(),
};

function makeAdapter(
  impl: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>,
): { adapter: PostgresAdapter; executeQuery: ReturnType<typeof vi.fn> } {
  const executeQuery = vi.fn(impl);
  return {
    adapter: { executeQuery } as unknown as PostgresAdapter,
    executeQuery,
  };
}

describe("2026-12-26 Code-Quality Audit Regressions", () => {
  describe("sanitizeTableName blank-schema fail-closed", () => {
    it("throws InvalidIdentifierError on empty or whitespace-only schema", () => {
      expect(() => sanitizeTableName("users", "")).toThrow(InvalidIdentifierError);
      expect(() => sanitizeTableName("users", "   ")).toThrow(InvalidIdentifierError);
    });

    it("allows omitted schema and valid schema", () => {
      expect(sanitizeTableName("users")).toBe('"users"');
      expect(sanitizeTableName("users", "public")).toBe('"public"."users"');
    });
  });

  describe("blank schema normalization to public", () => {
    it("normalizes blank schema across versioning schemas", () => {
      expect(EnableVersioningSchema.parse({ table: "t", schema: "" }).schema).toBe("public");
      expect(DisableVersioningSchema.parse({ table: "t", schema: "   " }).schema).toBe("public");
      expect(CheckVersionSchema.parse({ table: "t", schema: "", filter: { id: 1 } }).schema).toBe("public");
      expect(
        ConditionalUpdateSchema.parse({
          table: "t",
          schema: "",
          filter: { id: 1 },
          data: { a: 1 },
          expectedVersion: 1,
        }).schema,
      ).toBe("public");
    });

    it("normalizes blank schema in CopyExportSchema", () => {
      const parsed = CopyExportSchema.parse({ table: "secrets", schema: "" });
      expect(parsed.query).toBe('SELECT * FROM "public"."secrets" LIMIT 501');
    });

    it("normalizes blank schema in pg_create_sequence and pg_drop_sequence", async () => {
      const { adapter, executeQuery } = makeAdapter(async () => ({ rows: [] }));
      const createRes = (await createCreateSequenceTool(adapter).handler(
        { name: "my_seq", schema: "", ifNotExists: true },
        CTX,
      )) as Record<string, unknown>;
      expect(createRes["success"]).toBe(true);
      expect(createRes["sequence"]).toBe("public.my_seq");
      expect(executeQuery.mock.calls[0]?.[1]).toEqual(["public", "my_seq"]);

      executeQuery.mockClear();
      const dropRes = (await createDropSequenceTool(adapter).handler(
        { name: "my_seq", schema: "" },
        CTX,
      )) as Record<string, unknown>;
      expect(dropRes["success"]).toBe(true);
      expect(dropRes["sequence"]).toBe("public.my_seq");
      expect(String(executeQuery.mock.calls[1]?.[0])).toContain('"public"."my_seq"');
    });

    it("normalizes blank schema in pg_attach_partition and pg_detach_partition", async () => {
      const { adapter, executeQuery } = makeAdapter(async (sql) => {
        if (sql.includes("c.relkind")) return { rows: [{ relkind: "p" }] };
        if (sql.includes("pg_inherits")) return { rows: [{ "?column?": 1 }] };
        if (sql.includes("pg_class c JOIN pg_namespace")) return { rows: [{ "?column?": 1 }] };
        return { rows: [] };
      });
      const attachRes = (await createAttachPartitionTool(adapter).handler(
        { parent: "events", partition: "events_2025", schema: "", forValues: "DEFAULT" },
        CTX,
      )) as Record<string, unknown>;
      expect(attachRes["success"]).toBe(true);
      expect(executeQuery.mock.calls.some((c) => Array.isArray(c[1]) && c[1].includes("public"))).toBe(true);
      expect(executeQuery.mock.calls.some((c) => Array.isArray(c[1]) && c[1].includes(""))).toBe(false);

      executeQuery.mockClear();
      const detachRes = (await createDetachPartitionTool(adapter).handler(
        { parent: "events", partition: "events_2025", schema: "" },
        CTX,
      )) as Record<string, unknown>;
      expect(detachRes["success"]).toBe(true);
      expect(executeQuery.mock.calls.some((c) => Array.isArray(c[1]) && c[1].includes("public"))).toBe(true);
      expect(executeQuery.mock.calls.some((c) => Array.isArray(c[1]) && c[1].includes(""))).toBe(false);
    });
  });

  describe("ifNotExists pg_class.relkind pre-checks", () => {
    it("pg_create_fts_index fails closed on non-index relation collision", async () => {
      const { adapter, executeQuery } = makeAdapter(async (sql) => {
        if (sql.includes("information_schema") || sql.includes("pg_attribute")) {
          return { rows: [{ "?column?": 1, data_type: "text" }] };
        }
        if (sql.includes("pg_catalog.pg_class")) {
          return { rows: [{ relkind: "r" }] };
        }
        return { rows: [] };
      });
      const res = (await createFtsIndexTool(adapter).handler(
        { table: "articles", column: "body", name: "existing_tbl", ifNotExists: true },
        CTX,
      )) as Record<string, unknown>;
      expect(res["success"]).toBe(false);
      expect(res["code"]).toBe("RELATION_CONFLICT");
      expect(executeQuery.mock.calls.some((c) => String(c[0]).startsWith("CREATE INDEX"))).toBe(false);
    });

    it("pg_create_fts_index skips DDL when matching index exists", async () => {
      const { adapter, executeQuery } = makeAdapter(async (sql) => {
        if (sql.includes("pg_catalog.pg_class")) {
          return { rows: [{ relkind: "i" }] };
        }
        return { rows: [{ "?column?": 1, data_type: "text" }] };
      });
      const res = (await createFtsIndexTool(adapter).handler(
        { table: "articles", column: "body", name: "idx_existing", ifNotExists: true },
        CTX,
      )) as Record<string, unknown>;
      expect(res["success"]).toBe(true);
      expect(res["skipped"]).toBe(true);
      expect(executeQuery.mock.calls.some((c) => String(c[0]).startsWith("CREATE INDEX"))).toBe(false);
    });

    it("pg_geometry_column rejects non-table relations even with ifNotExists", async () => {
      const { adapter } = makeAdapter(async () => ({
        rows: [{ relkind: "v", col_exists: true }],
      }));
      const res = (await createGeometryColumnTool(adapter).handler(
        { table: "my_view", column: "geom", ifNotExists: true },
        CTX,
      )) as Record<string, unknown>;
      expect(res["success"]).toBe(false);
      expect(res["code"]).toBe("INVALID_RELATION_TYPE");
    });

    it("pg_geometry_column returns alreadyExists on existing table column when ifNotExists is true", async () => {
      const { adapter } = makeAdapter(async () => ({
        rows: [{ relkind: "r", col_exists: true }],
      }));
      const res = (await createGeometryColumnTool(adapter).handler(
        { table: "places", column: "geom", ifNotExists: true },
        CTX,
      )) as Record<string, unknown>;
      expect(res["success"]).toBe(true);
      expect(res["alreadyExists"]).toBe(true);
    });
  });

  describe("AST validator RHS-before-LHS binding evaluation order", () => {
    it("blocks self-referencing AssignmentExpression bypass", () => {
      const res = validateAstOrError(
        'let x = "constructor"; x = ({})[x]; return x;',
      );
      expect(res).not.toBeNull();
      expect(res?.success).toBe(false);
    });

    it("blocks self-referencing var redeclaration bypass", () => {
      const res = validateAstOrError(
        'var x = "constructor"; var x = ({})[x]; return x;',
      );
      expect(res).not.toBeNull();
      expect(res?.success).toBe(false);
    });

    it("blocks self-referencing ForOfStatement RHS bypass", () => {
      const res = validateAstOrError(
        'let x = "constructor"; for (x of [({})[x]]) {}',
      );
      expect(res).not.toBeNull();
      expect(res?.success).toBe(false);
    });

    it("blocks computed property write with forbidden constant key", () => {
      const res = validateAstOrError(
        'const x = "constructor"; const a = {}; a[x] = 1;',
      );
      expect(res).not.toBeNull();
      expect(res?.success).toBe(false);
    });

    it("prevents inner block-shadowed let/catch reassignment from poisoning outer constant", () => {
      const letShadow = validateAstOrError(
        'const k = "constructor"; function f() { let k = "safe"; k = "x"; } return ({})[k];',
      );
      expect(letShadow).not.toBeNull();
      expect(letShadow?.success).toBe(false);

      const catchShadow = validateAstOrError(
        'const k = "constructor"; function f() { try {} catch (k) { k = "x"; } } return ({})[k];',
      );
      expect(catchShadow).not.toBeNull();
      expect(catchShadow?.success).toBe(false);
    });
  });

  describe("vector cluster, sensitive tables, and WAL receiver parity", () => {
    it("pg_vector_cluster parses schema.table identifiers", async () => {
      const { adapter, executeQuery } = makeAdapter(async (sql) => {
        if (sql.includes("udt_name") || sql.includes("pg_attribute")) {
          return { rows: [{ udt_name: "vector", data_type: "USER-DEFINED" }] };
        }
        return { rows: [{ vec: "[1,0]" }] };
      });
      const res = (await createVectorClusterTool(adapter).handler(
        { table: "analytics.embeddings", column: "vec", k: 1 },
        CTX,
      )) as Record<string, unknown>;
      expect(res["success"]).toBe(true);
      expect(executeQuery.mock.calls.some((c) => String(c[0]).includes('"analytics"."embeddings"'))).toBe(true);
    });

    it("pg_sensitive_tables strips internal _total_columns and _total_tables fields", async () => {
      const { adapter } = makeAdapter(async () => ({
        rows: [
          {
            table_name: "users",
            column_name: "email",
            data_type: "text",
            _total_columns: "1",
            _total_tables: "1",
          },
        ],
      }));
      const res = (await createSecuritySensitiveTablesTool(adapter).handler(
        {},
        CTX,
      )) as {
        sensitiveTables: { sensitiveColumns: Record<string, unknown>[] }[];
      };
      const col = res.sensitiveTables[0]?.sensitiveColumns[0] ?? {};
      expect("_total_columns" in col).toBe(false);
      expect("_total_tables" in col).toBe(false);
    });

    it("pg_wal_receiver normalizes Date timestamps to ISO strings", async () => {
      const sendTime = new Date("2026-12-26T12:00:00.000Z");
      const { adapter } = makeAdapter(async (sql) => {
        if (sql.includes("pg_is_in_recovery")) return { rows: [{ in_recovery: true }] };
        return {
          rows: [
            {
              status: "streaming",
              last_msg_send_time: sendTime,
              last_msg_receipt_time: null,
              latest_end_time: sendTime,
            },
          ],
        };
      });
      const res = (await createWalReceiverTool(adapter).handler(
        {},
        CTX,
      )) as { receiver: Record<string, unknown> };
      expect(res.receiver["last_msg_send_time"]).toBe("2026-12-26T12:00:00.000Z");
      expect(res.receiver["last_msg_receipt_time"]).toBeNull();
      expect(res.receiver["latest_end_time"]).toBe("2026-12-26T12:00:00.000Z");
    });
  });

  describe("static invariant: no pg_indexes or information_schema.columns ifNotExists pre-checks", () => {
    it("uses pg_class.relkind instead of pg_indexes in fts.ts and information_schema.columns in postgis/setup.ts", () => {
      const toolsDir = join(process.cwd(), "src", "adapters", "postgresql", "tools");
      const offenders: string[] = [];

      const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === "__tests__" || entry.name === "node_modules") continue;
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
            continue;
          }
          if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
          const text = readFileSync(full, "utf8");
          if (
            full.endsWith(join("text", "fts.ts")) &&
            text.includes("FROM pg_indexes")
          ) {
            offenders.push(full);
          }
          if (
            full.endsWith(join("postgis", "setup.ts")) &&
            text.includes("FROM information_schema.columns")
          ) {
            offenders.push(full);
          }
        }
      };

      walk(toolsDir);
      expect(offenders).toEqual([]);
    });
  });
});
