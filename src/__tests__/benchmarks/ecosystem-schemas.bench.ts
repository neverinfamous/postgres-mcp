/**
 * postgres-mcp - Ecosystem & Extension Schema Parsing Benchmarks
 *
 * Measures Zod parsing performance across docstore, versioning (OCC),
 * replication, pgbouncer, patroni, pgbackrest, jsonb, and vector schemas.
 *
 * Run: pnpm run bench
 */

import { describe, test, vi } from "vitest";
import {
  FindSchema,
  AddDocSchema,
  CreateDocIndexSchema,
} from "../../adapters/postgresql/schemas/docstore.js";
import {
  EnableVersioningSchema,
  ConditionalUpdateSchema,
} from "../../adapters/postgresql/schemas/versioning.js";
import {
  ReplicationSlotsSchema,
  ReplicationLagSchema,
  LogicalReplicationSchema,
} from "../../adapters/postgresql/schemas/replication.js";
import {
  PgBouncerStatsSchema,
  PgBouncerClientsSchema,
} from "../../adapters/postgresql/schemas/pgbouncer.js";
import {
  PatroniNodeSelectSchema,
  PatroniFailoverSchema,
} from "../../adapters/postgresql/schemas/patroni.js";
import {
  PgBackRestInfoSchema,
  PgBackRestBackupSchema,
} from "../../adapters/postgresql/schemas/pgbackrest.js";
import {
  JsonbExtractSchema,
  JsonbPathQuerySchema,
} from "../../adapters/postgresql/schemas/jsonb/index.js";
import {
  VectorSearchSchema,
  HybridSearchSchema,
} from "../../adapters/postgresql/schemas/vector/input.js";

// Suppress logger output with zero-allocation noops
vi.mock("../../utils/logger.js", () => {
  const noop = (): void => undefined;
  return {
    logger: {
      debug: noop,
      info: noop,
      warn: noop,
      warning: noop,
      error: noop,
      notice: noop,
      critical: noop,
      alert: noop,
      emergency: noop,
      setLevel: noop,
      setMcpServer: noop,
    },
  };
});

// ---------------------------------------------------------------------------
// 1. Docstore & Versioning (OCC) Schemas
// ---------------------------------------------------------------------------
describe("Docstore & Versioning Schema Parsing", () => {
  const findPayload = {
    collection: "users",
    filter: { active: true, role: "admin" },
    limit: 25,
    offset: 0,
  };
  const addDocPayload = {
    collection: "users",
    documents: [
      { name: "Alice", email: "alice@example.com", tags: ["a", "b"] },
    ],
  };
  const docIndexPayload = {
    collection: "users",
    field: "email",
    unique: true,
  };
  const enableOccPayload = { table: "orders", schema: "public" };
  const condUpdatePayload = {
    table: "orders",
    expectedVersion: 3,
    data: { status: "shipped" },
    filter: { id: 42 },
  };

  test("FindSchema.parse(filtered)", async ({ bench }) => {
    await bench("FindSchema.parse(filtered)", () => {
      FindSchema.parse(findPayload);
    }).run({ iterations: 3000, warmupIterations: 50 });
  });

  test("AddDocSchema.parse(document)", async ({ bench }) => {
    await bench("AddDocSchema.parse(document)", () => {
      AddDocSchema.parse(addDocPayload);
    }).run({ iterations: 3000, warmupIterations: 50 });
  });

  test("CreateDocIndexSchema.parse(path index)", async ({ bench }) => {
    await bench("CreateDocIndexSchema.parse(path index)", () => {
      CreateDocIndexSchema.parse(docIndexPayload);
    }).run({ iterations: 3000, warmupIterations: 50 });
  });

  test("EnableVersioningSchema + ConditionalUpdateSchema", async ({
    bench,
  }) => {
    await bench("EnableVersioningSchema + ConditionalUpdateSchema", () => {
      EnableVersioningSchema.parse(enableOccPayload);
      ConditionalUpdateSchema.parse(condUpdatePayload);
    }).run({ iterations: 3000, warmupIterations: 50 });
  });
});

