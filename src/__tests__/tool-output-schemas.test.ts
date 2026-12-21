/**
 * Tool Output Schemas Invariant Tests
 *
 * Structural enforcement: verifies EVERY registered tool has an
 * outputSchema and that the schema accepts error responses.
 *
 * These tests do not require a database connection — they inspect
 * the tool definition metadata returned by the adapter.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { z } from "zod";
import { PostgresAdapter } from "../adapters/postgresql/postgres-adapter.js";
import type { ToolDefinition } from "../types/index.js";

let tools: ToolDefinition[];

beforeAll(() => {
  const adapter = new PostgresAdapter();
  tools = adapter.getToolDefinitions();
});

describe("Tool Output Schema Invariants", () => {
  it("should have outputSchema on all tools", () => {
    const missing = tools.filter((t) => !t.outputSchema);
    expect(
      missing.map((t) => t.name),
      "All tools should have an outputSchema",
    ).toEqual([]);
  });

  it("outputSchemas should accept error responses", () => {
    const errorPayload = {
      success: false,
      error: "Test error message",
      code: "TEST_ERROR",
      category: "query",
      suggestion: "Try again",
      recoverable: false,
    };

    const failures: string[] = [];
    for (const tool of tools) {
      if (!tool.outputSchema) continue;
      const schema = tool.outputSchema as z.ZodType;
      const result = schema.safeParse(errorPayload);
      if (!result.success) {
        failures.push(tool.name);
      }
    }

    // All schemas should accept error payloads — success-path fields are optional.
    expect(
      failures.length,
      `Schemas rejecting error payloads: ${failures.join(", ")}`,
    ).toBe(0);
  });

  it("outputSchemas should expose ErrorResponseFields in JSON Schema properties", () => {
    const requiredKeys = [
      "success",
      "error",
      "code",
      "category",
      "recoverable",
      "suggestion",
    ] as const;
    const missing: string[] = [];
    for (const tool of tools) {
      if (tool.name === "pg_execute_code" || !tool.outputSchema) continue;
      const schema = tool.outputSchema as {
        toJSONSchema?: () => Record<string, unknown>;
      };
      const jsonSchema = schema.toJSONSchema?.();
      const props = (jsonSchema?.["properties"] ?? {}) as Record<string, unknown>;
      const absent = requiredKeys.filter((k) => !(k in props));
      if (absent.length > 0) {
        missing.push(`${tool.name} (${absent.join(",")})`);
      }
    }
    expect(
      missing,
      `Output schemas missing ErrorResponseFields: ${missing.join("; ")}`,
    ).toEqual([]);
  });
});
