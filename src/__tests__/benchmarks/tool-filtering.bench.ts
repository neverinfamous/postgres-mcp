/**
 * postgres-mcp - Tool Filtering & Registration Performance Benchmarks
 *
 * Measures filter parsing, tool registration, and definition caching.
 *
 * Run: pnpm run bench
 */

import { describe, test, vi } from "vitest";
import {
  parseToolFilter,
  getAllToolNames,
  getToolGroup,
  getFilterSummary,
  TOOL_GROUPS,
} from "../../filtering/tool-filter.js";
import type { ToolGroup } from "../../types/index.js";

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
// 1. Filter Parsing
// ---------------------------------------------------------------------------
describe("parseToolFilter()", () => {
  test("no filter (all tools)", async ({ bench }) => {
    await bench(
      "no filter (all tools)",
      () => {
        const cfg = parseToolFilter(undefined);
        if (cfg.enabledTools.size === 0) throw new Error("Expected tools");
        return cfg;
      },
    ).run({ iterations: 2000, warmupIterations: 20 });
  });

  test('simple shortcut ("starter")', async ({ bench }) => {
    await bench(
      'simple shortcut ("starter")',
      () => {
        const cfg = parseToolFilter("starter");
        if (cfg.enabledTools.size === 0) throw new Error("Expected tools");
        return cfg;
      },
    ).run({ iterations: 2000, warmupIterations: 20 });
  });

  test("complex filter expression", async ({ bench }) => {
    await bench(
      "complex filter expression",
      () => {
        const cfg = parseToolFilter("starter,+text,+vector,-pg_drop_table,-pg_truncate");
        if (cfg.enabledTools.size === 0) throw new Error("Expected tools");
        return cfg;
      },
    ).run({ iterations: 2000, warmupIterations: 20 });
  });

  test('codemode-only filter ("codemode")', async ({ bench }) => {
    await bench(
      'codemode-only filter ("codemode")',
      () => {
        const cfg = parseToolFilter("codemode");
        if (cfg.enabledTools.size === 0) throw new Error("Expected tools");
        return cfg;
      },
    ).run({ iterations: 2000, warmupIterations: 20 });
  });

  test("exclusion-mode filter (-vector,-postgis,...)", async ({ bench }) => {
    await bench(
      "exclusion-mode filter (-vector,-postgis,...)",
      () => {
        const cfg = parseToolFilter("-vector,-postgis,-cron,-partman,-kcache,-ltree");
        if (cfg.enabledTools.size === 0) throw new Error("Expected tools");
        return cfg;
      },
    ).run({ iterations: 2000, warmupIterations: 20 });
  });
});

// ---------------------------------------------------------------------------
// 2. Lookup Operations
// ---------------------------------------------------------------------------
describe("Lookup Operations", () => {
  // Prime caches before benchmarks
  getAllToolNames();

  test("getAllToolNames() (cached)", async ({ bench }) => {
    await bench(
      "getAllToolNames() (cached)",
      () => {
        const names = getAllToolNames();
        if (names.length === 0) throw new Error("Expected tool names");
        return names;
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
  });

  // Prime the cache
  getToolGroup("pg_read_query");

  test("getToolGroup() x4 lookups", async ({ bench }) => {
    await bench(
      "getToolGroup() x4 lookups",
      () => {
        const g1 = getToolGroup("pg_read_query");
        const g2 = getToolGroup("pg_jsonb_extract");
        const g3 = getToolGroup("pg_vector_search");
        const g4 = getToolGroup("pg_execute_code");
        return g1 ?? g2 ?? g3 ?? g4;
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
  });
});

// ---------------------------------------------------------------------------
// 3. Filter Summary & Catalog
// ---------------------------------------------------------------------------
describe("Filter Summary", () => {
  const config = parseToolFilter("starter");

  test("getFilterSummary() for starter", async ({ bench }) => {
    await bench(
      "getFilterSummary() for starter",
      () => {
        getFilterSummary(config);
      },
    ).run({ iterations: 1000, warmupIterations: 10 });
  });

  const fullConfig = parseToolFilter(undefined);

  test("getFilterSummary() for full catalog", async ({ bench }) => {
    await bench("getFilterSummary() for full catalog", () => {
      getFilterSummary(fullConfig);
    }).run({ iterations: 1000, warmupIterations: 10 });
  });
});
