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
        expect(instructions).not.toContain("postgres://help/{group}");
        expect(instructions).not.toContain("## Active Tools");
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

  test("--instruction-level essential vs full controls instruction detail", async () => {
    const essentialPort = FILTER_PORT_BASE + 4;
    const fullPort = FILTER_PORT_BASE + 5;
    await startServer(
      essentialPort,
      ["--instruction-level", "essential"],
      "instructions-essential",
    );
    await startServer(
      fullPort,
      ["--instruction-level", "full"],
      "instructions-full",
    );

    try {
      const essentialClient = await createClient(
        `http://127.0.0.1:${essentialPort}`,
      );
      const fullClient = await createClient(`http://127.0.0.1:${fullPort}`);
      try {
        const essential = essentialClient.getInstructions() ?? "";
        const full = fullClient.getInstructions() ?? "";

        expect(essential.length).toBeLessThan(full.length);
        expect(essential).not.toContain("postgres://help/{group}");
        expect(essential).not.toContain("## Active Tools");
        expect(full).toContain("postgres://help/{group}");
        expect(full).toContain("## Active Tools");
      } finally {
        await essentialClient.close();
        await fullClient.close();
      }
    } finally {
      stopServer(essentialPort);
      stopServer(fullPort);
    }
  });
});