// ---------------------------------------------------------------------------
// 2. Replication & HA Ecosystem Schemas (PgBouncer, Patroni, pgBackRest)
// ---------------------------------------------------------------------------
describe("Replication & Ecosystem Schema Parsing", () => {
  test("Replication schemas (slots, lag, logical)", async ({ bench }) => {
    await bench("Replication schemas (slots, lag, logical)", () => {
      ReplicationSlotsSchema.parse({ activeOnly: true });
      ReplicationLagSchema.parse({});
      LogicalReplicationSchema.parse({ includeTables: true });
    }).run({ iterations: 3000, warmupIterations: 50 });
  });

  test("PgBouncerStatsSchema + PgBouncerClientsSchema", async ({ bench }) => {
    await bench("PgBouncerStatsSchema + PgBouncerClientsSchema", () => {
      PgBouncerStatsSchema.parse({ mode: "totals" });
      PgBouncerClientsSchema.parse({ database: "postgres", limit: "50" });
    }).run({ iterations: 3000, warmupIterations: 50 });
  });

  test("PatroniNodeSelectSchema + PatroniFailoverSchema", async ({ bench }) => {
    await bench("PatroniNodeSelectSchema + PatroniFailoverSchema", () => {
      PatroniNodeSelectSchema.parse({ memberIndex: 0 });
      PatroniFailoverSchema.parse({ candidate: "pg-node-2", confirm: true });
    }).run({ iterations: 3000, warmupIterations: 50 });
  });

  test("PgBackRestInfoSchema + PgBackRestBackupSchema", async ({ bench }) => {
    await bench("PgBackRestInfoSchema + PgBackRestBackupSchema", () => {
      PgBackRestInfoSchema.parse({ stanza: "main", set: "latest" });
      PgBackRestBackupSchema.parse({ stanza: "main", type: "diff" });
    }).run({ iterations: 3000, warmupIterations: 50 });
  });
});

// ---------------------------------------------------------------------------
// 3. JSONB & Vector Schemas (with Alias Preprocessing & Transforms)
// ---------------------------------------------------------------------------
describe("JSONB & Vector Schema Parsing", () => {
  const jsonbExtractPayload = {
    tableName: "test_jsonb_docs",
    col: "data",
    path: "user.profile.email",
    limit: "10",
  };
  const jsonbPathPayload = {
    table: "test_jsonb_docs",
    column: "data",
    path: "$.items[*].price ? (@ > 10)",
  };
  const vec384 = Array.from({ length: 384 }, (_, i) => i * 0.001);
  const vectorSearchPayload = {
    table: "test_embeddings",
    column: "embedding",
    vector: vec384,
    limit: 10,
  };
  const hybridSearchPayload = {
    table: "test_embeddings",
    vectorColumn: "embedding",
    textColumn: "content",
    vector: vec384,
    query: "postgresql indexing",
    limit: 10,
  };

  test("JsonbExtractSchema.parse(aliased)", async ({ bench }) => {
    await bench("JsonbExtractSchema.parse(aliased)", () => {
      JsonbExtractSchema.parse(jsonbExtractPayload);
    }).run({ iterations: 3000, warmupIterations: 50 });
  });

  test("JsonbPathQuerySchema.parse(jsonpath)", async ({ bench }) => {
    await bench("JsonbPathQuerySchema.parse(jsonpath)", () => {
      JsonbPathQuerySchema.parse(jsonbPathPayload);
    }).run({ iterations: 3000, warmupIterations: 50 });
  });

  test("VectorSearchSchema.parse(384-dim)", async ({ bench }) => {
    await bench("VectorSearchSchema.parse(384-dim)", () => {
      VectorSearchSchema.parse(vectorSearchPayload);
    }).run({ iterations: 2000, warmupIterations: 20 });
  });

  test("HybridSearchSchema.parse(384-dim + FTS)", async ({ bench }) => {
    await bench("HybridSearchSchema.parse(384-dim + FTS)", () => {
      HybridSearchSchema.parse(hybridSearchPayload);
    }).run({ iterations: 2000, warmupIterations: 20 });
  });

  const invalidVectorPayload = { table: "test_embeddings", vector: "not-a-vector" };

  test("VectorSearchSchema.safeParse(invalid vector)", async ({ bench }) => {
    await bench("VectorSearchSchema.safeParse(invalid vector)", () => {
      if (VectorSearchSchema.safeParse(invalidVectorPayload).success) {
        throw new Error("Expected safeParse failure");
      }
    }).run({ iterations: 3000, warmupIterations: 30 });
  });
});
