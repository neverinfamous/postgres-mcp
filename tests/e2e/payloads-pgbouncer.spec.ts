/**
 * Payload Contract Tests: PgBouncer (Loopback Wire Stub)
 *
 * Exercises all 11 `pg_bouncer_*` tools over live MCP HTTP transport against a
 * deterministic loopback PostgreSQL v3 wire stub (zero extra Docker containers),
 * plus secret redaction, guaranteed PAUSE->RESUME cleanup, and SQL-injection rejection.
 */

import { expect, test } from "@playwright/test";
import {
  callToolAndParse,
  createClient,
  expectHandlerError,
  expectSuccess,
  startServer,
  stopServer,
} from "./helpers.js";
import {
  startPgBouncerWireStub,
  type PgBouncerWireStub,
} from "./stubs/pgbouncer-wire-stub.js";

const PORT = 3195;
const BASE_URL = `http://127.0.0.1:${String(PORT)}`;

test.describe.configure({ mode: "serial" });

test.describe("Payload Contracts: PgBouncer", () => {
  let stub: PgBouncerWireStub | undefined;

  test.beforeAll(async () => {
    stub = await startPgBouncerWireStub();
    await startServer(PORT, ["--pgbouncer", stub.url], "pgbouncer-e2e");
  });

  test.afterAll(async () => {
    stopServer(PORT);
    await stub?.close();
  });

  test("covers all 7 read-only PgBouncer tools and redacts auth secrets", async () => {
    const client = await createClient(BASE_URL);
    try {
      const pools = await callToolAndParse(client, "pg_bouncer_pools", {});
      expectSuccess(pools);
      expect(Array.isArray(pools.rows)).toBe(true);

      const stats = await callToolAndParse(client, "pg_bouncer_stats", {
        mode: "totals",
      });
      expectSuccess(stats);
      expect(Array.isArray(stats.rows)).toBe(true);

      const clients = await callToolAndParse(client, "pg_bouncer_clients", {
        limit: 10,
      });
      expectSuccess(clients);
      expect(Array.isArray(clients.rows)).toBe(true);

      const servers = await callToolAndParse(client, "pg_bouncer_servers", {
        limit: 10,
      });
      expectSuccess(servers);
      expect(Array.isArray(servers.rows)).toBe(true);

      const dbs = await callToolAndParse(client, "pg_bouncer_databases", {});
      expectSuccess(dbs);
      expect(Array.isArray(dbs.rows)).toBe(true);

      const lists = await callToolAndParse(client, "pg_bouncer_lists", {});
      expectSuccess(lists);
      expect(Array.isArray(lists.lists)).toBe(true);

      const cfg = await callToolAndParse(client, "pg_bouncer_config", {});
      expectSuccess(cfg);
      const raw = JSON.stringify(cfg);
      expect(raw).not.toContain("/etc/pgbouncer/userlist.txt");
      expect(raw).not.toContain("pg_shadow");
    } finally {
      await client.close();
    }
  });

  test("covers all 4 admin PgBouncer tools with guaranteed resume and rejects injection", async () => {
    const client = await createClient(BASE_URL);
    try {
      const reloaded = await callToolAndParse(client, "pg_bouncer_reload", {});
      expectSuccess(reloaded);

      try {
        const paused = await callToolAndParse(client, "pg_bouncer_pause", {});
        expectSuccess(paused);
      } finally {
        const resumed = await callToolAndParse(client, "pg_bouncer_resume", {});
        expectSuccess(resumed);
      }

      const reconnected = await callToolAndParse(
        client,
        "pg_bouncer_reconnect",
        {},
      );
      expectSuccess(reconnected);

      const badDb = await callToolAndParse(client, "pg_bouncer_pause", {
        database: "bad; SHUTDOWN",
      });
      expectHandlerError(badDb, /database name/i);
      expect(badDb.code).toBe("VALIDATION_ERROR");

      const badLimit = await callToolAndParse(client, "pg_bouncer_clients", {
        limit: "abc",
      });
      expectHandlerError(badLimit);
      expect(badLimit.code).toBe("VALIDATION_ERROR");
    } finally {
      await client.close();
    }
  });

  test("fails closed with PGBOUNCER_NOT_CONFIGURED when unconfigured", async () => {
    const uncfgPort = 3210;
    let client: Awaited<ReturnType<typeof createClient>> | undefined;
    try {
      await startServer(uncfgPort, [], "pgbouncer-unconfigured");
      client = await createClient(`http://127.0.0.1:${String(uncfgPort)}`);
      const res = await callToolAndParse(client, "pg_bouncer_pools", {});
      expect(res.success).toBe(false);
      expect(res.code).toBe("PGBOUNCER_NOT_CONFIGURED");
    } finally {
      await client?.close();
      stopServer(uncfgPort);
    }
  });
});
