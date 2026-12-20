/**
 * E2E Tests: Tool Filter Runtime Behavior
 *
 * Spawns 3 filtered servers in parallel (`core`, `core,codemode`, and exact
 * whitelist) and verifies `tools/list`, slim instructions, and filter-aware
 * `postgres://help/{group}` without provisioning an unused worker DB.
 */

import { test, expect } from "@playwright/test";
import { startServer, stopServers, createClient } from "./helpers.js";

test.describe.configure({ mode: "serial" });

const FILTER_PORT_BASE = 3110;
const CORE_PORT = FILTER_PORT_BASE;
const CODEMODE_PORT = FILTER_PORT_BASE + 2;
const WHITELIST_PORT = FILTER_PORT_BASE + 3;

test.describe("Tool Filter Runtime Behavior", () => {
  test.beforeAll(async () => {
    await Promise.all([
      startServer(CORE_PORT, ["--tool-filter", "core"], "filter-core"),
      startServer(
        CODEMODE_PORT,
        ["--tool-filter", "core,codemode"],
        "filter-with-codemode",
      ),
      startServer(
        WHITELIST_PORT,
        ["--tool-filter", "pg_read_query,pg_list_tables"],
        "filter-whitelist",
      ),
    ]);
  });

  test.afterAll(async () => {
    await stopServers([CORE_PORT, CODEMODE_PORT, WHITELIST_PORT]);
  });

  test("--tool-filter core exposes only core tools without silent codemode injection", async () => {
    const client = await createClient(`http://127.0.0.1:${CORE_PORT}`);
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
  });

  test("--tool-filter core,codemode exposes core + pg_execute_code", async () => {
    const client = await createClient(`http://127.0.0.1:${CODEMODE_PORT}`);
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
  });

  test("--tool-filter with individual tools exposes exact whitelist", async () => {
    const client = await createClient(`http://127.0.0.1:${WHITELIST_PORT}`);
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
  });

  test("filtered postgres://help/{group} rejects disabled tool groups with ResourceNotFound", async () => {
    const client = await createClient(`http://127.0.0.1:${CORE_PORT}`);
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
  });
});
