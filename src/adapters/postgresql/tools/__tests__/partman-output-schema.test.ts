/**
 * Contract tests validating every pg_partman tool handler response against its
 * declared MCP outputSchema across success, edge, and structured-error paths.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import type { ToolDefinition } from "../../../../types/index.js";
import {
  createMockPostgresAdapter,
  createMockRequestContext,
} from "../../../../__tests__/mocks/index.js";
import { getPartmanTools } from "../partman/index.js";

function assertMatchesOutputSchema(
  tool: ToolDefinition,
  result: unknown,
  expectedSuccess: boolean,
): Record<string, unknown> {
  expect(tool.outputSchema, `${tool.name} missing outputSchema`).toBeDefined();
  const parsed = tool.outputSchema!.safeParse(result);
  if (!parsed.success) {
    throw new Error(
      `${tool.name} outputSchema validation failed: ${parsed.error.message}\nPayload: ${JSON.stringify(result)}`,
    );
  }
  const data = parsed.data as Record<string, unknown>;
  expect(data["success"]).toBe(expectedSuccess);
  return data;
}

describe("pg_partman outputSchema contracts", () => {
  let mockAdapter: ReturnType<typeof createMockPostgresAdapter>;
  let tools: ToolDefinition[];
  let mockContext: ReturnType<typeof createMockRequestContext>;

  const findTool = (name: string): ToolDefinition => {
    const tool = tools.find((t) => t.name === name);
    expect(tool, `Missing tool ${name}`).toBeDefined();
    return tool!;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter = createMockPostgresAdapter();
    tools = getPartmanTools(mockAdapter as unknown as PostgresAdapter);
    mockContext = createMockRequestContext();
  });

  it("registers 10 tools and every tool declares an outputSchema", () => {
    expect(tools).toHaveLength(10);
    for (const tool of tools) {
      expect(tool.outputSchema, `${tool.name} missing outputSchema`).toBeDefined();
    }
  });

  it("validates pg_partman_create_extension success and error responses", async () => {
    const tool = findTool("pg_partman_create_extension");
    mockAdapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ "?column?": 1 }] })
      .mockResolvedValueOnce({ rows: [] });
    assertMatchesOutputSchema(tool, await tool.handler({}, mockContext), true);

    mockAdapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ "?column?": 1 }] })
      .mockRejectedValueOnce(new Error("permission denied"));
    assertMatchesOutputSchema(tool, await tool.handler({}, mockContext), false);
  });

  it("validates pg_partman_create_parent success, deprecated interval, and validation error", async () => {
    const tool = findTool("pg_partman_create_parent");
    mockAdapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ "?column?": 1 }] })
      .mockResolvedValueOnce({ rows: [{ table_schema: "partman" }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    assertMatchesOutputSchema(
      tool,
      await tool.handler(
        { parentTable: "public.events", controlColumn: "created_at", interval: "1 month" },
        mockContext,
      ),
      true,
    );

    assertMatchesOutputSchema(
      tool,
      await tool.handler(
        { parentTable: "public.events", controlColumn: "created_at", interval: "daily" },
        mockContext,
      ),
      false,
    );

    assertMatchesOutputSchema(tool, await tool.handler({}, mockContext), false);
  });

  it("validates pg_partman_run_maintenance single, all-partial/orphaned, and aborted", async () => {
    const tool = findTool("pg_partman_run_maintenance");
    mockAdapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ table_schema: "partman" }] })
      .mockResolvedValueOnce({ rows: [{ "?column?": 1 }] })
      .mockResolvedValueOnce({ rows: [{ "?column?": 1 }] })
      .mockResolvedValueOnce({ rows: [] });
    assertMatchesOutputSchema(
      tool,
      await tool.handler({ parentTable: "public.events" }, mockContext),
      true,
    );

    mockAdapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ table_schema: "partman" }] })
      .mockResolvedValueOnce({
        rows: [
          { parent_table: "public.events", table_exists: true },
          { parent_table: "public.orphan", table_exists: false },
          { parent_table: "public.broken", table_exists: true },
        ],
      })
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(new Error("boom"));
    assertMatchesOutputSchema(tool, await tool.handler({}, mockContext), true);

    const abortedController = new AbortController();
    abortedController.abort();
    const abortedContext = {
      ...createMockRequestContext(),
      progressToken: "abort-tok",
      sendNotification: vi.fn().mockResolvedValue(undefined),
      signal: abortedController.signal,
    };
    mockAdapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ table_schema: "partman" }] })
      .mockResolvedValueOnce({
        rows: [{ parent_table: "public.events", table_exists: true }],
      });
    const abortedRes = assertMatchesOutputSchema(
      tool,
      await tool.handler({}, abortedContext),
      false,
    );
    expect(abortedRes["aborted"]).toBe(true);
    expect(abortedRes["unprocessed"]).toBe(1);
  });

  it("validates pg_partman_show_partitions truncated success and error", async () => {
    const tool = findTool("pg_partman_show_partitions");
    mockAdapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ table_schema: "partman" }] })
      .mockResolvedValueOnce({ rows: [{ "?column?": 1 }] })
      .mockResolvedValueOnce({ rows: [{ "?column?": 1 }] })
      .mockResolvedValueOnce({
        rows: [
          {
            partition_schemaname: "public",
            partition_tablename: "events_p2026_01",
            _total_count: 5,
          },
        ],
      });
    assertMatchesOutputSchema(
      tool,
      await tool.handler({ parentTable: "public.events", limit: 1 }, mockContext),
      true,
    );

    assertMatchesOutputSchema(tool, await tool.handler({}, mockContext), false);
  });

  it("validates pg_partman_show_config orphaned/truncated success and missing config error", async () => {
    const tool = findTool("pg_partman_show_config");
    mockAdapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ table_schema: "partman" }] })
      .mockResolvedValueOnce({
        rows: [{ column_name: "parent_table" }, { column_name: "premake" }],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            parent_table: "public.events",
            premake: 4,
            orphaned: true,
            _total_count: 3,
            _orphaned_count: 1,
          },
        ],
      });
    assertMatchesOutputSchema(tool, await tool.handler({ limit: 1 }, mockContext), true);

    mockAdapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ table_schema: "partman" }] })
      .mockResolvedValueOnce({ rows: [{ "?column?": 1 }] })
      .mockResolvedValueOnce({ rows: [{ column_name: "parent_table" }] })
      .mockResolvedValueOnce({ rows: [] });
    assertMatchesOutputSchema(
      tool,
      await tool.handler({ parentTable: "public.unmanaged" }, mockContext),
      false,
    );
  });

  it("validates pg_partman_check_default with default, without default, and error", async () => {
    const tool = findTool("pg_partman_check_default");
    mockAdapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ "?column?": 1 }] })
      .mockResolvedValueOnce({ rows: [{ default_partition: "events_default", schema: "public" }] })
      .mockResolvedValueOnce({ rows: [{ count: 2 }] });
    assertMatchesOutputSchema(
      tool,
      await tool.handler({ parentTable: "public.events" }, mockContext),
      true,
    );

    mockAdapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ "?column?": 1 }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ relkind: "p" }] });
    assertMatchesOutputSchema(
      tool,
      await tool.handler({ parentTable: "public.events" }, mockContext),
      true,
    );

    assertMatchesOutputSchema(tool, await tool.handler({}, mockContext), false);
  });

  it("validates pg_partman_partition_data success and error", async () => {
    const tool = findTool("pg_partman_partition_data");
    mockAdapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ "?column?": 1 }] })
      .mockResolvedValueOnce({ rows: [{ table_schema: "partman" }] })
      .mockResolvedValueOnce({ rows: [{ control: "created_at", epoch: "none" }] })
      .mockResolvedValueOnce({ rows: [{ default_partition: "events_default", schema: "public" }] })
      .mockResolvedValueOnce({ rows: [{ count: 10 }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ count: 0 }] });
    assertMatchesOutputSchema(
      tool,
      await tool.handler({ parentTable: "public.events" }, mockContext),
      true,
    );

    assertMatchesOutputSchema(tool, await tool.handler({}, mockContext), false);
  });

  it("validates pg_partman_set_retention set, disable, and error", async () => {
    const tool = findTool("pg_partman_set_retention");
    mockAdapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ table_schema: "partman" }] })
      .mockResolvedValueOnce({
        rows: [{ partition_type: "range", retention_keep_table: true }],
        rowsAffected: 1,
      });
    assertMatchesOutputSchema(
      tool,
      await tool.handler(
        { parentTable: "public.events", retention: "30 days", retentionKeepTable: true },
        mockContext,
      ),
      true,
    );

    mockAdapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ table_schema: "partman" }] })
      .mockResolvedValueOnce({ rows: [], rowsAffected: 1 });
    assertMatchesOutputSchema(
      tool,
      await tool.handler({ parentTable: "public.events", retention: null }, mockContext),
      true,
    );

    assertMatchesOutputSchema(tool, await tool.handler({}, mockContext), false);
  });

  it("validates pg_partman_undo_partition success and error", async () => {
    const tool = findTool("pg_partman_undo_partition");
    mockAdapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ table_schema: "partman" }] })
      .mockResolvedValueOnce({ rows: [{ "?column?": 1 }] })
      .mockResolvedValueOnce({ rows: [{ "?column?": 1 }] })
      .mockResolvedValueOnce({ rows: [] });
    assertMatchesOutputSchema(
      tool,
      await tool.handler(
        { parentTable: "public.events", targetTable: "public.events_archive" },
        mockContext,
      ),
      true,
    );

    assertMatchesOutputSchema(tool, await tool.handler({}, mockContext), false);
  });

  it("validates pg_partman_analyze_partition_health healthy, partial, warnings, issues_found, and error", async () => {
    const tool = findTool("pg_partman_analyze_partition_health");
    const mockHealthCase = (
      automaticMaintenance: string,
      exists: boolean,
      partitionCount: number,
      totalCount: number,
    ): void => {
      mockAdapter.executeQuery
        .mockResolvedValueOnce({ rows: [{ table_schema: "partman" }] })
        .mockResolvedValueOnce({
          rows: [
            {
              parent_table: "public.events",
              premake: 4,
              automatic_maintenance: automaticMaintenance,
              _total_count: totalCount,
            },
          ],
        })
        .mockResolvedValueOnce({
          rows: [
            {
              parent_table: "public.events",
              exists,
              partition_count: partitionCount,
              default_schema: null,
              default_partition: null,
              default_live_tuples: 0,
            },
          ],
        });
    };

    mockHealthCase("on", true, 4, 1);
    const healthy = assertMatchesOutputSchema(tool, await tool.handler({}, mockContext), true);
    expect((healthy["summary"] as Record<string, unknown>)["overallHealth"]).toBe("healthy");

    mockHealthCase("on", true, 4, 10);
    const partial = assertMatchesOutputSchema(
      tool,
      await tool.handler({ limit: 1 }, mockContext),
      true,
    );
    expect((partial["summary"] as Record<string, unknown>)["overallHealth"]).toBe("partial");

    mockHealthCase("off", true, 4, 1);
    const warnings = assertMatchesOutputSchema(tool, await tool.handler({}, mockContext), true);
    expect((warnings["summary"] as Record<string, unknown>)["overallHealth"]).toBe("warnings");

    mockHealthCase("on", false, 0, 1);
    const issues = assertMatchesOutputSchema(tool, await tool.handler({}, mockContext), true);
    expect((issues["summary"] as Record<string, unknown>)["overallHealth"]).toBe("issues_found");

    mockAdapter.executeQuery.mockRejectedValueOnce(new Error("partman missing"));
    assertMatchesOutputSchema(tool, await tool.handler({}, mockContext), false);
  });
});
