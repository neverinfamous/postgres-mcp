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

  it("all openWorldHint values should be false (no external API calls)", () => {
    const external = tools.filter((t) => t.annotations?.openWorldHint === true);
    expect(
      external.map((t) => t.name),
      `${String(external.length)} tools have openWorldHint=true (unexpected for a DB server)`,
    ).toEqual([]);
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
