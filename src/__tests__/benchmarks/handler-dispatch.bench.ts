/**
 * postgres-mcp - Handler Dispatch Performance Benchmarks
 *
 * Measures the framework overhead between MCP request receipt and
 * handler function invocation: tool lookup, error construction,
 * and progress notification overhead.
 *
 * Run: pnpm run bench
 */

import { afterAll, describe, test, vi } from "vitest";
import type { ToolDefinition } from "../../types/index.js";
import {
  exceedsMaxToolInputElements,
  serializeWithTokenEstimate,
} from "../../adapters/mcp-registry.js";
import { parsePostgresError } from "../../adapters/postgresql/tools/core/error-parser.js";
import { createAuditInterceptor } from "../../audit/interceptor.js";
import type { AuditLogger } from "../../audit/logger.js";
import { getToolGroup } from "../../filtering/tool-filter.js";
import { metrics } from "../../observability/index.js";
import { stringifyWithTokenEstimate } from "../../utils/tokens.js";

const noop = (): void => undefined;

// Suppress logger output
vi.mock("../../utils/logger.js", () => ({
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
}));

afterAll(() => {
  metrics.reset();
});

// ---------------------------------------------------------------------------
// Simulated Tool Registry (Map-based lookup, same pattern as DatabaseAdapter)
// ---------------------------------------------------------------------------
const toolRegistry = new Map<string, ToolDefinition>();
const toolNames = [
  "pg_read_query",
  "pg_write_query",
  "pg_list_tables",
  "pg_describe_table",
  "pg_create_table",
  "pg_drop_table",
  "pg_create_index",
  "pg_get_indexes",
  "pg_upsert",
  "pg_count",
  "pg_exists",
  "pg_batch_insert",
  "pg_truncate",
  "pg_jsonb_extract",
  "pg_jsonb_set",
  "pg_jsonb_merge",
  "pg_jsonb_array_append",
  "pg_vec_search",
  "pg_vec_upsert",
  "pg_distance",
  "pg_spatial_relate",
  "pg_execute_code",
  "pg_transaction_begin",
  "pg_transaction_commit",
  "pg_transaction_rollback",
  "pg_explain_analyze",
  "pg_stat_statements",
  "pg_analyze_db_health",
];

for (const name of toolNames) {
  toolRegistry.set(name, {
    name,
    description: `Tool ${name}`,
    group: "core",
    inputSchema: { type: "object", properties: {} },
    handler: () =>
      Promise.resolve({ content: [{ type: "text" as const, text: "ok" }] }),
  });
}

// ---------------------------------------------------------------------------
// Simulated Handler Map (Map<string, Function>)
// ---------------------------------------------------------------------------
const handlerMap = new Map<string, () => unknown>();
for (const name of toolNames) {
  handlerMap.set(name, () => ({
    content: [{ type: "text", text: JSON.stringify({ success: true }) }],
  }));
}

// ---------------------------------------------------------------------------
// 1. Tool Lookup by Name
// ---------------------------------------------------------------------------
describe("Tool Lookup by Name", () => {
  test("getToolGroup() single — pg_read_query", async ({ bench }) => {
    await bench("getToolGroup() single — pg_read_query", () => {
      return getToolGroup("pg_read_query");
    }).run({ iterations: 50000, warmupIterations: 500 });
  });

  test("getToolGroup() x28 tools", async ({ bench }) => {
    await bench("getToolGroup() x28 tools", () => {
      let last: string | undefined;
      for (const name of toolNames) {
        last = getToolGroup(name);
      }
      return last;
    }).run({ iterations: 10000, warmupIterations: 100 });
  });

  test("Map.has() unknown tool", async ({ bench }) => {
    await bench("Map.has() unknown tool", () => {
      return handlerMap.has("pg_nonexistent_tool");
    }).run({ iterations: 50000, warmupIterations: 500 });
  });

  test("toolRegistry.get() → definition access", async ({ bench }) => {
    await bench("toolRegistry.get() → definition access", () => {
      const def = toolRegistry.get("pg_read_query");
      return def ? `${def.name}:${def.group}` : undefined;
    }).run({ iterations: 30000, warmupIterations: 300 });
  });
});

