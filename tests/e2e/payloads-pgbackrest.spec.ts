/**
 * Payload Contract Tests: pgBackRest (Containerized LF-only POSIX Stub)
 *
 * Exercises all 10 `pg_backrest_*` tools over live MCP HTTP transport via the
 * sanctioned `--pgbackrest-docker-container` execution path, verifying dry-run
 * restore defaults, blocked live restore without opt-in, option-injection rejection,
 * and fail-closed unconfigured behavior.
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
  stagePgBackRestContainerStub,
  type PgBackRestContainerStub,
} from "./stubs/pgbackrest-container-stub.js";

const PORT = 3197;
const BASE_URL = `http://127.0.0.1:${String(PORT)}`;

test.describe.configure({ mode: "serial" });

test.describe("Payload Contracts: pgBackRest", () => {
  let stub: PgBackRestContainerStub;

  test.beforeAll(async () => {
    stub = stagePgBackRestContainerStub("postgres-server");
    await startServer(
      PORT,
      [
        "--pgbackrest-docker-container",
        stub.containerName,
        "--pgbackrest-path",
        stub.containerScriptPath,
        "--pgbackrest-stanza",
        stub.stanza,
      ],
      "pgbackrest-e2e",
    );
  });

  test.afterAll(() => {
    stopServer(PORT);
    stub?.cleanup();
  });

  test("covers all 5 read-only pgBackRest tools and rejects option injection", async () => {
    const client = await createClient(BASE_URL);
    try {
      const version = await callToolAndParse(client, "pg_backrest_version", {});
      expectSuccess(version);
      expect(String(version.version)).toContain("2.54.0");

      const info = await callToolAndParse(client, "pg_backrest_info", {});
      expectSuccess(info);

      const check = await callToolAndParse(client, "pg_backrest_check", {});
      expectSuccess(check);

      const verify = await callToolAndParse(client, "pg_backrest_verify", {});
      expectSuccess(verify);

      const archiveStatus = await callToolAndParse(
        client,
        "pg_backrest_archive_status",
        {},
      );
      expectSuccess(archiveStatus);

      const injected = await callToolAndParse(client, "pg_backrest_info", {
        stanza: "--config=/etc/passwd",
      });
      expect(injected.success).toBe(false);
      expect(injected.code).toBe("VALIDATION_ERROR");
    } finally {
      await client.close();
    }
  });

  test("covers all 5 lifecycle pgBackRest tools, dryRun default, and blocked live restore", async () => {
    const client = await createClient(BASE_URL);
    try {
      const backup = await callToolAndParse(client, "pg_backrest_backup", {
        type: "incr",
      });
      expectSuccess(backup);

      const expire = await callToolAndParse(client, "pg_backrest_expire", {});
      expectSuccess(expire);

      const stanzaCreate = await callToolAndParse(
        client,
        "pg_backrest_stanza_create",
        {},
      );
      expectSuccess(stanzaCreate);

      const stanzaUpgrade = await callToolAndParse(
        client,
        "pg_backrest_stanza_upgrade",
        {},
      );
      expectSuccess(stanzaUpgrade);

      const dryRun = await callToolAndParse(client, "pg_backrest_restore", {});
      expectSuccess(dryRun);
      expect(dryRun.dryRun).toBe(true);
      expect(dryRun.command).toBe("restore");

      const blockedLive = await callToolAndParse(
        client,
        "pg_backrest_restore",
        { dryRun: false, confirm: true },
      );
      expect(blockedLive.success).toBe(false);
      expect(blockedLive.code).toBe("AUTHORIZATION_ERROR");
    } finally {
      await client.close();
    }
  });

  test("fails closed with PGBACKREST_NOT_CONFIGURED when unconfigured", async () => {
    const uncfgPort = 3212;
    await startServer(uncfgPort, [], "pgbackrest-unconfigured");
    const client = await createClient(`http://127.0.0.1:${String(uncfgPort)}`);
    try {
      const res = await callToolAndParse(client, "pg_backrest_info", {});
      expect(res.success).toBe(false);
      expect(res.code).toBe("PGBACKREST_NOT_CONFIGURED");
    } finally {
      await client.close();
      stopServer(uncfgPort);
    }
  });
});
