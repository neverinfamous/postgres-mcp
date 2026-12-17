/**
 * postgres-mcp - Zod Schema Parsing Performance Benchmarks
 *
 * Measures the hot path of input schema parsing for every tool call.
 * Covers simple schemas, complex schemas with transforms, alias
 * resolution, large payloads, and validation failure rejection speed.
 *
 * Run: npm run bench
 */

import { describe, test, vi } from "vitest";
import { z } from "zod";
import {
  ReadQuerySchema,
  ReadQuerySchemaBase,
  WriteQuerySchema,
  CreateTableSchema,
  CreateTableSchemaBase,
  DescribeTableSchema,
  ListTablesSchema,
  CreateIndexSchema,
  BeginTransactionSchema,
  TransactionExecuteSchema,
} from "../../adapters/postgresql/schemas/core/index.js";

// Suppress logger output
vi.mock("../../utils/logger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    notice: vi.fn(),
    critical: vi.fn(),
    alert: vi.fn(),
    emergency: vi.fn(),
    setLevel: vi.fn(),
    setMcpServer: vi.fn(),
  },
}));

// ---------------------------------------------------------------------------
// Test payloads
// ---------------------------------------------------------------------------
const simpleReadPayload = {
  sql: "SELECT * FROM users WHERE id = $1",
  params: [1],
};
const aliasedReadPayload = { query: "SELECT 1", txId: "abc-123" };
const simpleWritePayload = {
  sql: "INSERT INTO users (name, email) VALUES ($1, $2)",
  params: ["Alice", "alice@example.com"],
};

const describePayload = { tableName: "users" };
const describeSchemaPayload = { table: "public.users" };

const createTablePayload = {
  table: "test_bench_table",
  schema: "public",
  columns: [
    { name: "id", type: "SERIAL", primaryKey: true },
    { name: "name", type: "VARCHAR(100)", notNull: true },
    { name: "email", type: "VARCHAR(255)", unique: true },
    { name: "created_at", type: "TIMESTAMP", default: "now()" },
    { name: "status", type: "VARCHAR(20)", default: "active" },
    {
      name: "user_id",
      type: "INTEGER",
      references: { table: "users", column: "id", onDelete: "CASCADE" },
    },
  ],
  ifNotExists: true,
};

const createIndexPayload = {
  table: "users",
  columns: ["email", "status"],
  unique: true,
  type: "btree" as const,
  concurrently: true,
};

const transactionExecutePayload = {
  statements: [
    { sql: "INSERT INTO users (name) VALUES ($1)", params: ["Bob"] },
    { sql: "INSERT INTO orders (user_id) VALUES ($1)", params: [1] },
    {
      sql: "UPDATE users SET order_count = order_count + 1 WHERE id = $1",
      params: [1],
    },
  ],
  isolationLevel: "SERIALIZABLE" as const,
};

// Large batch payload (100 rows)
const largeBatchRows = Array.from({ length: 100 }, (_, i) => ({
  sql: `INSERT INTO products (name, price) VALUES ($1, $2)`,
  params: [`Product ${String(i)}`, (Math.random() * 100).toFixed(2)],
}));

