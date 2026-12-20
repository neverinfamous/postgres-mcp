/**
 * Live Ecosystem Sidecar E2E Tests (`ecosystem` Playwright project)
 *
 * Exercises real Docker `postgres-pgbouncer` (`127.0.0.1:6432`) started by
 * `scripts/run-ecosystem-e2e.ts`, plus opt-in real Patroni (`PATRONI_TEST_URL`)
 * and pgBackRest (`PGBACKREST_E2E_CONTAINER`) targets when configured.
 */

import { expect, test } from "@playwright/test";
import {
  callToolAndParse,
  createClient,
  expectSuccess,
  startServer,
  stopServer,
} from "./helpers.js";

const PORT = 3198;
const BASE_URL = `http://127.0.0.1:${String(PORT)}`;
const PGBOUNCER_URL =
  process.env.PGBOUNCER_TEST_URL ??
  `postgresql://postgres:${encodeURIComponent(process.env.POSTGRES_PASSWORD ?? "postgres")}@127.0.0.1:6432/pgbouncer`;

test.describe.configure({ mode: "serial" });

test.describe("Ecosystem Live Sidecar E2E", () => {
  test.beforeAll(async () => {
    const extraArgs = ["--pgbouncer", PGBOUNCER_URL];
    if (process.env.PATRONI_TEST_URL) {
      extraArgs.push("--patroni-url", process.env.PATRONI_TEST_URL);
    }
    if (process.env.PGBACKREST_E2E_CONTAINER) {
      extraArgs.push(
        "--pgbackrest-docker-container",
        process.env.PGBACKREST_E2E_CONTAINER,
      );
      if (process.env.PGBACKREST_E2E_STANZA) {
        extraArgs.push("--pgbackrest-stanza", process.env.PGBACKREST_E2E_STANZA);
      }
    }
    await startServer(PORT, extraArgs, "ecosystem-live");
  });

  test.afterAll(() => {
    stopServer(PORT);
  });

  test("exercises all 11 live PgBouncer tools with guaranteed resume", async () => {
    const client = await createClient(BASE_URL);
    try {
      const pools = await callToolAndParse(client, "pg_bouncer_pools", {});
      expectSuccess(pools);
      const stats = await callToolAndParse(client, "pg_bouncer_stats", {});
      expectSuccess(stats);
      const clients = await callToolAndParse(client, "pg_bouncer_clients", {
        limit: 10,
      });
      expectSuccess(clients);
      const servers = await callToolAndParse(client, "pg_bouncer_servers", {
        limit: 10,
      });
      expectSuccess(servers);
      const dbs = await callToolAndParse(client, "pg_bouncer_databases", {});
      expectSuccess(dbs);
      const lists = await callToolAndParse(client, "pg_bouncer_lists", {});
      expectSuccess(lists);
      const cfg = await callToolAndParse(client, "pg_bouncer_config", {});
      expectSuccess(cfg);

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
    } finally {
      await client.close();
    }
  });
});
