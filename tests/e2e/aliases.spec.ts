/**
 * E2E Tests: Parameter Alias Acceptance (backported from db-mcp)
 *
 * Verifies core tools accept documented aliases (`tableName`, `query`) alongside
 * canonical names (`table`, `sql`) over live MCP HTTP transport.
 */

import { randomUUID } from "node:crypto";
import { test, expect } from "./fixtures.js";
import type { Client } from "@modelcontextprotocol/client";
import { createClient, callToolAndParse, expectSuccess } from "./helpers.js";

test.describe.configure({ mode: "serial" });

test.describe("E2E Parameter Aliases", () => {
  let client: Client;
  const tbl = `e2e_alias_${randomUUID().slice(0, 8).replace(/-/g, "")}`;

  test.beforeAll(async () => {
    client = await createClient();
  });

  test.afterAll(async () => {
    try {
      await callToolAndParse(client, "pg_drop_table", {
        table: tbl,
        ifExists: true,
      }).catch(() => undefined);
    } finally {
      await client.close();
    }
  });

  test("pg_read_query accepts query alias and pg_describe_table accepts tableName alias", async () => {
    const read = await callToolAndParse(client, "pg_read_query", {
      query: "SELECT 1 AS ok",
    });
    expectSuccess(read);
    expect(read.rowCount).toBe(1);

    const desc = await callToolAndParse(client, "pg_describe_table", {
      tableName: "test_products",
    });
    expectSuccess(desc);
    expect(Array.isArray(desc.columns)).toBe(true);
  });

  test("pg_create_table and pg_drop_table accept tableName/name aliases", async () => {
    const created = await callToolAndParse(client, "pg_create_table", {
      tableName: tbl,
      columns: [{ name: "id", type: "SERIAL", primaryKey: true }],
    });
    expectSuccess(created);

    const dropped = await callToolAndParse(client, "pg_drop_table", {
      tableName: tbl,
    });
    expectSuccess(dropped);
  });
});
