/**
 * Live Ecosystem Sidecar E2E Tests (`ecosystem` Playwright project)
 *
 * Exercises real Docker `postgres-pgbouncer` (`127.0.0.1:6432`),
 * 2-node Patroni (`127.0.0.1:8008,127.0.0.1:8009` + `postgres-etcd`),
 * and `pgBackRest` (`stanza=main` inside `postgres-server` as user `postgres`).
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
const PATRONI_URLS =
  process.env.PATRONI_TEST_URLS ??
  process.env.PATRONI_TEST_URL ??
  "http://127.0.0.1:8008,http://127.0.0.1:8009";
const PGBACKREST_CONTAINER =
  process.env.PGBACKREST_E2E_CONTAINER ?? "postgres-server";
const PGBACKREST_DOCKER_USER =
  process.env.PGBACKREST_E2E_DOCKER_USER ?? "postgres";
const PGBACKREST_STANZA = process.env.PGBACKREST_E2E_STANZA ?? "main";
const FENCE_RE =
  /^<untrusted_remote_content_[0-9a-f]{32}>\r?\n?([\s\S]*?)\r?\n?<\/untrusted_remote_content_[0-9a-f]{32}>$/;

function unfence(value: unknown): string {
  if (typeof value !== "string") return "";
  const m = FENCE_RE.exec(value.trim());
  return m && m[1] !== undefined ? m[1].trim() : value.trim();
}

test.describe.configure({ mode: "serial" });

test.describe("Ecosystem Live Sidecar E2E", () => {
  test.beforeAll(async () => {
    const extraArgs = ["--pgbouncer", PGBOUNCER_URL];
    if (PATRONI_URLS.includes(",")) {
      extraArgs.push("--patroni-urls", PATRONI_URLS);
    } else if (PATRONI_URLS) {
      extraArgs.push("--patroni-url", PATRONI_URLS);
    }
    if (PATRONI_URLS) {
      extraArgs.push("--patroni-timeout", "25000");
    }
    if (PGBACKREST_CONTAINER) {
      extraArgs.push(
        "--pgbackrest-docker-container",
        PGBACKREST_CONTAINER,
        "--pgbackrest-docker-user",
        PGBACKREST_DOCKER_USER,
        "--pgbackrest-stanza",
        PGBACKREST_STANZA,
      );
    }
    await startServer(PORT, extraArgs, "ecosystem-live");
  });

  test.afterAll(() => {
    stopServer(PORT);
  });

  test("exercises all 11 live PgBouncer tools with guaranteed resume", async () => {
    const client = await createClient(BASE_URL);
    try {
      expectSuccess(await callToolAndParse(client, "pg_bouncer_pools", {}));
      expectSuccess(await callToolAndParse(client, "pg_bouncer_stats", {}));
      expectSuccess(
        await callToolAndParse(client, "pg_bouncer_clients", { limit: 10 }),
      );
      expectSuccess(
        await callToolAndParse(client, "pg_bouncer_servers", { limit: 10 }),
      );
      expectSuccess(await callToolAndParse(client, "pg_bouncer_databases", {}));
      expectSuccess(await callToolAndParse(client, "pg_bouncer_lists", {}));
      expectSuccess(
        await callToolAndParse(client, "pg_bouncer_config", { pattern: "auth" }),
      );

      expectSuccess(await callToolAndParse(client, "pg_bouncer_reload", {}));
      try {
        expectSuccess(await callToolAndParse(client, "pg_bouncer_pause", {}));
      } finally {
        expectSuccess(await callToolAndParse(client, "pg_bouncer_resume", {}));
      }
      expectSuccess(
        await callToolAndParse(client, "pg_bouncer_reconnect", {}),
      );
    } finally {
      await client.close();
    }
  });

  test("exercises live Patroni HA tools, DCS redaction, validation, and switchover", async () => {
    test.setTimeout(90_000);
    const client = await createClient(BASE_URL);
    try {
      expectSuccess(await callToolAndParse(client, "pg_patroni_status", {}));
      const cluster = await callToolAndParse(client, "pg_patroni_cluster", {});
      expectSuccess(cluster);
      expectSuccess(
        await callToolAndParse(client, "pg_patroni_health", {
          check: "primary",
        }),
      );
      const cfg = await callToolAndParse(client, "pg_patroni_config", {});
      expectSuccess(cfg);
      const cfgJson = JSON.stringify(cfg);
      const expectedSecret =
        process.env.PATRONI_REPLICATION_PASSWORD ?? "replicator_pass";
      expect(cfgJson).not.toContain(expectedSecret);
      expectSuccess(await callToolAndParse(client, "pg_patroni_history", {}));

      try {
        expectSuccess(await callToolAndParse(client, "pg_patroni_pause", {}));
      } finally {
        expectSuccess(await callToolAndParse(client, "pg_patroni_resume", {}));
      }

      const badFailover = await callToolAndParse(client, "pg_patroni_failover", {
        candidate: "patroni-2",
      });
      expect(badFailover["success"]).toBe(false);
      expect(badFailover["code"]).toBe("VALIDATION_ERROR");

      const badReinit = await callToolAndParse(
        client,
        "pg_patroni_reinitialize",
        { force: false },
      );
      expect(badReinit["success"]).toBe(false);
      expect(badReinit["code"]).toBe("VALIDATION_ERROR");

      const badSwitch = await callToolAndParse(
        client,
        "pg_patroni_switchover",
        {},
      );
      expect(badSwitch["success"]).toBe(false);
      expect(badSwitch["code"]).toBe("VALIDATION_ERROR");

      const members = Array.isArray(cluster["members"])
        ? (cluster["members"] as Record<string, unknown>[])
        : [];
      expect(members.length).toBeGreaterThanOrEqual(2);
      const leader = members.find((m) => unfence(m["role"]) === "leader");
      const replica = members.find((m) => unfence(m["role"]) === "replica");
      expect(leader).toBeDefined();
      expect(replica).toBeDefined();
      const leaderName = unfence(leader?.["name"]);
      const replicaName = unfence(replica?.["name"]);
      expect(leaderName).not.toBe("");
      expect(replicaName).not.toBe("");

      const readLeaderName = async (): Promise<string> => {
        const res = await callToolAndParse(client, "pg_patroni_cluster", {});
        expectSuccess(res);
        const list = Array.isArray(res["members"])
          ? (res["members"] as Record<string, unknown>[])
          : [];
        const currentLeader = list.find((m) => unfence(m["role"]) === "leader");
        return unfence(currentLeader?.["name"]);
      };

      const waitForMemberRoleAndState = async (
        memberName: string,
        expectedRole: string,
        expectedState: string,
      ): Promise<void> => {
        await expect
          .poll(
            async () => {
              const res = await callToolAndParse(
                client,
                "pg_patroni_cluster",
                {},
              );
              expectSuccess(res);
              const list = Array.isArray(res["members"])
                ? (res["members"] as Record<string, unknown>[])
                : [];
              const target = list.find(
                (m) => unfence(m["name"]) === memberName,
              );
              return target
                ? `${unfence(target["role"])}:${unfence(target["state"])}`
                : "missing";
            },
            { timeout: 30_000, intervals: [500, 1000] },
          )
          .toBe(`${expectedRole}:${expectedState}`);
      };

      await waitForMemberRoleAndState(replicaName, "replica", "streaming");
      try {
        const switched = await callToolAndParse(
          client,
          "pg_patroni_switchover",
          { leader: leaderName, candidate: replicaName },
        );
        expectSuccess(switched);
        await expect
          .poll(readLeaderName, { timeout: 20_000, intervals: [500, 1000] })
          .toBe(replicaName);
      } finally {
        if ((await readLeaderName()) === replicaName) {
          await waitForMemberRoleAndState(leaderName, "replica", "streaming");
          const switchedBack = await callToolAndParse(
            client,
            "pg_patroni_switchover",
            { leader: replicaName, candidate: leaderName },
          );
          expectSuccess(switchedBack);
        }
      }
      await expect
        .poll(readLeaderName, { timeout: 20_000, intervals: [500, 1000] })
        .toBe(leaderName);
    } finally {
      await client.close();
    }
  });

  test("exercises live pgBackRest tools, dry-run restore, auth guard, and option injection", async () => {
    const client = await createClient(BASE_URL);
    try {
      expectSuccess(await callToolAndParse(client, "pg_backrest_version", {}));
      expectSuccess(await callToolAndParse(client, "pg_backrest_info", {}));
      expectSuccess(await callToolAndParse(client, "pg_backrest_check", {}));
      expectSuccess(await callToolAndParse(client, "pg_backrest_verify", {}));
      expectSuccess(
        await callToolAndParse(client, "pg_backrest_archive_status", {}),
      );
      expectSuccess(
        await callToolAndParse(client, "pg_backrest_backup", { type: "incr" }),
      );
      expectSuccess(await callToolAndParse(client, "pg_backrest_expire", {}));

      const dryRestore = await callToolAndParse(
        client,
        "pg_backrest_restore",
        {},
      );
      expectSuccess(dryRestore);
      expect(dryRestore["dryRun"]).toBe(true);
      expect(Array.isArray(dryRestore["plannedArgs"])).toBe(true);

      const liveRestoreBlocked = await callToolAndParse(
        client,
        "pg_backrest_restore",
        { dryRun: false, confirm: true },
      );
      expect(liveRestoreBlocked["success"]).toBe(false);
      expect(liveRestoreBlocked["code"]).toBe("AUTHORIZATION_ERROR");

      const injection = await callToolAndParse(client, "pg_backrest_info", {
        stanza: "--config=/etc/passwd",
      });
      expect(injection["success"]).toBe(false);
      expect(injection["code"]).toBe("VALIDATION_ERROR");
    } finally {
      await client.close();
    }
  });
});
