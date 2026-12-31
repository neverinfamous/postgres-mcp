/**
 * Payload Contract Tests: Patroni (Loopback HTTP REST Stub)
 *
 * Exercises all 10 `pg_patroni_*` tools over live MCP HTTP transport against a
 * deterministic loopback HTTP stub, verifying HTTP 503 replica handling,
 * recursive DCS secret redaction, confirm guards, and fail-closed unconfigured behavior.
 */

import { expect, test } from "@playwright/test";
import {
  callToolAndParse,
  createClient,
  expectSuccess,
  startServer,
  stopServer,
} from "./helpers.js";
import {
  startPatroniHttpStub,
  type PatroniHttpStub,
} from "./stubs/patroni-http-stub.js";

const PORT = 3196;
const BASE_URL = `http://127.0.0.1:${String(PORT)}`;
const STUB_TOKEN = "e2e-patroni-token";

test.describe.configure({ mode: "serial" });

test.describe("Payload Contracts: Patroni", () => {
  let stub: PatroniHttpStub;

  test.beforeAll(async () => {
    stub = await startPatroniHttpStub(STUB_TOKEN);
    await startServer(
      PORT,
      ["--patroni-url", stub.url, "--patroni-auth-token", STUB_TOKEN],
      "patroni-e2e",
    );
  });

  test.afterAll(async () => {
    stopServer(PORT);
    await stub.close();
  });

  test("covers all 5 read-only Patroni tools, 503 replica check, and secret redaction", async () => {
    const client = await createClient(BASE_URL);
    try {
      const status = await callToolAndParse(client, "pg_patroni_status", {});
      expectSuccess(status);

      const cluster = await callToolAndParse(client, "pg_patroni_cluster", {});
      expectSuccess(cluster);

      const healthOk = await callToolAndParse(client, "pg_patroni_health", {
        check: "primary",
      });
      expectSuccess(healthOk);
      expect(healthOk.healthy).toBe(true);

      const health503 = await callToolAndParse(client, "pg_patroni_health", {
        check: "replica",
      });
      expectSuccess(health503);
      expect(health503.healthy).toBe(false);
      expect(health503.statusCode).toBe(503);

      const cfg = await callToolAndParse(client, "pg_patroni_config", {});
      expectSuccess(cfg);
      const rawCfg = JSON.stringify(cfg);
      expect(rawCfg).not.toContain("stub-super-secret");
      expect(rawCfg).not.toContain("stub-repl-secret");
      expect(rawCfg).not.toContain("stub-dcs-token");

      const history = await callToolAndParse(client, "pg_patroni_history", {});
      expectSuccess(history);
    } finally {
      await client.close();
    }
  });

  test("covers all 5 control Patroni tools and enforces confirm: true guards", async () => {
    const client = await createClient(BASE_URL);
    try {
      const paused = await callToolAndParse(client, "pg_patroni_pause", {});
      expectSuccess(paused);

      const resumed = await callToolAndParse(client, "pg_patroni_resume", {});
      expectSuccess(resumed);

      const switchover = await callToolAndParse(
        client,
        "pg_patroni_switchover",
        { leader: "node1", candidate: "node2" },
      );
      expectSuccess(switchover);

      const blockedFailover = await callToolAndParse(
        client,
        "pg_patroni_failover",
        { candidate: "node2" },
      );
      expect(blockedFailover.success).toBe(false);
      expect(blockedFailover.code).toBe("VALIDATION_ERROR");

      const okFailover = await callToolAndParse(client, "pg_patroni_failover", {
        candidate: "node2",
        confirm: true,
      });
      expectSuccess(okFailover);

      const blockedReinit = await callToolAndParse(
        client,
        "pg_patroni_reinitialize",
        { force: false },
      );
      expect(blockedReinit.success).toBe(false);
      expect(blockedReinit.code).toBe("VALIDATION_ERROR");

      const okReinit = await callToolAndParse(
        client,
        "pg_patroni_reinitialize",
        { force: false, confirm: true },
      );
      expectSuccess(okReinit);

      const emptySwitchover = await callToolAndParse(
        client,
        "pg_patroni_switchover",
        {},
      );
      expect(emptySwitchover.success).toBe(false);
      expect(emptySwitchover.code).toBe("VALIDATION_ERROR");
    } finally {
      await client.close();
    }
  });

  test("fails closed with PATRONI_NOT_CONFIGURED when unconfigured", async () => {
    const uncfgPort = 3211;
    await startServer(uncfgPort, [], "patroni-unconfigured");
    const client = await createClient(`http://127.0.0.1:${String(uncfgPort)}`);
    try {
      const res = await callToolAndParse(client, "pg_patroni_status", {});
      expect(res.success).toBe(false);
      expect(res.code).toBe("PATRONI_NOT_CONFIGURED");
    } finally {
      await client.close();
      stopServer(uncfgPort);
    }
  });
});
