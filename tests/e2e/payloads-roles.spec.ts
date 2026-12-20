/**
 * Payload Contract Tests: Roles
 *
 * Validates all 12 role-management tools with UUID-suffixed cluster-global
 * role names and guaranteed try/finally cleanup so parallel workers never collide.
 */

import { randomUUID } from "node:crypto";
import { test, expect } from "./fixtures.js";
import type { Client } from "@modelcontextprotocol/client";
import { createClient, callToolAndParse, expectSuccess } from "./helpers.js";

test.describe.configure({ mode: "serial" });

test.describe("Payload Contracts: Roles", () => {
  let client: Client;
  const suffix = randomUUID().slice(0, 8).replace(/-/g, "");
  const analystRole = `e2e_analyst_${suffix}`;
  const writerRole = `e2e_writer_${suffix}`;
  const rlsTable = `e2e_rls_${suffix}`;

  test.beforeAll(async () => {
    client = await createClient();
    await callToolAndParse(client, "pg_write_query", {
      sql: `CREATE TABLE ${rlsTable} (id SERIAL PRIMARY KEY, user_id TEXT, data TEXT)`,
    });
  });

  test.afterAll(async () => {
    try {
      await callToolAndParse(client, "pg_role_set", { reset: true }).catch(
        () => undefined,
      );
      await callToolAndParse(client, "pg_write_query", {
        sql: `REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM ${analystRole}`,
      }).catch(() => undefined);
      await callToolAndParse(client, "pg_role_drop", {
        name: writerRole,
      }).catch(() => undefined);
      await callToolAndParse(client, "pg_role_drop", {
        name: analystRole,
      }).catch(() => undefined);
      await callToolAndParse(client, "pg_write_query", {
        sql: `DROP TABLE IF EXISTS ${rlsTable}`,
      }).catch(() => undefined);
    } finally {
      await client.close();
    }
  });

  test("lists roles and runs create/attributes/grant/assign/revoke/set/drop lifecycle", async () => {
    const listed = await callToolAndParse(client, "pg_role_list", {
      pattern: "postgres",
    });
    expectSuccess(listed);
    expect(Array.isArray(listed.roles)).toBe(true);

    const createdAnalyst = await callToolAndParse(client, "pg_role_create", {
      name: analystRole,
    });
    expectSuccess(createdAnalyst);

    const createdWriter = await callToolAndParse(client, "pg_role_create", {
      name: writerRole,
      login: true,
      password: `E2e!${suffix}Aa`,
    });
    expectSuccess(createdWriter);

    const attrs = await callToolAndParse(client, "pg_role_attributes", {
      role: analystRole,
    });
    expectSuccess(attrs);

    const emptyGrants = await callToolAndParse(client, "pg_role_grants", {
      role: analystRole,
    });
    expectSuccess(emptyGrants);

    const granted = await callToolAndParse(client, "pg_role_grant", {
      role: analystRole,
      privileges: ["SELECT"],
      table: "test_products",
    });
    expectSuccess(granted);

    const grantsAfter = await callToolAndParse(client, "pg_role_grants", {
      role: analystRole,
    });
    expectSuccess(grantsAfter);

    const assigned = await callToolAndParse(client, "pg_role_assign", {
      role: analystRole,
      member: writerRole,
    });
    expectSuccess(assigned);

    const memberships = await callToolAndParse(client, "pg_user_roles", {
      role: writerRole,
    });
    expectSuccess(memberships);

    const setRes = await callToolAndParse(client, "pg_role_set", {
      role: analystRole,
    });
    expectSuccess(setRes);

    const resetRes = await callToolAndParse(client, "pg_role_set", {
      reset: true,
    });
    expectSuccess(resetRes);

    const revoked = await callToolAndParse(client, "pg_role_revoke", {
      role: analystRole,
      member: writerRole,
    });
    expectSuccess(revoked);

    const rlsOn = await callToolAndParse(client, "pg_role_rls_enable", {
      table: rlsTable,
      enable: true,
    });
    expectSuccess(rlsOn);

    const policies = await callToolAndParse(client, "pg_role_rls_policies", {
      table: rlsTable,
    });
    expectSuccess(policies);

    const rlsOff = await callToolAndParse(client, "pg_role_rls_enable", {
      table: rlsTable,
      enable: false,
    });
    expectSuccess(rlsOff);

    const droppedWriter = await callToolAndParse(client, "pg_role_drop", {
      name: writerRole,
    });
    expectSuccess(droppedWriter);
  });

  test("returns structured validation and P154 errors for invalid role inputs", async () => {
    const emptyCreate = await callToolAndParse(client, "pg_role_create", {});
    expect(emptyCreate.success).toBe(false);
    expect(typeof emptyCreate.error).toBe("string");

    const emptyDrop = await callToolAndParse(client, "pg_role_drop", {});
    expect(emptyDrop.success).toBe(false);
    expect(typeof emptyDrop.error).toBe("string");

    const missingRole = await callToolAndParse(client, "pg_role_attributes", {
      role: `nonexistent_role_${suffix}`,
    });
    expect(missingRole.success).toBe(false);
    expect(typeof missingRole.error).toBe("string");

    const missingRls = await callToolAndParse(client, "pg_role_rls_policies", {
      table: `nonexistent_table_${suffix}`,
    });
    expect(missingRls.success).toBe(false);
    expect(typeof missingRls.error).toBe("string");
  });
});
