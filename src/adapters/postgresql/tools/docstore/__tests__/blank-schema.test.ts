/**
 * Unit tests for docstore blank/whitespace-only schema normalization.
 * [INTENT]: Verifies whitespace-only schema inputs ("   ") normalize to "public"
 * before isValidSqlIdentifier runs across the 8 modified docstore handlers.
 */

import { describe, expect, it, vi } from "vitest";
import type { PostgresAdapter } from "../../../postgres-adapter.js";
import type { RequestContext } from "../../../../../types/index.js";
import {
  createCollectionInfoTool,
  createCreateCollectionTool,
  createDropCollectionTool,
} from "../collection.js";
import {
  createAddTool,
  createFindTool,
  createModifyTool,
  createRemoveTool,
} from "../documents.js";
import { createDocIndexTool } from "../indexes.js";

function createMockAdapter(): {
  adapter: PostgresAdapter;
  executeQuery: ReturnType<typeof vi.fn>;
} {
  const executeQuery = vi.fn(async (sql: string) => {
    if (sql.includes("information_schema.schemata")) {
      return { rows: [{ schema_name: "public" }], rowsAffected: 0 };
    }
    if (sql.includes("pg_catalog.pg_class")) {
      return { rows: [{ relkind: "r" }], rowsAffected: 0 };
    }
    if (sql.includes("pg_total_relation_size")) {
      return {
        rows: [{ totalSize: "8 kB", tableSize: "8 kB", indexSize: "0 bytes" }],
        rowsAffected: 0,
      };
    }
    if (sql.includes("COUNT(*)")) {
      return { rows: [{ rowCount: 0 }], rowsAffected: 0 };
    }
    return { rows: [], rowsAffected: 0 };
  });
  const adapter = {
    executeQuery,
    invalidateSchemaCache: vi.fn(),
  } as unknown as PostgresAdapter;
  return { adapter, executeQuery };
}

const CTX = {} as RequestContext;

describe("docstore whitespace-only schema normalization", () => {
  it.each([
    [
      "pg_doc_create_collection",
      (a: PostgresAdapter) => createCreateCollectionTool(a),
      { name: "docs", schema: "   ", ifNotExists: true },
    ],
    [
      "pg_doc_drop_collection",
      (a: PostgresAdapter) => createDropCollectionTool(a),
      { name: "docs", schema: "   ", ifExists: true },
    ],
    [
      "pg_doc_collection_info",
      (a: PostgresAdapter) => createCollectionInfoTool(a),
      { collection: "docs", schema: "   " },
    ],
    [
      "pg_doc_find",
      (a: PostgresAdapter) => createFindTool(a),
      { collection: "docs", schema: "   " },
    ],
    [
      "pg_doc_add",
      (a: PostgresAdapter) => createAddTool(a),
      { collection: "docs", schema: "   ", documents: [{ a: 1 }] },
    ],
    [
      "pg_doc_modify",
      (a: PostgresAdapter) => createModifyTool(a),
      { collection: "docs", schema: "   ", filter: {}, set: { a: 2 } },
    ],
    [
      "pg_doc_remove",
      (a: PostgresAdapter) => createRemoveTool(a),
      { collection: "docs", schema: "   ", filter: {} },
    ],
    [
      "pg_doc_create_index",
      (a: PostgresAdapter) => createDocIndexTool(a),
      { collection: "docs", schema: "   ", fields: [{ path: "$.a" }] },
    ],
  ])("%s normalizes whitespace-only schema to public", async (_name, factory, args) => {
    const { adapter, executeQuery } = createMockAdapter();
    const tool = factory(adapter);
    const result = (await tool.handler(args, CTX)) as {
      success?: boolean;
      error?: string;
    };
    expect(result.error ?? "").not.toMatch(/Invalid schema name/i);
    expect(executeQuery).toHaveBeenCalled();
    const schemaCalls = executeQuery.mock.calls.filter(
      (call) =>
        typeof call[0] === "string" &&
        call[0].includes("information_schema.schemata"),
    );
    expect(schemaCalls.length).toBeGreaterThan(0);
    for (const call of schemaCalls) {
      expect(call[1]).toEqual(["public"]);
    }
  });
});
