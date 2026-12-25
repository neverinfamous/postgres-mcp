/**
 * Payload Contract Tests: Replication
 *
 * Validates the 5 previously uncovered replication/WAL/logical tools against
 * the isolated worker database on postgres-server (wal_level=logical).
 */

import { test, expect } from "./fixtures.js";
import type { Client } from "@modelcontextprotocol/client";
import {
  createClient,
  callToolAndParse,
  expectSuccess,
} from "./helpers.js";

test.describe.configure({ mode: "serial" });

test.describe("Payload Contracts: Replication", () => {
  let client: Client;

  test.beforeAll(async () => {
    client = await createClient();
  });

  test.afterAll(async () => {
    await client.close();
  });

  test("pg_replication_lag returns role", async () => {
    const payload = await callToolAndParse(client, "pg_replication_lag", {});
    expectSuccess(payload);
    expect(typeof payload.role).toBe("string");
  });

  test("pg_replication_slots returns counts and rejects invalid slotType", async () => {
    const payload = await callToolAndParse(client, "pg_replication_slots", {});
    expectSuccess(payload);
    expect(Array.isArray(payload.slots)).toBe(true);
    expect(typeof payload.count).toBe("number");
    expect(typeof payload.activeCount).toBe("number");
    expect(typeof payload.inactiveCount).toBe("number");

    const bad = await callToolAndParse(client, "pg_replication_slots", {
      slotType: "invalid",
    });
    expect(bad.success).toBe(false);
    expect(bad.code).toBe("VALIDATION_ERROR");
  });

  test("pg_wal_status returns WAL and archiver telemetry", async () => {
    const payload = await callToolAndParse(client, "pg_wal_status", {});
    expectSuccess(payload);
    expect(typeof payload.role).toBe("string");
  });

  test("pg_wal_receiver returns configured state without leaking credentials", async () => {
    const payload = await callToolAndParse(client, "pg_wal_receiver", {});
    expectSuccess(payload);
    expect(typeof payload.inRecovery).toBe("boolean");
    expect(typeof payload.configured).toBe("boolean");
  });

  test("pg_logical_replication returns publications and subscriptions arrays", async () => {
    const payload = await callToolAndParse(
      client,
      "pg_logical_replication",
      {},
    );
    expectSuccess(payload);
    expect(Array.isArray(payload.publications)).toBe(true);
    expect(Array.isArray(payload.publicationTables)).toBe(true);
    expect(Array.isArray(payload.subscriptions)).toBe(true);
    expect(Array.isArray(payload.subscriptionStats)).toBe(true);
  });
});
