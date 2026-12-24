/**
 * postgres-mcp - Resource & Prompt Generation Performance Benchmarks
 *
 * Measures resource URI matching, prompt generation, and the
 * overhead of compact tool index / discovery prompt assembly.
 *
 * Run: pnpm run bench
 */

import { describe, test, vi } from "vitest";
import { getPostgresResources } from "../../adapters/postgresql/resources/index.js";
import { getPostgresPrompts } from "../../adapters/postgresql/prompts/index.js";
import type { PostgresAdapter } from "../../adapters/postgresql/postgres-adapter.js";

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

const stubToolDefinitions = Array.from({ length: 260 }, (_, i) => ({
  name: `pg_bench_tool_${String(i)}`,
  description: `Benchmark tool ${String(i)} description for index generation.`,
  group: i % 2 === 0 ? "core" : "performance",
  inputSchema: {},
  handler: () => Promise.resolve({}),
}));

const enabledToolNames = new Set(stubToolDefinitions.map((t) => t.name));

const stubAdapter = {
  executeQuery: () => Promise.resolve({ rows: [] }),
  getToolDefinitions: () => stubToolDefinitions,
  getEnabledToolNames: () => enabledToolNames,
  getConnectedDatabaseName: () => "postgres",
} as unknown as PostgresAdapter;

const resources = getPostgresResources(stubAdapter);
const prompts = getPostgresPrompts(stubAdapter);

// ---------------------------------------------------------------------------
// 1. Resource Catalog & URI Matching
// ---------------------------------------------------------------------------
describe("Resource URI Matching", () => {
  const resourceMap = new Map(resources.map((r) => [r.uri, r]));

  test("getPostgresResources(adapter) catalog build", async ({ bench }) => {
    await bench("getPostgresResources(adapter) catalog build", () => {
      const built = getPostgresResources(stubAdapter);
      if (built.length === 0) throw new Error("Expected non-empty resources");
    }).run({ iterations: 2000, warmupIterations: 20 });
  });

  test("Map.get() single URI match", async ({ bench }) => {
    await bench("Map.get() single URI match", () => {
      const found = resourceMap.get("postgres://schema");
      if (!found) throw new Error("Expected postgres://schema resource");
    }).run({ iterations: 50000, warmupIterations: 500 });
  });

  test("Map.get() miss (unknown URI)", async ({ bench }) => {
    await bench("Map.get() miss (unknown URI)", () => {
      if (resourceMap.get("postgres://nonexistent") !== undefined) {
        throw new Error("Expected miss");
      }
    }).run({ iterations: 50000, warmupIterations: 500 });
  });

  test("list all resources (Array.map → URIs)", async ({ bench }) => {
    await bench(
      "list all resources (Array.map → URIs)",
      () => {
        const uris = resources.map((r) => r.uri);
        if (uris.length === 0) throw new Error("Expected URIs");
      },
    ).run({ iterations: 10000, warmupIterations: 100 });
  });
});

// ---------------------------------------------------------------------------
// 2. Prompt Catalog & Handler Execution
// ---------------------------------------------------------------------------
describe("Prompt Message Assembly", () => {
  const toolIndexPrompt = prompts.find((p) => p.name === "pg_tool_index");

  test("getPostgresPrompts(adapter) catalog build", async ({ bench }) => {
    await bench("getPostgresPrompts(adapter) catalog build", () => {
      const built = getPostgresPrompts(stubAdapter);
      if (built.length === 0) throw new Error("Expected non-empty prompts");
    }).run({ iterations: 2000, warmupIterations: 20 });
  });

  test("pg_tool_index prompt handler", async ({ bench }) => {
    await bench("pg_tool_index prompt handler", async () => {
      if (!toolIndexPrompt) throw new Error("Missing pg_tool_index");
      const res = await toolIndexPrompt.handler({}, {} as never);
      if (res === undefined) throw new Error("Expected prompt result");
    }).run({ iterations: 2000, warmupIterations: 20 });
  });
});