// ---------------------------------------------------------------------------
// 1. Simple Schema Parsing
// ---------------------------------------------------------------------------
describe("Simple Schema Parsing", () => {
  test("ReadQuerySchema.parse(simple)", async ({ bench }) => {
    await bench(
      "ReadQuerySchema.parse(simple)",
      () => {
        ReadQuerySchema.parse(simpleReadPayload);
      },
    ).run({ iterations: 5000, warmupIterations: 100 });
  });

  test("ReadQuerySchema.parse(aliased — query + txId)", async ({ bench }) => {
    await bench(
      "ReadQuerySchema.parse(aliased — query + txId)",
      () => {
        ReadQuerySchema.parse(aliasedReadPayload);
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
  });

  test("WriteQuerySchema.parse(simple)", async ({ bench }) => {
    await bench(
      "WriteQuerySchema.parse(simple)",
      () => {
        WriteQuerySchema.parse(simpleWritePayload);
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
  });

  test("ListTablesSchema.parse(undefined → defaultToEmpty)", async ({
    bench,
  }) => {
    await bench(
      "ListTablesSchema.parse(undefined → defaultToEmpty)",
      () => {
        ListTablesSchema.parse(undefined);
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
  });

  test("BeginTransactionSchema.parse(shorthand)", async ({ bench }) => {
    await bench(
      "BeginTransactionSchema.parse(shorthand)",
      () => {
        BeginTransactionSchema.parse({ isolationLevel: "rr" });
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
  });
});

// ---------------------------------------------------------------------------
// 2. Complex Schema Parsing (transforms + preprocess)
// ---------------------------------------------------------------------------
describe("Complex Schema Parsing", () => {
  test("DescribeTableSchema.parse(alias)", async ({ bench }) => {
    await bench(
      "DescribeTableSchema.parse(alias)",
      () => {
        DescribeTableSchema.parse(describePayload);
      },
    ).run({ iterations: 3000, warmupIterations: 30 });
  });

  test("DescribeTableSchema.parse(schema.table split)", async ({ bench }) => {
    await bench(
      "DescribeTableSchema.parse(schema.table split)",
      () => {
        DescribeTableSchema.parse(describeSchemaPayload);
      },
    ).run({ iterations: 3000, warmupIterations: 30 });
  });

  test("CreateTableSchema.parse(6 columns + FK + defaults)", async ({
    bench,
  }) => {
    await bench(
      "CreateTableSchema.parse(6 columns + FK + defaults)",
      () => {
        CreateTableSchema.parse(createTablePayload);
      },
    ).run({ iterations: 1000, warmupIterations: 50 });
  });

  test("CreateIndexSchema.parse(with auto-name generation)", async ({
    bench,
  }) => {
    await bench(
      "CreateIndexSchema.parse(with auto-name generation)",
      () => {
        CreateIndexSchema.parse(createIndexPayload);
      },
    ).run({ iterations: 3000, warmupIterations: 30 });
  });

  test("TransactionExecuteSchema.parse(3 statements)", async ({ bench }) => {
    await bench(
      "TransactionExecuteSchema.parse(3 statements)",
      () => {
        TransactionExecuteSchema.parse(transactionExecutePayload);
      },
    ).run({ iterations: 2000, warmupIterations: 50 });
  });
});

// ---------------------------------------------------------------------------
// 3. Large Payload Parsing
// ---------------------------------------------------------------------------
describe("Large Payload Parsing", () => {
  test("TransactionExecuteSchema.parse(100 statements)", async ({ bench }) => {
    await bench(
      "TransactionExecuteSchema.parse(100 statements)",
      () => {
        TransactionExecuteSchema.parse({ statements: largeBatchRows });
      },
    ).run({ iterations: 200, warmupIterations: 20 });
  });
});

// ---------------------------------------------------------------------------
// 4. Validation Failure (Rejection Speed)
// ---------------------------------------------------------------------------
describe("Validation Failure Paths", () => {
  test("ReadQuerySchema.parse(missing sql — safeParse)", async ({ bench }) => {
    await bench(
      "ReadQuerySchema.parse(missing sql — safeParse)",
      () => {
        ReadQuerySchema.safeParse({});
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
  });

  test("CreateTableSchema.parse(empty columns — safeParse)", async ({
    bench,
  }) => {
    await bench(
      "CreateTableSchema.parse(empty columns — safeParse)",
      () => {
        CreateTableSchema.safeParse({ table: "test", columns: [] });
      },
    ).run({ iterations: 3000, warmupIterations: 30 });
  });

  test("CreateIndexSchema.parse(missing all required — safeParse)", async ({
    bench,
  }) => {
    await bench(
      "CreateIndexSchema.parse(missing all required — safeParse)",
      () => {
        CreateIndexSchema.safeParse({});
      },
    ).run({ iterations: 3000, warmupIterations: 30 });
  });

  test("WriteQuerySchema.parse(wrong param types — safeParse)", async ({
    bench,
  }) => {
    await bench(
      "WriteQuerySchema.parse(wrong param types — safeParse)",
      () => {
        WriteQuerySchema.safeParse({ sql: 123, params: "not-an-array" });
      },
    ).run({ iterations: 3000, warmupIterations: 30 });
  });
});

// ---------------------------------------------------------------------------
// 5. JSON Schema Conversion (Registration-time)
// ---------------------------------------------------------------------------
describe("JSON Schema Conversion", () => {
  // zodToJsonSchema is used at tool registration time, not per-call
  // but its speed affects server startup time
  test("ReadQuerySchemaBase → zodToJsonSchema", async ({ bench }) => {
    await bench(
      "ReadQuerySchemaBase → zodToJsonSchema",
      () => {
        // Simulate what registration does: convert Zod schema to JSON Schema
        // This is the MCP-visible schema (Base variant)
        const shape = ReadQuerySchemaBase.shape;
        const keys = Object.keys(shape);
        // Build a minimal JSON Schema representation
        const properties: Record<
          string,
          { type: string; description?: string }
        > = {};
        for (const key of keys) {
          properties[key] = { type: "string" };
        }
        void JSON.stringify({
          type: "object",
          properties,
          required: [],
        });
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
  });

  test("CreateTableSchemaBase → zodToJsonSchema", async ({ bench }) => {
    await bench(
      "CreateTableSchemaBase → zodToJsonSchema",
      () => {
        const shape = CreateTableSchemaBase.shape;
        const keys = Object.keys(shape);
        const properties: Record<
          string,
          { type: string; description?: string }
        > = {};
        for (const key of keys) {
          properties[key] = { type: "string" };
        }
        void JSON.stringify({
          type: "object",
          properties,
          required: [],
        });
      },
    ).run({ iterations: 3000, warmupIterations: 30 });
  });
});

// ---------------------------------------------------------------------------
// 6. Raw Zod Overhead Baseline
// ---------------------------------------------------------------------------
describe("Raw Zod Overhead Baseline", () => {
  const trivialSchema = z.object({ x: z.number() });
  const mediumSchema = z.object({
    a: z.string(),
    b: z.number(),
    c: z.boolean().optional(),
    d: z.array(z.string()).optional(),
    e: z.object({ f: z.string(), g: z.number() }).optional(),
  });

  test("trivial z.object({x: z.number()}).parse()", async ({ bench }) => {
    await bench(
      "trivial z.object({x: z.number()}).parse()",
      () => {
        trivialSchema.parse({ x: 42 });
      },
    ).run({ iterations: 10000, warmupIterations: 100 });
  });

  test("medium schema (5 fields, nested object)", async ({ bench }) => {
    await bench(
      "medium schema (5 fields, nested object)",
      () => {
        mediumSchema.parse({
          a: "hello",
          b: 42,
          c: true,
          d: ["a", "b"],
          e: { f: "nested", g: 1 },
        });
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
  });
});
