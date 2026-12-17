/**
 * postgres-mcp - Tool Filtering & Registration Performance Benchmarks
 *
 * Measures filter parsing, tool registration, and definition caching.
 *
 * Run: npm run bench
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
// 1. Filter Parsing
// ---------------------------------------------------------------------------
describe("parseToolFilter()", () => {
  test("no filter (all tools)", async ({ bench }) => {
    await bench(
      "no filter (all tools)",
      () => {
        parseToolFilter(undefined);
      },
    ).run({ iterations: 2000, warmupIterations: 20 });
  });

  test('simple shortcut ("starter")', async ({ bench }) => {
    await bench(
      'simple shortcut ("starter")',
      () => {
        parseToolFilter("starter");
      },
    ).run({ iterations: 2000, warmupIterations: 20 });
  });

  test("complex filter expression", async ({ bench }) => {
    await bench(
      "complex filter expression",
      () => {
        parseToolFilter("starter,+text,+vector,-pg_drop_table,-pg_truncate");
      },
    ).run({ iterations: 2000, warmupIterations: 20 });
  });

  test('codemode-only filter ("codemode")', async ({ bench }) => {
    await bench(
      'codemode-only filter ("codemode")',
      () => {
        parseToolFilter("codemode");
      },
    ).run({ iterations: 2000, warmupIterations: 20 });
  });

  test("exclusion-mode filter (-vector,-postgis,...)", async ({ bench }) => {
    await bench(
      "exclusion-mode filter (-vector,-postgis,...)",
      () => {
        parseToolFilter("-vector,-postgis,-cron,-partman,-kcache,-ltree");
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
        getAllToolNames();
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
  });

  test("getAllToolNames() (cold, fresh parse)", async ({ bench }) => {
    await bench(
      "getAllToolNames() (cold, fresh parse)",
      () => {
        // Parse from scratch to simulate cold path
        parseToolFilter(undefined);
      },
    ).run({ iterations: 500, warmupIterations: 10 });
  });

  // Prime the cache
  getToolGroup("pg_read_query");

  test("getToolGroup() x4 lookups", async ({ bench }) => {
    await bench(
      "getToolGroup() x4 lookups",
      () => {
        getToolGroup("pg_read_query");
        getToolGroup("pg_jsonb_extract");
        getToolGroup("pg_vector_search");
        getToolGroup("pg_execute_code");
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

  test("getToolGroupInfo() catalog (inline)", async ({ bench }) => {
    await bench(
      "getToolGroupInfo() catalog (inline)",
      () => {
        Object.entries(TOOL_GROUPS).map(([group, tools]) => ({
          group: group as ToolGroup,
          count: tools.length,
          tools,
        }));
      },
    ).run({ iterations: 2000, warmupIterations: 20 });
  });
});
