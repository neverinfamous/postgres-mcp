import { test, expect } from "./fixtures.js";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";

test.describe.configure({ mode: "serial" });

test.describe("E2E Tool Execution (via MCP SDK Client)", () => {
  let client: Client;

  test.beforeAll(async () => {
    const transport = new StreamableHTTPClientTransport(
      new URL(
        `${process.env.MCP_TEST_URL || "http://127.0.0.1:3000"}/mcp`,
      ),
    );
    client = new Client(
      { name: "playwright-test-client", version: "1.0.0" },
      { capabilities: {} },
    );
    await client.connect(transport);
  });

  test.afterAll(async () => {
    await client.close();
  });

  test("should list available tools", async () => {
    const listResponse = await client.listTools();

    expect(listResponse.tools).toBeDefined();
    expect(Array.isArray(listResponse.tools)).toBe(true);
    expect(listResponse.tools.length).toBeGreaterThan(0);

    const toolNames = listResponse.tools.map((t) => t.name);
    expect(toolNames).toContain("pg_list_tables");
    expect(toolNames).toContain("pg_read_query");
  });

  test("should expose complete and valid MCP tool annotations over tools/list", async () => {
    const listResponse = await client.listTools();
    const tools = listResponse.tools;
    expect(tools.length).toBeGreaterThanOrEqual(200);

    const seenTitles = new Map<string, string[]>();
    for (const tool of tools) {
      const a = tool.annotations;
      expect(a, `${tool.name} missing annotations`).toBeDefined();

      const title =
        typeof tool.title === "string" && tool.title.length > 0
          ? tool.title
          : (a?.title ?? "");
      expect(title.length, `${tool.name} missing title`).toBeGreaterThan(0);
      seenTitles.set(title, [...(seenTitles.get(title) ?? []), tool.name]);

      expect(typeof a?.readOnlyHint, `${tool.name} readOnlyHint`).toBe("boolean");
      expect(typeof a?.destructiveHint, `${tool.name} destructiveHint`).toBe(
        "boolean",
      );
      expect(typeof a?.idempotentHint, `${tool.name} idempotentHint`).toBe(
        "boolean",
      );
      expect(a?.openWorldHint, `${tool.name} openWorldHint`).toBe(
        tool.name.startsWith("pg_patroni_"),
      );

      expect(
        a?.readOnlyHint === true && a?.destructiveHint === true,
        `${tool.name} contradictory annotations`,
      ).toBe(false);
      if (a?.readOnlyHint === true) {
        expect(a.idempotentHint, `${tool.name} readOnly => idempotent`).toBe(
          true,
        );
      }
    }

    const duplicates = [...seenTitles.entries()].filter(
      ([, names]) => names.length > 1,
    );
    expect(duplicates).toEqual([]);

    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get("pg_security_audit")?.annotations?.readOnlyHint).toBe(
      true,
    );
    expect(byName.get("pg_security_audit")?.annotations?.idempotentHint).toBe(
      true,
    );
    expect(
      byName.get("pg_audit_restore_backup")?.annotations?.destructiveHint,
    ).toBe(true);
    expect(
      byName.get("pg_audit_restore_backup")?.annotations?.readOnlyHint,
    ).toBe(false);
    expect(byName.get("pg_reset_stats")?.annotations?.destructiveHint).toBe(
      true,
    );
    expect(byName.get("pg_reset_stats")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("pg_upsert")?.annotations?.idempotentHint).toBe(true);
    expect(byName.get("pg_server_config")?.annotations?.idempotentHint).toBe(
      true,
    );
  });

  test("should execute a read tool successfully (pg_list_tables)", async () => {
    const response = await client.callTool({
      name: "pg_list_tables",
      arguments: {},
    });

    expect(response.isError).toBeUndefined();
    expect(Array.isArray(response.content)).toBe(true);
    expect(response.content.length).toBeGreaterThan(0);
    expect(response.content[0].type).toBe("text");
    const textOutput = (response.content[0] as any).text as string;
    const parsed = JSON.parse(textOutput);
    expect(parsed).toHaveProperty("tables");
    expect(Array.isArray(parsed.tables)).toBe(true);
    expect(parsed).toHaveProperty("count");
    expect(typeof parsed.count).toBe("number");
  });

  test("should return formatted MCP error for validation failures (pg_read_query)", async () => {
    try {
      const response = await client.callTool({
        name: "pg_read_query",
        arguments: {},
      });

      // If SDK doesn't throw, the server returned a structured P154 error
      expect(response.isError).toBeUndefined();
      expect(Array.isArray(response.content)).toBe(true);
      if (response.content.length > 0) {
        expect(response.content[0].type).toBe("text");
        const errorText = (response.content[0] as any).text as string;
        expect(errorText.toLowerCase()).toContain("required");
        expect(errorText).toMatch(/"success":\s*false/);
      }
    } catch (error: unknown) {
      // SDK may throw McpError when structuredContent doesn't match the
      // tool's outputSchema, or propagate the structured error payload.
      // Either way, the server correctly rejected the invalid input.
      const message = error instanceof Error ? error.message : String(error);
      expect(message).toMatch(
        /output schema|structured content|"success":\s*false|VALIDATION_ERROR/i,
      );
    }
  });
});
