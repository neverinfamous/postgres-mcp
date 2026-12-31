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
import { PostgresAdapter } from "../../adapters/postgresql/postgres-adapter.js";
import { parsePostgresError } from "../../adapters/postgresql/tools/core/error-parser.js";
import { createAuditInterceptor } from "../../audit/interceptor.js";
import type { AuditLogger } from "../../audit/logger.js";
import { getToolGroup } from "../../filtering/tool-filter.js";
import { metrics } from "../../observability/index.js";
import { extractJsonSchema } from "../../server/schema-extractor.js";
import { stringifyWithTokenEstimate } from "../../utils/tokens.js";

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

afterAll(() => {
  metrics.reset();
});

// ---------------------------------------------------------------------------
// Real PostgresAdapter Tool Registry
// ---------------------------------------------------------------------------
const adapter = new PostgresAdapter();
const allTools = adapter.getToolDefinitions();
const realRegistry = new Map<string, ToolDefinition>(
  allTools.map((def) => [def.name, def]),
);
const toolNames = allTools.slice(0, 28).map((def) => def.name);

// ---------------------------------------------------------------------------
// 1. Tool Lookup by Name
// ---------------------------------------------------------------------------
describe("Tool Lookup by Name", () => {
  test("getToolGroup() single — pg_read_query", async ({ bench }) => {
    await bench("getToolGroup() single — pg_read_query", () => {
      if (getToolGroup("pg_read_query") !== "core") {
        throw new Error("Unexpected tool group for pg_read_query");
      }
    }).run({ iterations: 50000, warmupIterations: 500 });
  });

  test("getToolGroup() x28 tools", async ({ bench }) => {
    await bench("getToolGroup() x28 tools", () => {
      let last: string | undefined;
      for (const name of toolNames) {
        last = getToolGroup(name);
      }
      if (last === undefined) {
        throw new Error("Expected resolved tool group");
      }
    }).run({ iterations: 10000, warmupIterations: 100 });
  });

  test("getToolGroup() unknown tool", async ({ bench }) => {
    await bench("getToolGroup() unknown tool", () => {
      if (getToolGroup("pg_nonexistent_tool") !== undefined) {
        throw new Error("Expected undefined for unknown tool");
      }
    }).run({ iterations: 50000, warmupIterations: 500 });
  });

  test("realRegistry.get() → definition access", async ({ bench }) => {
    await bench("realRegistry.get() → definition access", () => {
      const def = realRegistry.get("pg_read_query");
      if (!def || def.name !== "pg_read_query") {
        throw new Error("Expected pg_read_query definition");
      }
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
      if (exceedsMaxToolInputElements(flatArgs)) {
        throw new Error("Expected flatArgs to stay within bounds");
      }
    }).run({ iterations: 10000, warmupIterations: 100 });
  });

  test("exceedsMaxToolInputElements(nested 500 elements)", async ({
    bench,
  }) => {
    await bench("exceedsMaxToolInputElements(nested 500 elements)", () => {
      if (exceedsMaxToolInputElements(nested500Args)) {
        throw new Error("Expected nested500Args to stay within bounds");
      }
    }).run({ iterations: 3000, warmupIterations: 30 });
  });

  test("exceedsMaxToolInputElements(over-25k early exit)", async ({
    bench,
  }) => {
    await bench("exceedsMaxToolInputElements(over-25k early exit)", () => {
      if (!exceedsMaxToolInputElements(overCapArgs)) {
        throw new Error("Expected overCapArgs to exceed bounds");
      }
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
        const res = await interceptor.around(
          "pg_read_query",
          flatArgs,
          "req-1",
          () => Promise.resolve(okResult),
        );
        if (res !== okResult) throw new Error("Unexpected interceptor result");
      },
    ).run({ iterations: 3000, warmupIterations: 30 });
  });

  test("AuditInterceptor.around(write tool, audited)", async ({ bench }) => {
    await bench("AuditInterceptor.around(write tool, audited)", async () => {
      const res = await interceptor.around(
        "pg_write_query",
        flatArgs,
        "req-2",
        () => Promise.resolve(okResult),
      );
      if (res !== okResult) throw new Error("Unexpected interceptor result");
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
        const out = stringifyWithTokenEstimate({
          progressToken: "token-123",
          progress: 42,
          total: 100,
          message: "Processing row 42 of 100",
        });
        if (out.length === 0) throw new Error("Empty progress payload");
      },
    ).run({ iterations: 10000, warmupIterations: 100 });
  });

  test("10 incremental progress updates", async ({ bench }) => {
    await bench(
      "10 incremental progress updates",
      () => {
        for (let i = 0; i < 10; i++) {
          const out = stringifyWithTokenEstimate({
            progressToken: "token-123",
            progress: i * 10,
            total: 100,
            message: `Step ${String(i + 1)} of 10`,
          });
          if (out.length === 0) throw new Error("Empty progress payload");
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

  test("lookup → serializeWithTokenEstimate", async ({ bench }) => {
    await bench(
      "lookup → serializeWithTokenEstimate",
      () => {
        const def = realRegistry.get("pg_read_query");
        if (def) {
          const out = serializeWithTokenEstimate(samplePayload);
          if (out.length === 0) throw new Error("Empty serialized output");
        }
      },
    ).run({ iterations: 10000, warmupIterations: 100 });
  });

  test("extractJsonSchema() across PostgresAdapter tools (WeakMap cached)", async ({
    bench,
  }) => {
    await bench(
      "extractJsonSchema() across PostgresAdapter tools (WeakMap cached)",
      () => {
        for (const def of allTools) {
          if (!extractJsonSchema(def.inputSchema)) {
            throw new Error(`Missing JSON schema for ${def.name}`);
          }
        }
      },
    ).run({ iterations: 3000, warmupIterations: 30 });
  });

  test("extractJsonSchema() cold (fresh uncached schemas)", async ({
    bench,
  }) => {
    const { z } = await import("zod");
    const strSchema = z.string();
    const optStrSchema = z.string().optional();
    const limitSchema = z.number().int().min(1).max(1000).default(10);
    await bench(
      "extractJsonSchema() cold (fresh uncached schemas)",
      () => {
        const schema = z.object({
          table: strSchema,
          schema: optStrSchema,
          limit: limitSchema,
        });
        const out = extractJsonSchema(schema);
        if (!out) throw new Error("Expected JSON schema");
      },
    ).run({ iterations: 500, warmupIterations: 10 });
  });
});
