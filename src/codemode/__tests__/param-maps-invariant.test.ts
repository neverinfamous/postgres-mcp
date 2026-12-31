/**
 * postgres-mcp - Code Mode Parameter-Map Schema Invariant Tests (`DP-01`)
 *
 * Ensures every key in `POSITIONAL_PARAM_MAP`, `ARRAY_WRAP_MAP`, and
 * `OBJECT_WRAP_MAP` resolves to at least one real PostgresAdapter tool and
 * every mapped parameter name exists in that tool's `inputSchema.shape`.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseAcorn } from "acorn";
import { describe, expect, it } from "vitest";
import { sliceChecklistBody } from "../../../scripts/verify-ssot-checks.ts";
import { PostgresAdapter } from "../../adapters/postgresql/postgres-adapter.js";
import { JsonbAggSchema } from "../../adapters/postgresql/schemas/jsonb/basic-extra.js";
import { TOP_LEVEL_ALIASES } from "../api/aliases.js";
import { toolNameToMethodName } from "../api/group-api.js";
import { METHOD_ALIASES } from "../api/maps-aliases.js";
import { GROUP_EXAMPLES } from "../api/maps-examples.js";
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

interface AstNode {
  readonly type: string;
  readonly [key: string]: unknown;
}

function isAstNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

function getPropertyKeyName(key: unknown): string | undefined {
  if (!isAstNode(key)) return undefined;
  if (key.type === "Identifier" && typeof key.name === "string") {
    return key.name;
  }
  if (key.type === "Literal" && typeof key.value === "string") {
    return key.value;
  }
  return undefined;
}

function extractPgGroupMethodCall(
  callee: unknown,
): { readonly group: string; readonly method: string } | undefined {
  if (!isAstNode(callee) || callee.type !== "MemberExpression") {
    return undefined;
  }
  if (callee.computed === true) return undefined;
  const obj = callee.object;
  const prop = callee.property;
  if (
    !isAstNode(obj) ||
    obj.type !== "MemberExpression" ||
    obj.computed === true ||
    !isAstNode(prop) ||
    prop.type !== "Identifier" ||
    typeof prop.name !== "string"
  ) {
    return undefined;
  }
  const rootObj = obj.object;
  const groupProp = obj.property;
  if (
    !isAstNode(rootObj) ||
    rootObj.type !== "Identifier" ||
    rootObj.name !== "pg" ||
    !isAstNode(groupProp) ||
    groupProp.type !== "Identifier" ||
    typeof groupProp.name !== "string"
  ) {
    return undefined;
  }
  return { group: groupProp.name, method: prop.name };
}

function extractPgTopLevelCall(callee: unknown): string | undefined {
  if (!isAstNode(callee) || callee.type !== "MemberExpression") {
    return undefined;
  }
  if (callee.computed === true) return undefined;
  const obj = callee.object;
  const prop = callee.property;
  if (
    !isAstNode(obj) ||
    obj.type !== "Identifier" ||
    obj.name !== "pg" ||
    !isAstNode(prop) ||
    prop.type !== "Identifier" ||
    typeof prop.name !== "string" ||
    prop.name === "help"
  ) {
    return undefined;
  }
  return prop.name;
}

function walkAst(node: unknown, visit: (current: AstNode) => void): void {
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visit);
    return;
  }
  if (!isAstNode(node)) return;
  visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end") continue;
    walkAst(value, visit);
  }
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

  it("validates GROUP_EXAMPLES object-literal argument keys against live tool schemas", () => {
    const mismatches: string[] = [];
    for (const [group, examples] of Object.entries(GROUP_EXAMPLES)) {
      for (const example of examples) {
        const sanitized = example.replaceAll("[...]", "[]");
        const source = `async () => { ${sanitized} }`;
        const ast = parseAcorn(source, {
          ecmaVersion: 2022,
          sourceType: "module",
        });
        walkAst(ast, (node) => {
          if (node.type !== "CallExpression") return;
          const call = extractPgGroupMethodCall(node.callee);
          if (call === undefined) return;
          const args = Array.isArray(node.arguments) ? node.arguments : [];
          const firstArg = args[0];
          if (!isAstNode(firstArg) || firstArg.type !== "ObjectExpression") {
            return;
          }
          const qualified = `${call.group}.${call.method}`;
          const target = lookup.byGroupMethod.get(qualified);
          if (target === undefined) {
            mismatches.push(`example ${group}: unresolved ${qualified}`);
            return;
          }
          const properties = Array.isArray(firstArg.properties)
            ? firstArg.properties
            : [];
          for (const prop of properties) {
            if (!isAstNode(prop) || prop.type !== "Property") continue;
            if (prop.computed === true) continue;
            const propName = getPropertyKeyName(prop.key);
            if (propName === undefined) continue;
            if (!target.keys.has(propName)) {
              mismatches.push(
                `example ${group} (${qualified} -> ${target.toolName}): unknown param "${propName}"`,
              );
            }
          }
        });
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("validates non-error-probe checklist object-literal keys against live tool schemas", () => {
    const adapter = new PostgresAdapter();
    const byToolName = new Map<string, ToolParamInfo>();
    for (const tool of adapter.getToolDefinitions()) {
      byToolName.set(tool.name, {
        toolName: tool.name,
        group: tool.group,
        keys: getSchemaKeys(tool.inputSchema),
      });
    }
    const byTopLevelAlias = new Map<string, ToolParamInfo>();
    for (const { group, bindingName, methodName } of TOP_LEVEL_ALIASES) {
      const target = lookup.byGroupMethod.get(`${group}.${methodName}`);
      if (target !== undefined) {
        byTopLevelAlias.set(bindingName, target);
      }
    }

    const unknownKeyProbeRe =
      /^(?:unexpected|unknown|invalidParam|extraKey|bogusKey)/i;
    const objectPlaceholderRe = /(?:^|[,{])\s*\.\.\.\s*(?=[,}])/;
    const callTokenRe =
      /`((?:await\s+)?(?:pg_[a-z0-9_]+|pg\.[a-z0-9_-]+\.[a-zA-Z0-9_]+|pg\.[a-zA-Z0-9_]+)\(\{[^`]*\}\))`/g;
    const fencedBlockOpenRe = /^```(?:js|javascript|ts|typescript)\b/i;
    const fencedBlockCloseRe = /^```\s*$/;
    const suiteDirs = [
      "test-server/test-tool-groups",
      "test-server/test-tool-groups-codemode",
      "test-server/test-advanced",
    ];
    const mismatches: string[] = [];

    const checkCallAst = (
      ast: unknown,
      contextLabel: string,
      isErrorProbeLine: boolean,
    ): void => {
      walkAst(ast, (node) => {
        if (node.type !== "CallExpression") return;
        const args = Array.isArray(node.arguments) ? node.arguments : [];
        const firstArg = args[0];
        if (!isAstNode(firstArg) || firstArg.type !== "ObjectExpression") {
          return;
        }
        let target: ToolParamInfo | undefined;
        let label: string | undefined;
        const cmCall = extractPgGroupMethodCall(node.callee);
        const topAlias =
          cmCall === undefined ? extractPgTopLevelCall(node.callee) : undefined;
        if (cmCall !== undefined) {
          label = `${cmCall.group}.${cmCall.method}`;
          target = lookup.byGroupMethod.get(label);
        } else if (topAlias !== undefined) {
          label = `pg.${topAlias}`;
          target = byTopLevelAlias.get(topAlias);
        } else if (
          isAstNode(node.callee) &&
          node.callee.type === "Identifier" &&
          typeof node.callee.name === "string" &&
          node.callee.name !== "pg_execute_code"
        ) {
          label = node.callee.name;
          target = byToolName.get(label);
        }
        if (target === undefined || label === undefined) return;
        const properties = Array.isArray(firstArg.properties)
          ? firstArg.properties
          : [];
        for (const prop of properties) {
          if (!isAstNode(prop) || prop.type !== "Property") continue;
          if (prop.computed === true) continue;
          const propName = getPropertyKeyName(prop.key);
          if (propName === undefined) continue;
          if (isErrorProbeLine && unknownKeyProbeRe.test(propName)) {
            continue;
          }
          if (!target.keys.has(propName)) {
            mismatches.push(
              `${contextLabel} (${label} -> ${target.toolName}): unknown param "${propName}"`,
            );
          }
        }
      });
    };

    for (const suiteDir of suiteDirs) {
      const absDir = path.resolve(process.cwd(), suiteDir);
      const files = fs
        .readdirSync(absDir)
        .filter((f) => f.startsWith("test-") && f.endsWith(".md"))
        .sort();
      for (const file of files) {
        const text = fs.readFileSync(path.join(absDir, file), "utf8");
        const body =
          suiteDir === "test-server/test-advanced"
            ? text
            : sliceChecklistBody(text);
        const lines = body.split(/\r?\n/);
        let inFence = false;
        let fenceStartLine = 0;
        let fenceLines: string[] = [];

        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] ?? "";
          if (!inFence && fencedBlockOpenRe.test(line.trim())) {
            inFence = true;
            fenceStartLine = i + 1;
            fenceLines = [];
            continue;
          }
          if (inFence) {
            if (fencedBlockCloseRe.test(line.trim())) {
              const blockSource = fenceLines.join("\n");
              if (!objectPlaceholderRe.test(blockSource)) {
                let ast: unknown;
                try {
                  ast = parseAcorn(`async () => {\n${blockSource}\n}`, {
                    ecmaVersion: 2022,
                    sourceType: "module",
                  });
                } catch (err: unknown) {
                  if (!(err instanceof SyntaxError)) throw err;
                  ast = undefined;
                }
                if (ast !== undefined) {
                  const hasErrorMarker =
                    blockSource.includes("🔴") ||
                    blockSource.includes("unrecognized") ||
                    blockSource.includes(".strict()");
                  checkCallAst(
                    ast,
                    `${suiteDir}/${file}:${String(fenceStartLine)}`,
                    hasErrorMarker,
                  );
                }
              }
              inFence = false;
              fenceLines = [];
            } else {
              fenceLines.push(line);
            }
            continue;
          }

          if (
            line.includes("🔴") &&
            (line.includes("unrecognized") || line.includes(".strict()"))
          ) {
            continue;
          }
          callTokenRe.lastIndex = 0;
          let match: RegExpExecArray | null;
          while ((match = callTokenRe.exec(line)) !== null) {
            const snippet = match[1];
            if (snippet === undefined || objectPlaceholderRe.test(snippet)) {
              continue;
            }
            let ast: unknown;
            try {
              ast = parseAcorn(`async () => { ${snippet} }`, {
                ecmaVersion: 2022,
                sourceType: "module",
              });
            } catch (err: unknown) {
              if (!(err instanceof SyntaxError)) throw err;
              continue;
            }
            checkCallAst(
              ast,
              `${suiteDir}/${file}:${String(i + 1)}`,
              line.includes("🔴"),
            );
          }
        }
      }
    }

    expect(mismatches).toEqual([]);
  }, 15_000);
});
