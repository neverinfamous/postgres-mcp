/**
 * Tool Annotations Invariant Tests
 *
 * Structural enforcement: verifies EVERY registered tool has complete
 * annotations. This prevents regressions when adding new tools.
 *
 * These tests do not require a database connection — they inspect
 * the tool definition metadata returned by the adapter.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { PostgresAdapter } from "../adapters/postgresql/postgres-adapter.js";
import { isPostgresWriteTool } from "../adapters/postgresql/tools/codemode/index.js";
import { resolveToolRequiredScope } from "../auth/scope-map.js";
import { TOOL_GROUPS } from "../filtering/tool-constants.js";
import { getCategoryIcon } from "../utils/icons.js";
import type { ToolDefinition } from "../types/index.js";

let tools: ToolDefinition[];

beforeAll(() => {
  const adapter = new PostgresAdapter();
  tools = adapter.getToolDefinitions();
});

describe("Tool Annotations Invariants", () => {
  it("should have at least 200 tools registered", () => {
    expect(tools.length).toBeGreaterThanOrEqual(200);
  });

  it("every tool should have annotations", () => {
    const missing = tools.filter((t) => !t.annotations);
    expect(
      missing.map((t) => t.name),
      `${String(missing.length)} tools missing annotations`,
    ).toEqual([]);
  });

  it("every tool should have a title in annotations", () => {
    const missing = tools.filter((t) => !t.annotations?.title);
    expect(
      missing.map((t) => t.name),
      `${String(missing.length)} tools missing title`,
    ).toEqual([]);
  });

  it("every tool should have an explicit readOnlyHint", () => {
    const missing = tools.filter(
      (t) => t.annotations?.readOnlyHint === undefined,
    );
    expect(
      missing.map((t) => t.name),
      `${String(missing.length)} tools missing readOnlyHint`,
    ).toEqual([]);
  });

  it("every tool should have an explicit destructiveHint", () => {
    const missing = tools.filter(
      (t) => t.annotations?.destructiveHint === undefined,
    );
    expect(
      missing.map((t) => t.name),
      `${String(missing.length)} tools missing destructiveHint`,
    ).toEqual([]);
  });

  it("every tool should have an explicit idempotentHint", () => {
    const missing = tools.filter(
      (t) => typeof t.annotations?.idempotentHint !== "boolean",
    );
    expect(
      missing.map((t) => t.name),
      `${String(missing.length)} tools missing idempotentHint`,
    ).toEqual([]);
  });

  it("every tool should have an explicit sensitiveHint", () => {
    const missing = tools.filter(
      (t) => typeof t.annotations?.sensitiveHint !== "boolean",
    );
    expect(
      missing.map((t) => t.name),
      `${String(missing.length)} tools missing sensitiveHint`,
    ).toEqual([]);
  });

  it("every tool should have an explicit openWorldHint", () => {
    const missing = tools.filter(
      (t) => t.annotations?.openWorldHint === undefined,
    );
    expect(
      missing.map((t) => t.name),
      `${String(missing.length)} tools missing openWorldHint`,
    ).toEqual([]);
  });

  it("openWorldHint=true is restricted exclusively to Patroni external REST API tools", () => {
    const external = tools
      .filter((t) => t.annotations?.openWorldHint === true)
      .map((t) => t.name)
      .sort();
    expect(external).toEqual([...TOOL_GROUPS.patroni].sort());
  });

  it("should have zero contradictory annotations (readOnlyHint and destructiveHint)", () => {
    const contradictions = tools.filter(
      (t) =>
        t.annotations?.readOnlyHint === true &&
        t.annotations?.destructiveHint === true,
    );
    expect(contradictions.map((t) => t.name)).toEqual([]);
  });

  it("every readOnly tool should have idempotentHint=true", () => {
    const nonIdempotentReadOnly = tools.filter(
      (t) =>
        t.annotations?.readOnlyHint === true &&
        t.annotations?.idempotentHint !== true,
    );
    expect(nonIdempotentReadOnly.map((t) => t.name)).toEqual([]);
  });

  it("every tool should have a unique title", () => {
    const seen = new Map<string, string[]>();
    for (const t of tools) {
      const title = t.annotations?.title ?? "";
      seen.set(title, [...(seen.get(title) ?? []), t.name]);
    }
    const duplicates = [...seen.entries()].filter(([, names]) => names.length > 1);
    expect(duplicates).toEqual([]);
  });

  it("semantic regression checks for security, destructive, and idempotent tools", () => {
    const byName = new Map(tools.map((t) => [t.name, t]));

    for (const name of [
      "pg_security_audit",
      "pg_security_firewall_rules",
      "pg_security_user_privileges",
      "pg_security_encryption_status",
    ]) {
      const tool = byName.get(name);
      expect(tool?.annotations?.readOnlyHint).toBe(true);
      expect(tool?.annotations?.sensitiveHint).toBe(true);
      expect(tool?.annotations?.idempotentHint).toBe(true);
    }

    for (const name of ["pg_audit_restore_backup", "pg_reset_stats"]) {
      const tool = byName.get(name);
      expect(tool?.annotations?.readOnlyHint).toBe(false);
      expect(tool?.annotations?.destructiveHint).toBe(true);
    }

    for (const name of ["pg_upsert", "pg_server_config"]) {
      const tool = byName.get(name);
      expect(tool?.annotations?.idempotentHint).toBe(true);
    }
  });

  it("every tool title should use Title Case", () => {
    const minorWords = new Set([
      "in",
      "to",
      "of",
      "for",
      "and",
      "or",
      "by",
      "on",
      "at",
      "as",
      "from",
      "with",
      "the",
      "a",
      "an",
    ]);
    const brandWords = new Set(["pgBackRest"]);
    const nonTitleCase: Array<[string, string]> = [];

    for (const t of tools) {
      const title = t.annotations?.title ?? "";
      const words = title.split(/[\s/]+/).filter(Boolean);
      const hasLower = words.some(
        (w, i) =>
          !(i > 0 && minorWords.has(w)) &&
          !brandWords.has(w) &&
          /^[a-z]/.test(w),
      );
      if (hasLower) {
        nonTitleCase.push([t.name, title]);
      }
    }

    expect(nonTitleCase).toEqual([]);
  });

  it("idempotent extensions, maintenance, and role tools should have idempotentHint=true", () => {
    const byName = new Map(tools.map((t) => [t.name, t]));
    const expectedIdempotent = [
      "pg_vector_create_extension",
      "pg_postgis_create_extension",
      "pg_cron_create_extension",
      "pg_partman_create_extension",
      "pg_kcache_create_extension",
      "pg_citext_create_extension",
      "pg_ltree_create_extension",
      "pg_pgcrypto_create_extension",
      "pg_vacuum",
      "pg_vacuum_analyze",
      "pg_analyze",
      "pg_reindex",
      "pg_reload_conf",
      "pg_set_config",
      "pg_role_grant",
      "pg_role_revoke",
      "pg_role_assign",
      "pg_role_set",
      "pg_role_rls_enable",
      "pg_migration_init",
      "pg_partman_set_retention",
      "pg_enable_versioning",
    ];

    for (const name of expectedIdempotent) {
      const tool = byName.get(name);
      expect(tool, `${name} should be registered`).toBeDefined();
      expect(
        tool?.annotations?.idempotentHint,
        `${name} should have idempotentHint=true`,
      ).toBe(true);
    }
  });

  it("every readOnly tool should receive its category icon (never admin gear icon)", () => {
    const mismatched = tools
      .filter(
        (t) =>
          t.annotations?.readOnlyHint === true &&
          JSON.stringify(t.icons) !== JSON.stringify(getCategoryIcon(t.group)),
      )
      .map((t) => t.name);

    expect(mismatched).toEqual([]);
  });

  it("Code Mode readonly classification should match security and destructive fixes", () => {
    const byName = new Map(tools.map((t) => [t.name, t]));

    for (const name of [
      "pg_security_audit",
      "pg_security_firewall_rules",
      "pg_security_user_privileges",
      "pg_security_encryption_status",
    ]) {
      expect(isPostgresWriteTool(byName.get(name)!)).toBe(false);
    }

    for (const name of ["pg_audit_restore_backup", "pg_reset_stats"]) {
      expect(isPostgresWriteTool(byName.get(name)!)).toBe(true);
    }
  });

  it("OAuth scope floor resolution should enforce admin on security/destructive tools and read on read-only tools", () => {
    const byName = new Map(tools.map((t) => [t.name, t]));

    for (const name of [
      "pg_security_audit",
      "pg_security_firewall_rules",
      "pg_security_user_privileges",
      "pg_security_encryption_status",
      "pg_audit_restore_backup",
      "pg_reset_stats",
    ]) {
      expect(resolveToolRequiredScope(byName.get(name)!)).toBe("admin");
    }

    for (const name of ["pg_jsonb_normalize", "pg_alert_threshold_set"]) {
      expect(resolveToolRequiredScope(byName.get(name)!)).toBe("read");
    }
  });

  it("every tool should have a description", () => {
    const missing = tools.filter((t) => !t.description);
    expect(
      missing.map((t) => t.name),
      `${String(missing.length)} tools missing description`,
    ).toEqual([]);
  });

  it("every tool should have a group label", () => {
    const missing = tools.filter((t) => !t.group);
    expect(
      missing.map((t) => t.name),
      `${String(missing.length)} tools missing group`,
    ).toEqual([]);
  });
});
