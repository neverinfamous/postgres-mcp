/**
 * E2E Tests: Nested Transaction Savepoints (backported from db-mcp)
 *
 * Verifies nested savepoint rollback preserves outer savepoint rows while
 * discarding inner rows over live MCP HTTP transport.
 */

import { randomUUID } from "node:crypto";
import { test, expect } from "./fixtures.js";
import type { Client } from "@modelcontextprotocol/client";
import { createClient, callToolAndParse, expectSuccess } from "./helpers.js";

test.describe.configure({ mode: "serial" });

test.describe("E2E Transactions: Nested Savepoints", () => {
  let client: Client;
  const tbl = `e2e_sp_${randomUUID().slice(0, 8).replace(/-/g, "")}`;

  test.beforeAll(async () => {
    client = await createClient();
    const created = await callToolAndParse(client, "pg_create_table", {
      table: tbl,
      columns: [
        { name: "id", type: "SERIAL", primaryKey: true },
        { name: "val", type: "TEXT", notNull: true },
      ],
      ifNotExists: true,
    });
    expectSuccess(created);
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

  test("rollback to inner savepoint preserves outer savepoint rows", async () => {
    const begin = await callToolAndParse(client, "pg_transaction_begin", {});
    expectSuccess(begin);
    const transactionId = begin.transactionId as string;

    try {
      await callToolAndParse(client, "pg_transaction_execute", {
        transactionId,
        statements: [
          { sql: `INSERT INTO ${tbl} (val) VALUES ('row_A')` },
        ],
      });
      const sp1 = await callToolAndParse(client, "pg_transaction_savepoint", {
        transactionId,
        name: "sp1",
      });
      expectSuccess(sp1);

      await callToolAndParse(client, "pg_transaction_execute", {
        transactionId,
        statements: [
          { sql: `INSERT INTO ${tbl} (val) VALUES ('row_B')` },
        ],
      });
      const sp2 = await callToolAndParse(client, "pg_transaction_savepoint", {
        transactionId,
        name: "sp2",
      });
      expectSuccess(sp2);

      await callToolAndParse(client, "pg_transaction_execute", {
        transactionId,
        statements: [
          { sql: `INSERT INTO ${tbl} (val) VALUES ('row_C')` },
        ],
      });

      const rb = await callToolAndParse(client, "pg_transaction_rollback_to", {
        transactionId,
        name: "sp2",
      });
      expectSuccess(rb);

      const commit = await callToolAndParse(client, "pg_transaction_commit", {
        transactionId,
      });
      expectSuccess(commit);
    } catch (err) {
      await callToolAndParse(client, "pg_transaction_rollback", {
        transactionId,
      }).catch(() => undefined);
      throw err;
    }

    const res = await callToolAndParse(client, "pg_read_query", {
      sql: `SELECT val FROM ${tbl} ORDER BY id`,
    });
    expectSuccess(res);
    const vals = (res.rows as Array<{ val: string }>).map((r) => r.val);
    expect(vals).toEqual(["row_A", "row_B"]);
  });
});
