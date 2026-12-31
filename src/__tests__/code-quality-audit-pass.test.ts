import { describe, expect, it, vi } from "vitest";
import { parseSchemaTable } from "../adapters/postgresql/tools/partitioning/management.js";
import { parseSchemaAndTable } from "../adapters/postgresql/tools/vector/data-insert-helpers.js";
import {
  createSavepoint,
  releaseSavepoint,
  rollbackToSavepoint,
  type TransactionRecord,
} from "../adapters/postgresql/transaction-operations.js";
import { validateAstOrError } from "../codemode/ast-validator.js";
import { extractTargetsFromArgs } from "../auth/scope-target-extraction.js";
import { createGetIndexesTool } from "../adapters/postgresql/tools/core/indexes.js";
import { createCitextConvertColumnTool } from "../adapters/postgresql/tools/citext/setup.js";
import { ValidationError } from "../types/errors.js";
import type { PostgresAdapter } from "../adapters/postgresql/postgres-adapter.js";
import type { RequestContext } from "../types/index.js";

function mockCtx(): RequestContext {
  return { requestId: "test-req" } as RequestContext;
}

describe("Code-quality audit remediation regressions", () => {
  it("parseSchemaTable rejects multi-dot and conflicting schemas", () => {
    expect(() => parseSchemaTable("a.b.c")).toThrow(ValidationError);
    expect(() => parseSchemaTable("a.")).toThrow(ValidationError);
    expect(() => parseSchemaTable(".b")).toThrow(ValidationError);
    expect(() => parseSchemaTable("other.events", "public")).toThrow(
      ValidationError,
    );
    expect(parseSchemaTable("events", "   ")).toEqual({
      table: "events",
      schema: "public",
    });
    expect(parseSchemaTable("analytics.events", "analytics")).toEqual({
      table: "events",
      schema: "analytics",
    });
  });

  it("vector parseSchemaAndTable rejects multi-dot and conflicting schemas", () => {
    expect(() => parseSchemaAndTable("a.b.c", undefined)).toThrow(
      ValidationError,
    );
    expect(() => parseSchemaAndTable("a.", undefined)).toThrow(ValidationError);
    expect(() => parseSchemaAndTable("other.embeddings", "public")).toThrow(
      ValidationError,
    );
    expect(parseSchemaAndTable("other.embeddings", "   ")).toEqual({
      resolvedSchema: "other",
      resolvedTable: "embeddings",
    });
  });

  it("pg_get_indexes defaults blank schema to 'public' before getTableIndexes", async () => {
    const getTableIndexes = vi.fn().mockResolvedValue([
      {
        name: "idx_users_email",
        tableName: "users",
        schemaName: "public",
        columns: ["email"],
        unique: true,
        type: "btree",
      },
    ]);
    const adapter = { getTableIndexes } as unknown as PostgresAdapter;
    const tool = createGetIndexesTool(adapter);
    const result = (await tool.handler(
      { table: "users", schema: "" },
      mockCtx(),
    )) as { count: number; table: string };

    expect(getTableIndexes).toHaveBeenCalledWith("users", "public");
    expect(result.count).toBe(1);
    expect(result.table).toBe("public.users");
  });

  it("pg_citext_convert_column rejects varchar(0) and character varying(0)", async () => {
    const executeQuery = vi.fn();
    const adapter = { executeQuery } as unknown as PostgresAdapter;
    const tool = createCitextConvertColumnTool(adapter);

    const res1 = (await tool.handler(
      { table: "users", column: "email", toType: "varchar(0)" },
      mockCtx(),
    )) as { success: boolean; code?: string };
    expect(res1.success).toBe(false);
    expect(res1.code).toBe("VALIDATION_ERROR");

    const res2 = (await tool.handler(
      { table: "users", column: "email", toType: "character varying(0)" },
      mockCtx(),
    )) as { success: boolean; code?: string };
    expect(res2.success).toBe(false);
    expect(res2.code).toBe("VALIDATION_ERROR");
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it("savepoint operations refresh record.lastUsedAt", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const record = {
      id: "tx-1",
      client: { query },
      createdAt: 1,
      lastUsedAt: 1,
      ownerKey: null,
      readOnly: false,
      searchPathChanged: false,
      sessionDirty: false,
    } as unknown as TransactionRecord;
    const txs = new Map<string, TransactionRecord>([["tx-1", record]]);

    await createSavepoint(txs, "tx-1", "sp1");
    expect(record.lastUsedAt).toBeGreaterThan(1);

    const afterCreate = record.lastUsedAt;
    record.lastUsedAt = 2;
    await rollbackToSavepoint(txs, "tx-1", "sp1");
    expect(record.lastUsedAt).toBeGreaterThanOrEqual(afterCreate);

    record.lastUsedAt = 3;
    await releaseSavepoint(txs, "tx-1", "sp1");
    expect(record.lastUsedAt).toBeGreaterThanOrEqual(afterCreate);
  });

  it("ast-validator isolates StaticBlock bindings from outer scope", () => {
    const code = `
      const x = "safe";
      class Demo {
        static {
          const x = "constructor";
          void x;
        }
      }
      const obj = { safe: 1 };
      return obj[x];
    `;
    const result = validateAstOrError(code);
    expect(result).toBeNull();
  });

  it("extractTargetsFromArgs fails closed on unmatched or embedded double quotes in schema", () => {
    const unmatched = extractTargetsFromArgs("pg_read_query", {
      table: "users",
      schema: '"public',
    });
    expect(unmatched).toEqual([]);

    const embedded = extractTargetsFromArgs("pg_read_query", {
      table: "users",
      schema: 'pub"lic',
    });
    expect(embedded).toEqual([]);
  });
});
