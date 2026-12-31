/**
 * Tool Input Schema Invariants
 *
 * Structural enforcement for the Dual-Schema boundary: verifies that MCP-visible
 * registration inputSchemas (*SchemaBase) do not embed .strict(), z.preprocess/pipe,
 * .transform(), or array .max()/.superRefine() checks that trigger raw SDK -32602
 * errors instead of structured formatHandlerErrorResponse payloads.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { PostgresAdapter } from "../adapters/postgresql/postgres-adapter.js";
import type { ToolDefinition } from "../types/index.js";

interface ZodDefLike {
  readonly type?: string;
  readonly catchall?: { readonly def?: ZodDefLike };
  readonly checks?: readonly {
    readonly def?: { readonly check?: string };
    readonly _zod?: { readonly def?: { readonly check?: string } };
  }[];
  readonly shape?: Record<string, unknown>;
  readonly element?: unknown;
  readonly innerType?: unknown;
  readonly options?: readonly unknown[];
  readonly left?: unknown;
  readonly right?: unknown;
  readonly keyType?: unknown;
  readonly valueType?: unknown;
  readonly in?: unknown;
  readonly out?: unknown;
  readonly items?: readonly unknown[];
  readonly rest?: unknown;
  readonly getter?: () => unknown;
}

interface ZodTypeLike {
  readonly def?: ZodDefLike;
  readonly _zod?: { readonly def?: ZodDefLike };
}

function getDef(node: unknown): ZodDefLike | undefined {
  if (typeof node !== "object" || node === null) return undefined;
  const candidate = node as ZodTypeLike;
  return candidate._zod?.def ?? candidate.def;
}

function inspectSchema(
  node: unknown,
  path: string,
  visited: Set<unknown>,
  violations: string[],
): void {
  if (typeof node !== "object" || node === null || visited.has(node)) return;
  visited.add(node);

  const def = getDef(node);
  if (!def) return;

  const type = def.type;
  if (type === "pipe" || type === "transform") {
    violations.push(`${path}: disallowed '${type}' on MCP-visible inputSchema`);
  }

  if (type === "object" && def.catchall !== undefined) {
    const catchallDef = getDef(def.catchall);
    if (catchallDef?.type === "never") {
      violations.push(`${path}: disallowed .strict() object on MCP-visible inputSchema`);
    } else {
      inspectSchema(def.catchall, `${path}.<catchall>`, visited, violations);
    }
  }

  if (type === "array" && Array.isArray(def.checks)) {
    for (const check of def.checks) {
      const checkKind = check._zod?.def?.check ?? check.def?.check;
      if (checkKind === "max_length" || checkKind === "max_size" || checkKind === "custom") {
        violations.push(
          `${path}: disallowed array '${checkKind}' check on MCP-visible inputSchema`,
        );
      }
    }
  }

  if (def.shape && typeof def.shape === "object") {
    for (const [key, child] of Object.entries(def.shape)) {
      inspectSchema(child, `${path}.${key}`, visited, violations);
    }
  }
  if (def.element !== undefined) {
    inspectSchema(def.element, `${path}[]`, visited, violations);
  }
  if (def.innerType !== undefined) {
    inspectSchema(def.innerType, path, visited, violations);
  }
  if (Array.isArray(def.options)) {
    def.options.forEach((opt, idx) => {
      inspectSchema(opt, `${path}|${String(idx)}`, visited, violations);
    });
  }
  if (def.left !== undefined) inspectSchema(def.left, path, visited, violations);
  if (def.right !== undefined) inspectSchema(def.right, path, visited, violations);
  if (def.keyType !== undefined) inspectSchema(def.keyType, `${path}.<key>`, visited, violations);
  if (def.valueType !== undefined) inspectSchema(def.valueType, `${path}.<val>`, visited, violations);
  if (def.in !== undefined) inspectSchema(def.in, path, visited, violations);
  if (def.out !== undefined) inspectSchema(def.out, path, visited, violations);
  if (Array.isArray(def.items)) {
    def.items.forEach((item, idx) => {
      inspectSchema(item, `${path}[${String(idx)}]`, visited, violations);
    });
  }
  if (def.rest !== undefined) inspectSchema(def.rest, `${path}[...rest]`, visited, violations);
  if (typeof def.getter === "function") {
    inspectSchema(def.getter(), `${path}.<lazy>`, visited, violations);
  }
}

let tools: ToolDefinition[];

beforeAll(() => {
  const adapter = new PostgresAdapter();
  tools = adapter.getToolDefinitions();
});

describe("Tool Input Schema Dual-Schema Invariants", () => {
  it("no tool inputSchema uses .strict(), pipe/transform, or array .max()/.superRefine()", () => {
    const violations: string[] = [];
    for (const tool of tools) {
      inspectSchema(tool.inputSchema, tool.name, new Set<unknown>(), violations);
    }
    expect(violations).toEqual([]);
  });

  it("vector registration schemas accept oversized (>16,000) arrays so handlers return structured errors", () => {
    const oversized = Array.from({ length: 16_001 }, () => 0.1);
    const byName = new Map(tools.map((t) => [t.name, t]));

    const insertTool = byName.get("pg_vector_insert");
    expect(insertTool).toBeDefined();
    expect(
      (insertTool!.inputSchema as { safeParse: (v: unknown) => { success: boolean } }).safeParse({
        table: "t",
        column: "c",
        vector: oversized,
      }).success,
    ).toBe(true);

    const batchTool = byName.get("pg_vector_batch_insert");
    expect(batchTool).toBeDefined();
    expect(
      (batchTool!.inputSchema as { safeParse: (v: unknown) => { success: boolean } }).safeParse({
        table: "t",
        column: "c",
        vectors: [{ vector: oversized }],
      }).success,
    ).toBe(true);

    const distanceTool = byName.get("pg_vector_distance");
    expect(distanceTool).toBeDefined();
    expect(
      (distanceTool!.inputSchema as { safeParse: (v: unknown) => { success: boolean } }).safeParse({
        vector1: oversized,
        vector2: oversized,
      }).success,
    ).toBe(true);

    const normalizeTool = byName.get("pg_vector_normalize");
    expect(normalizeTool).toBeDefined();
    expect(
      (normalizeTool!.inputSchema as { safeParse: (v: unknown) => { success: boolean } }).safeParse({
        vector: oversized,
      }).success,
    ).toBe(true);
  });
});
