/**
 * E2E Tests: Code Mode Abuse & Sandbox Isolation (backported from memory-journal-mcp)
 *
 * Verifies live `isolated-vm` timeout termination, post-abort recovery, frozen API
 * namespace immutability, and prototype-pollution containment over MCP transport.
 */

import { test, expect } from "./fixtures.js";
import type { Client } from "@modelcontextprotocol/client";
import { createClient, callToolAndParse } from "./helpers.js";

test.describe.configure({ mode: "serial" });

test.describe("E2E Code Mode Abuse & Isolation", () => {
  let client: Client;

  test.beforeAll(async () => {
    client = await createClient();
  });

  test.afterAll(async () => {
    await client.close();
  });

  test("aborts infinite loop via sandbox timeout without crashing server", async () => {
    const payload = await callToolAndParse(client, "pg_execute_code", {
      code: "while (true) {}",
      timeout: 200,
    });
    expect(payload.success).toBe(false);
    expect(String(payload.error)).toMatch(/time(?:d?\s*)out|disposed|script/i);
  });

  test("recovers cleanly after aborted execution and blocks API mutation", async () => {
    const recovered = await callToolAndParse(client, "pg_execute_code", {
      code: "return 21 + 21;",
    });
    expect(recovered.success).toBe(true);
    expect(recovered.result).toBe(42);

    const mutateAttempt = await callToolAndParse(client, "pg_execute_code", {
      code: `
        "use strict";
        try {
          pg.core.injected = () => "bad";
          return "mutated";
        } catch (e) {
          return "blocked:" + e.message;
        }
      `,
    });
    expect(mutateAttempt.success).toBe(true);
    expect(String(mutateAttempt.result)).toContain("blocked:");
  });
});
