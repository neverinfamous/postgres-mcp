/**
 * Payload Contract Tests: Security
 *
 * Validates response shapes and structured error paths for all 8 previously
 * uncovered security tools against an isolated worker PostgreSQL database.
 */

import { test, expect } from "./fixtures.js";
import type { Client } from "@modelcontextprotocol/client";
import {
  createClient,
  callToolAndParse,
  callToolRaw,
  expectSuccess,
} from "./helpers.js";

test.describe.configure({ mode: "serial" });

test.describe("Payload Contracts: Security", () => {
  let client: Client;

  test.beforeAll(async () => {
    client = await createClient();
  });

  test.afterAll(async () => {
    await client.close();
  });

  test("pg_security_ssl_status returns SSL summary", async () => {
    const payload = await callToolAndParse(client, "pg_security_ssl_status", {});
    expectSuccess(payload);
    expect(typeof payload.sslEnabled).toBe("boolean");
  });

  test("pg_security_encryption_status returns encryption posture", async () => {
    const payload = await callToolAndParse(
      client,
      "pg_security_encryption_status",
      {},
    );
    expectSuccess(payload);
    expect(typeof payload.sslEnabled).toBe("boolean");
    expect(typeof payload.pgcryptoAvailable).toBe("boolean");
  });

  test("pg_security_password_validate scores strong and weak passwords", async () => {
    const strong = await callToolAndParse(
      client,
      "pg_security_password_validate",
      { password: "Str0ng!Pass#2026" },
    );
    expectSuccess(strong);
    expect(typeof strong.strength).toBe("number");
    expect(strong.strength as number).toBeGreaterThanOrEqual(80);
    expect(strong.meetsPolicy).toBe(true);

    const weak = await callToolAndParse(
      client,
      "pg_security_password_validate",
      { password: "123456" },
    );
    expectSuccess(weak);
    expect(weak.strength as number).toBeLessThan(20);

    const emptyErr = await callToolAndParse(
      client,
      "pg_security_password_validate",
      {},
    );
    expect(emptyErr.success).toBe(false);
    expect(typeof emptyErr.error).toBe("string");
  });

  test("pg_security_mask_data masks email, credit_card, ssn, and partial", async () => {
    const email = await callToolAndParse(client, "pg_security_mask_data", {
      value: "user@example.com",
      type: "email",
    });
    expectSuccess(email);
    expect(String(email.masked)).toContain("@example.com");

    const cc = await callToolAndParse(client, "pg_security_mask_data", {
      value: "4111111111111111",
      type: "credit_card",
    });
    expectSuccess(cc);
    expect(String(cc.masked)).toMatch(/^4111.+1111$/);

    const ssn = await callToolAndParse(client, "pg_security_mask_data", {
      value: "555-12-3456",
      type: "ssn",
    });
    expectSuccess(ssn);
    expect(String(ssn.masked)).toMatch(/3456$/);

    const partial = await callToolAndParse(client, "pg_security_mask_data", {
      value: "sensitive-data",
      type: "partial",
      keepFirst: 3,
      keepLast: 2,
    });
    expectSuccess(partial);
    expect(String(partial.masked).startsWith("sen")).toBe(true);
    expect(String(partial.masked).endsWith("ta")).toBe(true);

    const invalidType = await callToolAndParse(
      client,
      "pg_security_mask_data",
      { value: "test", type: "invalid_type" },
    );
    expect(invalidType.success).toBe(false);
    expect(typeof invalidType.error).toBe("string");
  });

  test("pg_security_user_privileges returns roles and handles missing role", async () => {
    const all = await callToolAndParse(
      client,
      "pg_security_user_privileges",
      {},
    );
    expectSuccess(all);
    expect(Array.isArray(all.users)).toBe(true);
    expect(typeof all.count).toBe("number");

    const pg = await callToolAndParse(client, "pg_security_user_privileges", {
      user: "postgres",
    });
    expectSuccess(pg);

    const summary = await callToolAndParse(
      client,
      "pg_security_user_privileges",
      { summary: true },
    );
    expectSuccess(summary);

    const missing = await callToolAndParse(
      client,
      "pg_security_user_privileges",
      { user: "nonexistent_role_e2e_xyz" },
    );
    expect(missing.success).toBe(false);
    expect(typeof missing.error).toBe("string");
  });

  test("pg_security_sensitive_tables scans schema and rejects fake schema", async () => {
    const payload = await callToolAndParse(
      client,
      "pg_security_sensitive_tables",
      { schema: "public", patterns: ["email", "password"] },
    );
    expectSuccess(payload);
    expect(Array.isArray(payload.patternsUsed)).toBe(true);

    const missing = await callToolAndParse(
      client,
      "pg_security_sensitive_tables",
      { schema: "fake_schema_e2e_xyz" },
    );
    expect(missing.success).toBe(false);
    expect(typeof missing.error).toBe("string");
  });

  test("pg_security_firewall_status and pg_security_firewall_rules return HBA state", async () => {
    const status = await callToolAndParse(
      client,
      "pg_security_firewall_status",
      {},
    );
    expect(typeof status.success).toBe("boolean");

    const rules = await callToolAndParse(
      client,
      "pg_security_firewall_rules",
      {},
    );
    expect(typeof rules.success).toBe("boolean");
    if (rules.success === true) {
      expect(Array.isArray(rules.rules)).toBe(true);
      expect(typeof rules.count).toBe("number");
    }

    const badType = await callToolRaw(client, "pg_security_firewall_rules", {
      type: 999,
    });
    expect(badType.isError).toBe(true);
  });
});
