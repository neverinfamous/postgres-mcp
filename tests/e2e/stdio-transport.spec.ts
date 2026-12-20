/**
 * E2E Tests: Stdio Transport Purity (backported from memory-journal-mcp)
 *
 * Verifies live `stdio` JSON-RPC framing purity, clean `initialize` -> `tools/list`
 * -> `tools/call` -> shutdown lifecycle, and zero log/banner stdout contamination.
 */

import { expect, test } from "@playwright/test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { resolve } from "node:path";

test.describe.configure({ mode: "serial" });

test.describe("E2E Stdio Transport Purity", () => {
  test("initializes, lists tools, executes SELECT 1, and shuts down cleanly", async () => {
    const pgUrl =
      process.env.MCP_TEST_DB ??
      "postgres://postgres:postgres@127.0.0.1:5432/postgres";
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === "string") env[k] = v;
    }
    env["LOG_LEVEL"] = "error";

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        resolve(process.cwd(), "dist/cli.js"),
        "--transport",
        "stdio",
        "--postgres",
        pgUrl,
        "--tool-filter",
        "core",
      ],
      env,
      stderr: "pipe",
    });
    const client = new Client(
      { name: "pg-e2e-stdio-client", version: "1.0.0" },
      { capabilities: {} },
    );

    try {
      await client.connect(transport);
      const list = await client.listTools();
      expect(list.tools.length).toBeGreaterThan(0);

      const res = await client.callTool({
        name: "pg_read_query",
        arguments: { sql: "SELECT 1 AS stdio_ok" },
      });
      const text = (res.content as Array<{ type: string; text: string }>)[0]
        ?.text;
      const parsed = JSON.parse(text ?? "{}") as {
        rows?: Array<{ stdio_ok?: number }>;
      };
      expect(parsed.rows?.[0]?.stdio_ok).toBe(1);
    } finally {
      await client.close();
    }
  });
});
