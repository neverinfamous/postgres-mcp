/**
 * E2E Tests: Tool Filter Runtime Behavior
 *
 * Spawns servers with different --tool-filter values and verifies
 * that tools/list returns the correct subset of tools.
 *
 * Each test uses a dedicated server on a unique port.
 */

import { test, expect } from "./fixtures.js";
import { startServer, stopServer, createClient } from "./helpers.js";

// Force sequential execution to prevent parallel workers from colliding on manual ports/files
test.describe.configure({ mode: "serial" });

const FILTER_PORT_BASE = 3110;

test.describe("Tool Filter Runtime Behavior", () => {
  test("--tool-filter core exposes only core tools without silent codemode injection", async () => {
    const port = FILTER_PORT_BASE;
    await startServer(port, ["--tool-filter", "core"], "filter-core");

    try {
      const client = await createClient(`http://127.0.0.1:${port}`);
      try {
        const list = await client.listTools();
        const names = list.tools.map((t) => t.name);

        // Core group has 20 tools; codemode is NOT silently auto-injected in v4.0+
        expect(list.tools.length).toBeLessThanOrEqual(25);
        expect(names).toContain("pg_read_query");
        expect(names).toContain("pg_list_tables");
        expect(names).not.toContain("pg_execute_code");

        // Should NOT contain tools from other groups
        expect(names).not.toContain("pg_jsonb_extract");
        expect(names).not.toContain("pg_vector_search");
        expect(names).not.toContain("pg_text_search");
        expect(names).not.toContain("pg_transaction_begin");

        const instructions = client.getInstructions() ?? "";
        expect(instructions).toContain("## Quick Access");
        expect(instructions).not.toContain("API: `pg_group_action`");
        expect(instructions).toContain("postgres://help/{group}");
      } finally {
        await client.close();
      }
    } finally {
      stopServer(port);
    }
  });

  test("--tool-filter core,codemode exposes core + pg_execute_code", async () => {
    const port = FILTER_PORT_BASE + 2;
    await startServer(
      port,
      ["--tool-filter", "core,codemode"],
      "filter-with-codemode",
    );

    try {
      const client = await createClient(`http://127.0.0.1:${port}`);
      try {
        const list = await client.listTools();
        const names = list.tools.map((t) => t.name);

        expect(names).toContain("pg_read_query");
        expect(names).toContain("pg_execute_code");

        const instructions = client.getInstructions() ?? "";
        expect(instructions).toContain("## Quick Access");
        expect(instructions).toContain("API: `pg_group_action`");
      } finally {
        await client.close();
      }
    } finally {
      stopServer(port);
    }
  });

  test("--tool-filter with individual tools exposes exact whitelist", async () => {
    const port = FILTER_PORT_BASE + 3;
    await startServer(
      port,
      ["--tool-filter", "pg_read_query,pg_list_tables"],
      "filter-whitelist",
    );

    try {
      const client = await createClient(`http://127.0.0.1:${port}`);
      try {
        const list = await client.listTools();
        const names = list.tools.map((t) => t.name);

        expect(names).toContain("pg_read_query");
        expect(names).toContain("pg_list_tables");
        expect(names).not.toContain("pg_execute_code");
        expect(list.tools.length).toBe(2);
      } finally {
        await client.close();
      }
    } finally {
      stopServer(port);
    }
  });

  test("filtered postgres://help/{group} rejects disabled tool groups with ResourceNotFound", async () => {
    const port = FILTER_PORT_BASE + 4;
    await startServer(port, ["--tool-filter", "core"], "filter-help-template");

    try {
      const client = await createClient(`http://127.0.0.1:${port}`);
      try {
        const coreHelp = await client.readResource({
          uri: "postgres://help/core",
        });
        expect(coreHelp.contents.length).toBe(1);

        await expect(
          client.readResource({ uri: "postgres://help/vector" }),
        ).rejects.toThrow(/not enabled/);
      } finally {
        await client.close();
      }
    } finally {
      stopServer(port);
    }
  });
});
