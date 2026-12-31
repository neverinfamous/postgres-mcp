/**
 * postgres-mcp - Introspection & Migration Schema Parsing Benchmarks
 *
 * Measures parsing performance for introspection and migration input schemas,
 * covering z.preprocess transforms, alias resolution, coercion, and
 * validation failure rejection speed.
 *
 * Run: pnpm run bench
 */

import { describe, test, vi } from "vitest";
import {
  DependencyGraphSchema,
  TopologicalSortSchema,
  CascadeSimulatorSchema,
  SchemaSnapshotSchema,
  ConstraintAnalysisSchema,
  MigrationRisksSchema,
} from "../../adapters/postgresql/schemas/introspection/index.js";

import {
  MigrationInitSchema,
  MigrationRecordSchema,
  MigrationApplySchema,
  MigrationRollbackSchema,
  MigrationHistorySchema,
  MigrationStatusSchema,
} from "../../adapters/postgresql/schemas/migration/input.js";

// Suppress logger output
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
// 1. Simple Introspection Schemas (no transforms)
// ---------------------------------------------------------------------------
describe("Simple Introspection Schema Parsing", () => {
  test("DependencyGraphSchema.parse(defaults)", async ({ bench }) => {
    await bench(
      "DependencyGraphSchema.parse(defaults)",
      () => {
        DependencyGraphSchema.parse({});
      },
    ).run({ iterations: 5000, warmupIterations: 100 });
  });

  test("DependencyGraphSchema.parse(with schema)", async ({ bench }) => {
    await bench(
      "DependencyGraphSchema.parse(with schema)",
      () => {
        DependencyGraphSchema.parse({
          schema: "public",
          includeRowCounts: true,
        });
      },
    ).run({ iterations: 5000, warmupIterations: 100 });
  });

  test("TopologicalSortSchema.parse(create direction)", async ({ bench }) => {
    await bench(
      "TopologicalSortSchema.parse(create direction)",
      () => {
        TopologicalSortSchema.parse({ direction: "create" });
      },
    ).run({ iterations: 5000, warmupIterations: 100 });
  });

  test("MigrationInitSchema.parse(defaults)", async ({ bench }) => {
    await bench(
      "MigrationInitSchema.parse(defaults)",
      () => {
        MigrationInitSchema.parse({});
      },
    ).run({ iterations: 5000, warmupIterations: 100 });
  });
});

// ---------------------------------------------------------------------------
// 2. Transform Schemas (z.preprocess with aliasing)
// ---------------------------------------------------------------------------
describe("Transform Schema Parsing (z.preprocess)", () => {
  test('CascadeSimulatorSchema.parse(string shorthand "users")', async ({
    bench,
  }) => {
    await bench(
      'CascadeSimulatorSchema.parse(string shorthand "users")',
      () => {
        CascadeSimulatorSchema.parse("users");
      },
    ).run({ iterations: 3000, warmupIterations: 50 });
  });

  test("CascadeSimulatorSchema.parse(object with schema.table)", async ({
    bench,
  }) => {
    await bench(
      "CascadeSimulatorSchema.parse(object with schema.table)",
      () => {
        CascadeSimulatorSchema.parse({
          table: "public.orders",
          operation: "DELETE",
        });
      },
    ).run({ iterations: 3000, warmupIterations: 50 });
  });

  test("ConstraintAnalysisSchema.parse(with schema.table split)", async ({
    bench,
  }) => {
    await bench(
      "ConstraintAnalysisSchema.parse(with schema.table split)",
      () => {
        ConstraintAnalysisSchema.parse({ table: "public.users" });
      },
    ).run({ iterations: 3000, warmupIterations: 50 });
  });

  test("MigrationRisksSchema.parse(statement → statements alias)", async ({
    bench,
  }) => {
    await bench(
      "MigrationRisksSchema.parse(statement → statements alias)",
      () => {
        MigrationRisksSchema.parse({
          statement: "ALTER TABLE users ADD COLUMN bio TEXT",
        });
      },
    ).run({ iterations: 3000, warmupIterations: 50 });
  });

  test("MigrationRisksSchema.parse(3 statements)", async ({ bench }) => {
    await bench(
      "MigrationRisksSchema.parse(3 statements)",
      () => {
        MigrationRisksSchema.parse({
          statements: [
            "ALTER TABLE users ADD COLUMN bio TEXT",
            "DROP TABLE old_users",
            "CREATE INDEX CONCURRENTLY idx_bio ON users(bio)",
          ],
        });
      },
    ).run({ iterations: 2000, warmupIterations: 50 });
  });

  test("SchemaSnapshotSchema.parse(with sections + compact)", async ({
    bench,
  }) => {
    await bench(
      "SchemaSnapshotSchema.parse(with sections + compact)",
      () => {
        SchemaSnapshotSchema.parse({
          sections: ["tables", "indexes", "constraints"],
          compact: true,
        });
      },
    ).run({ iterations: 3000, warmupIterations: 50 });
  });
});

