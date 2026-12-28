/**
 * Universal contract tests verifying all 320 PostgreSQL MCP tools declare an
 * outputSchema that accepts standard ErrorResponseFields and real handler error payloads.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { PostgresAdapter } from "../adapters/postgresql/postgres-adapter.js";
import {
  buildPostgresToolDefinitions,
  getSupportedPostgresToolGroups,
} from "../adapters/postgresql/tool-registry.js";
import {
  createMockPostgresAdapter,
  createMockRequestContext,
} from "./mocks/index.js";

const SAMPLE_ERROR_RESPONSE = {
  success: false,
  error: "Simulated database error",
  code: "QUERY_ERROR",
  category: "query",
  recoverable: false,
  suggestion: "Check query syntax",
};

describe("320-tool outputSchema contracts", () => {
  let mockAdapter: ReturnType<typeof createMockPostgresAdapter>;
  let mockContext: ReturnType<typeof createMockRequestContext>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter = createMockPostgresAdapter();
    mockContext = createMockRequestContext();
  });

  it("registers all 320 tools across all 29 supported groups with outputSchema defined", () => {
    const tools = buildPostgresToolDefinitions(
      mockAdapter as unknown as PostgresAdapter,
      null,
    );
    const expectedGroups = getSupportedPostgresToolGroups();
    const observedGroups = new Set(tools.map((t) => t.group));

    expect(expectedGroups).toHaveLength(29);
    expect(tools).toHaveLength(320);
    for (const group of expectedGroups) {
      expect(observedGroups.has(group), `Missing tool group ${group}`).toBe(true);
    }
    const missingSchema = tools
      .filter((t) => t.outputSchema === undefined)
      .map((t) => t.name);
    expect(missingSchema).toEqual([]);
  });

  it("accepts standard ErrorResponseFields payload on all 320 outputSchemas", () => {
    const tools = buildPostgresToolDefinitions(
      mockAdapter as unknown as PostgresAdapter,
      null,
    );
    const failures: string[] = [];

    for (const tool of tools) {
      const parsed = tool.outputSchema?.safeParse(SAMPLE_ERROR_RESPONSE);
      if (parsed === undefined || !parsed.success) {
        failures.push(
          `${tool.name}: ${parsed === undefined ? "missing schema" : parsed.error.message}`,
        );
      }
    }

    expect(failures).toEqual([]);
  });

  it("validates live error-path handler responses against outputSchema for all 320 tools", async () => {
    const dbError = new Error("simulated db failure");
    mockAdapter.executeQuery.mockRejectedValue(dbError);
    mockAdapter.executeReadQuery.mockRejectedValue(dbError);
    mockAdapter.executeWriteQuery.mockRejectedValue(dbError);
    mockAdapter.listTables.mockRejectedValue(dbError);
    mockAdapter.describeTable.mockRejectedValue(dbError);
    mockAdapter.listSchemas.mockRejectedValue(dbError);
    mockAdapter.getTableIndexes.mockRejectedValue(dbError);

    const tools = buildPostgresToolDefinitions(
      mockAdapter as unknown as PostgresAdapter,
      null,
    );
    const failures: string[] = [];

    for (const tool of tools) {
      const input = tool.name === "pg_execute_code" ? { code: "" } : {};
      const result = await tool.handler(input, mockContext);
      const parsed = tool.outputSchema?.safeParse(result);
      if (parsed === undefined || !parsed.success) {
        failures.push(
          `${tool.name}: ${parsed === undefined ? "missing schema" : parsed.error.message} | payload=${JSON.stringify(result)}`,
        );
      }
    }

    expect(failures).toEqual([]);
  });
});