// ---------------------------------------------------------------------------
// 2. Pre-Dispatch Input Bounds, PG Error Parser & Audit Interceptor
// ---------------------------------------------------------------------------
describe("Pre-Dispatch Bounds, Error Parser & Audit Interceptor", () => {
  const flatArgs = { sql: "SELECT * FROM users WHERE id = $1", params: [1] };
  const nested500Args = {
    rows: Array.from({ length: 100 }, (_, i) => ({
      id: i,
      name: `row_${String(i)}`,
      active: true,
      tags: ["a", "b"],
    })),
  };
  const overCapArgs = {
    items: Array.from({ length: 25_010 }, (_, i) => i),
  };

  const pgUndefinedTableErr = Object.assign(
    new Error('relation "missing_table" does not exist'),
    { code: "42P01" },
  );
  const pgUniqueErr = Object.assign(
    new Error('duplicate key value violates unique constraint "users_pkey"'),
    { code: "23505" },
  );
  const genericErr = new Error("Generic failure");

  const noopAuditLogger = {
    config: { auditReads: false },
    log: () => undefined,
  } as unknown as AuditLogger;
  const interceptor = createAuditInterceptor(noopAuditLogger);
  const okResult = { rows: [{ id: 1 }], rowCount: 1 };

  test("exceedsMaxToolInputElements(flat args)", async ({ bench }) => {
    await bench("exceedsMaxToolInputElements(flat args)", () => {
      exceedsMaxToolInputElements(flatArgs);
    }).run({ iterations: 10000, warmupIterations: 100 });
  });

  test("exceedsMaxToolInputElements(nested 500 elements)", async ({
    bench,
  }) => {
    await bench("exceedsMaxToolInputElements(nested 500 elements)", () => {
      exceedsMaxToolInputElements(nested500Args);
    }).run({ iterations: 3000, warmupIterations: 30 });
  });

  test("exceedsMaxToolInputElements(over-25k early exit)", async ({
    bench,
  }) => {
    await bench("exceedsMaxToolInputElements(over-25k early exit)", () => {
      exceedsMaxToolInputElements(overCapArgs);
    }).run({ iterations: 500, warmupIterations: 10 });
  });

  test("parsePostgresError(42P01, 23505, generic)", async ({ bench }) => {
    await bench("parsePostgresError(42P01, 23505, generic)", () => {
      for (const err of [pgUndefinedTableErr, pgUniqueErr, genericErr]) {
        let threw = false;
        try {
          parsePostgresError(err, { tool: "pg_read_query" });
        } catch {
          threw = true;
        }
        if (!threw) {
          throw new Error("Expected parsePostgresError to throw");
        }
      }
    }).run({ iterations: 3000, warmupIterations: 30 });
  });

  test("AuditInterceptor.around(read tool, auditReads=false)", async ({
    bench,
  }) => {
    await bench(
      "AuditInterceptor.around(read tool, auditReads=false)",
      async () => {
        await interceptor.around("pg_read_query", flatArgs, "req-1", () =>
          Promise.resolve(okResult),
        );
      },
    ).run({ iterations: 3000, warmupIterations: 30 });
  });

  test("AuditInterceptor.around(write tool, audited)", async ({ bench }) => {
    await bench("AuditInterceptor.around(write tool, audited)", async () => {
      await interceptor.around("pg_write_query", flatArgs, "req-2", () =>
        Promise.resolve(okResult),
      );
    }).run({ iterations: 3000, warmupIterations: 30 });
  });
});

// ---------------------------------------------------------------------------
// 3. Progress Notification Overhead
// ---------------------------------------------------------------------------
describe("Progress Notification Overhead", () => {
  test("construct + serialize progress payload", async ({ bench }) => {
    await bench(
      "construct + serialize progress payload",
      () => {
        void stringifyWithTokenEstimate({
          progressToken: "token-123",
          progress: 42,
          total: 100,
          message: "Processing row 42 of 100",
        });
      },
    ).run({ iterations: 10000, warmupIterations: 100 });
  });

  test("10 incremental progress updates", async ({ bench }) => {
    await bench(
      "10 incremental progress updates",
      () => {
        for (let i = 0; i < 10; i++) {
          void stringifyWithTokenEstimate({
            progressToken: "token-123",
            progress: i * 10,
            total: 100,
            message: `Step ${String(i + 1)} of 10`,
          });
        }
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
  });
});

// ---------------------------------------------------------------------------
// 4. Full Handler Wrapper Pipeline
// ---------------------------------------------------------------------------
describe("Handler Wrapper Pipeline", () => {
  const samplePayload = { success: true, rows: [{ id: 1, name: "alice" }], count: 1 };

  test("lookup → handler → serializeWithTokenEstimate", async ({ bench }) => {
    await bench(
      "lookup → handler → serializeWithTokenEstimate",
      () => {
        const def = toolRegistry.get("pg_read_query");
        if (def) {
          void serializeWithTokenEstimate(samplePayload);
        }
      },
    ).run({ iterations: 10000, warmupIterations: 100 });
  });

  test("tool definition list generation (Array.from registry)", async ({
    bench,
  }) => {
    await bench(
      "tool definition list generation (Array.from registry)",
      () => {
        const definitions = Array.from(toolRegistry.values()).map((def) => ({
          name: def.name,
          description: def.description,
          inputSchema: def.inputSchema,
        }));
        void definitions.length;
      },
    ).run({ iterations: 3000, warmupIterations: 30 });
  });
});