// ---------------------------------------------------------------------------
// 3. Migration Tool Schemas (required fields + coercion)
// ---------------------------------------------------------------------------
describe("Migration Schema Parsing", () => {
  test("MigrationRecordSchema.parse(full payload)", async ({ bench }) => {
    await bench(
      "MigrationRecordSchema.parse(full payload)",
      () => {
        MigrationRecordSchema.parse({
          version: "1.0.0",
          description: "Add users table",
          migrationSql: "CREATE TABLE users (id SERIAL PRIMARY KEY, name TEXT)",
          rollbackSql: "DROP TABLE users",
          sourceSystem: "agent",
        });
      },
    ).run({ iterations: 3000, warmupIterations: 50 });
  });

  test("MigrationApplySchema.parse(minimal required)", async ({ bench }) => {
    await bench(
      "MigrationApplySchema.parse(minimal required)",
      () => {
        MigrationApplySchema.parse({
          version: "2.0.0",
          migrationSql: "ALTER TABLE users ADD COLUMN email TEXT",
        });
      },
    ).run({ iterations: 3000, warmupIterations: 50 });
  });

  test("MigrationRollbackSchema.parse(by version)", async ({ bench }) => {
    await bench(
      "MigrationRollbackSchema.parse(by version)",
      () => {
        MigrationRollbackSchema.parse({ version: "1.0.0", dryRun: true });
      },
    ).run({ iterations: 5000, warmupIterations: 100 });
  });

  test("MigrationHistorySchema.parse(with coerced limit/offset)", async ({
    bench,
  }) => {
    await bench(
      "MigrationHistorySchema.parse(with coerced limit/offset)",
      () => {
        MigrationHistorySchema.parse({
          limit: "25",
          offset: "10",
          status: "applied",
        });
      },
    ).run({ iterations: 3000, warmupIterations: 50 });
  });

  test("MigrationStatusSchema.parse(defaults)", async ({ bench }) => {
    await bench(
      "MigrationStatusSchema.parse(defaults)",
      () => {
        MigrationStatusSchema.parse({});
      },
    ).run({ iterations: 5000, warmupIterations: 100 });
  });
});

// ---------------------------------------------------------------------------
// 4. Validation Failure Paths
// ---------------------------------------------------------------------------
describe("Validation Failure Paths (Introspection & Migration)", () => {
  const missingVersion = { migrationSql: "CREATE TABLE test (id INT)" };
  const missingSql = { version: "1.0.0" };
  const emptyObj = {};
  const wrongConstraint = { table: 123, checks: "not-an-array" };

  test("MigrationRecordSchema.safeParse(missing version)", async ({ bench }) => {
    await bench(
      "MigrationRecordSchema.safeParse(missing version)",
      () => {
        if (MigrationRecordSchema.safeParse(missingVersion).success) {
          throw new Error("Expected safeParse failure");
        }
      },
    ).run({ iterations: 3000, warmupIterations: 50 });
  });

  test("MigrationRecordSchema.safeParse(missing migrationSql)", async ({
    bench,
  }) => {
    await bench(
      "MigrationRecordSchema.safeParse(missing migrationSql)",
      () => {
        if (MigrationRecordSchema.safeParse(missingSql).success) {
          throw new Error("Expected safeParse failure");
        }
      },
    ).run({ iterations: 3000, warmupIterations: 50 });
  });

  test("MigrationApplySchema.safeParse(empty object)", async ({ bench }) => {
    await bench(
      "MigrationApplySchema.safeParse(empty object)",
      () => {
        if (MigrationApplySchema.safeParse(emptyObj).success) {
          throw new Error("Expected safeParse failure");
        }
      },
    ).run({ iterations: 3000, warmupIterations: 50 });
  });

  test("CascadeSimulatorSchema.safeParse(wrong type — number)", async ({
    bench,
  }) => {
    await bench(
      "CascadeSimulatorSchema.safeParse(wrong type — number)",
      () => {
        if (CascadeSimulatorSchema.safeParse(42).success) {
          throw new Error("Expected safeParse failure");
        }
      },
    ).run({ iterations: 3000, warmupIterations: 50 });
  });

  test("MigrationRisksSchema.safeParse(empty object)", async ({ bench }) => {
    await bench(
      "MigrationRisksSchema.safeParse(empty object)",
      () => {
        if (MigrationRisksSchema.safeParse(emptyObj).success) {
          throw new Error("Expected safeParse failure");
        }
      },
    ).run({ iterations: 3000, warmupIterations: 50 });
  });

  test("ConstraintAnalysisSchema.safeParse(wrong param types)", async ({
    bench,
  }) => {
    await bench(
      "ConstraintAnalysisSchema.safeParse(wrong param types)",
      () => {
        if (ConstraintAnalysisSchema.safeParse(wrongConstraint).success) {
          throw new Error("Expected safeParse failure");
        }
      },
    ).run({ iterations: 3000, warmupIterations: 50 });
  });
});
