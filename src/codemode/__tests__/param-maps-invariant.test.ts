/**
 * postgres-mcp - Code Mode Parameter-Map Schema Invariant Tests (`DP-01`)
 *
 * Ensures every key in `POSITIONAL_PARAM_MAP`, `ARRAY_WRAP_MAP`, and
 * `OBJECT_WRAP_MAP` resolves to at least one real PostgresAdapter tool and
 * every mapped parameter name exists in that tool's `inputSchema.shape`.
 */

import { describe, expect, it } from "vitest";
import { PostgresAdapter } from "../../adapters/postgresql/postgres-adapter.js";
import { JsonbAggSchema } from "../../adapters/postgresql/schemas/jsonb/basic-extra.js";
import { TOP_LEVEL_ALIASES } from "../api/aliases.js";
import { toolNameToMethodName } from "../api/group-api.js";
import { METHOD_ALIASES } from "../api/maps-aliases.js";
import {
  ARRAY_WRAP_MAP,
  OBJECT_WRAP_MAP,
  POSITIONAL_PARAM_MAP,
} from "../api/maps-params.js";
import { normalizeParams } from "../api/normalize.js";

interface ToolParamInfo {
  readonly toolName: string;
  readonly group: string;
  readonly keys: ReadonlySet<string>;
}

function getSchemaKeys(inputSchema: unknown): ReadonlySet<string> {
  if (
    typeof inputSchema === "object" &&
    inputSchema !== null &&
    "shape" in inputSchema
  ) {
    const shape = (inputSchema as { shape?: unknown }).shape;
    if (typeof shape === "object" && shape !== null) {
      return new Set(Object.keys(shape));
    }
  }
  return new Set();
}

function buildLookup(): {
  byGroupMethod: Map<string, ToolParamInfo>;
  byMethod: Map<string, ToolParamInfo[]>;
} {
  const adapter = new PostgresAdapter();
  const tools = adapter.getToolDefinitions();
  const byGroupMethod = new Map<string, ToolParamInfo>();
  const byMethod = new Map<string, ToolParamInfo[]>();

  const registerUnqualified = (name: string, info: ToolParamInfo): void => {
    const existing = byMethod.get(name);
    if (existing !== undefined) {
      if (!existing.some((e) => e.toolName === info.toolName)) {
        existing.push(info);
      }
    } else {
      byMethod.set(name, [info]);
    }
  };

  for (const tool of tools) {
    const method = toolNameToMethodName(tool.name, tool.group);
    const info: ToolParamInfo = {
      toolName: tool.name,
      group: tool.group,
      keys: getSchemaKeys(tool.inputSchema),
    };
    byGroupMethod.set(`${tool.group}.${method}`, info);
    registerUnqualified(method, info);
  }

  for (const [group, aliases] of Object.entries(METHOD_ALIASES)) {
    for (const [aliasName, canonicalName] of Object.entries(aliases)) {
      const target = byGroupMethod.get(`${group}.${canonicalName}`);
      if (target === undefined) continue;
      if (!byGroupMethod.has(`${group}.${aliasName}`)) {
        byGroupMethod.set(`${group}.${aliasName}`, target);
      }
      registerUnqualified(aliasName, target);
    }
  }

  for (const { group, bindingName, methodName } of TOP_LEVEL_ALIASES) {
    const target = byGroupMethod.get(`${group}.${methodName}`);
    if (target === undefined) continue;
    registerUnqualified(bindingName, target);
  }

  const fuzzyTarget = byGroupMethod.get("text.fuzzyMatch");
  if (fuzzyTarget !== undefined) {
    for (const wrapper of ["soundex", "metaphone"]) {
      byGroupMethod.set(`text.${wrapper}`, fuzzyTarget);
      registerUnqualified(wrapper, fuzzyTarget);
    }
  }

  return { byGroupMethod, byMethod };
}

function resolveTargets(
  key: string,
  lookup: ReturnType<typeof buildLookup>,
): ToolParamInfo[] {
  if (key.includes(".")) {
    const hit = lookup.byGroupMethod.get(key);
    return hit !== undefined ? [hit] : [];
  }
  return lookup.byMethod.get(key) ?? [];
}

describe("Code Mode parameter-map schema invariants", () => {
  const lookup = buildLookup();

  it("maps every POSITIONAL_PARAM_MAP entry to valid tool schema keys", () => {
    const mismatches: string[] = [];
    for (const [key, mapping] of Object.entries(POSITIONAL_PARAM_MAP)) {
      const targets = resolveTargets(key, lookup);
      if (targets.length === 0) {
        mismatches.push(`${key}: unresolved method`);
        continue;
      }
      const params = Array.isArray(mapping) ? mapping : [mapping];
      for (const target of targets) {
        for (const param of params) {
          if (!target.keys.has(param)) {
            mismatches.push(
              `${key} -> ${target.toolName}: missing param "${param}"`,
            );
          }
        }
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("maps every ARRAY_WRAP_MAP entry to a valid tool schema key", () => {
    const mismatches: string[] = [];
    for (const [key, wrapKey] of Object.entries(ARRAY_WRAP_MAP)) {
      const targets = resolveTargets(key, lookup);
      if (targets.length === 0) {
        mismatches.push(`${key}: unresolved method`);
        continue;
      }
      for (const target of targets) {
        if (!target.keys.has(wrapKey)) {
          mismatches.push(
            `${key} -> ${target.toolName}: missing wrap key "${wrapKey}"`,
          );
        }
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("maps every OBJECT_WRAP_MAP entry to a valid tool schema key", () => {
    const mismatches: string[] = [];
    for (const [key, config] of Object.entries(OBJECT_WRAP_MAP)) {
      const targets = resolveTargets(key, lookup);
      if (targets.length === 0) {
        mismatches.push(`${key}: unresolved method`);
        continue;
      }
      for (const target of targets) {
        if (!target.keys.has(config.wrapKey)) {
          mismatches.push(
            `${key} -> ${target.toolName}: missing wrapKey "${config.wrapKey}"`,
          );
        }
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("normalizes positional pg.jsonb.agg(table, select) and preserves select in JsonbAggSchema", () => {
    const normalized = normalizeParams(
      "agg",
      ["test_jsonb_docs", ["metadata"]],
      "jsonb",
    );
    expect(normalized).toEqual({
      table: "test_jsonb_docs",
      select: ["metadata"],
    });
    const parsed = JsonbAggSchema.parse(normalized);
    expect(parsed.table).toBe("test_jsonb_docs");
    expect(parsed.select).toEqual(["metadata"]);
  });
});
