/**
 * E2E Tests: MCP Resource Subscriptions (backported from db-mcp / mysql-mcp)
 *
 * Verifies subscribe/unsubscribe behavior on supported URIs and fail-closed
 * rejection for pull-only `postgres://insights` and unsupported URIs.
 */

import { test, expect } from "./fixtures.js";
import type { Client } from "@modelcontextprotocol/client";
import { createClient } from "./helpers.js";

test.describe.configure({ mode: "serial" });

test.describe("E2E MCP Resource Subscriptions", () => {
  let client: Client;

  test.beforeAll(async () => {
    client = await createClient();
  });

  test.afterAll(async () => {
    await client.close();
  });

  test("subscribes and unsubscribes cleanly on supported postgres:// resources", async () => {
    await client.subscribeResource({ uri: "postgres://schema" });
    await client.subscribeResource({ uri: "postgres://tables" });
    await client.unsubscribeResource({ uri: "postgres://schema" });
    await client.unsubscribeResource({ uri: "postgres://tables" });
  });

  test("rejects subscriptions to pull-only postgres://insights and unknown URIs", async () => {
    for (const uri of [
      "postgres://insights",
      "postgres://nonexistent",
      "postgres://help",
    ]) {
      await expect(client.subscribeResource({ uri })).rejects.toThrow();
    }
  });
});
