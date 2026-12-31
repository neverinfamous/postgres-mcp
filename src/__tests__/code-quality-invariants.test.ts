/**
 * Code-Quality Invariant Unit Tests
 *
 * [INVARIANT]:
 * 1. No unqualified key in `POSITIONAL_PARAM_MAP`, `ARRAY_WRAP_MAP`, or
 *    `OBJECT_WRAP_MAP` may resolve to more than one tool group across
 *    `TOOL_GROUPS` + `METHOD_ALIASES` (forces `"group.method"` keys on collision).
 * 2. Every `sanitizeTableName(...)` call in non-test tool handlers under
 *    `src/adapters/postgresql/tools/` must pass 2 arguments unconditionally
 *    (never 1-arg, never `undefined`, never stripping `"public"`).
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { TOOL_GROUPS } from "../filtering/tool-constants.js";
import { toolNameToMethodName } from "../codemode/api/group-api.js";
import {
  ARRAY_WRAP_MAP,
  METHOD_ALIASES,
  OBJECT_WRAP_MAP,
  POSITIONAL_PARAM_MAP,
} from "../codemode/api/maps.js";

function collectMethodToGroups(): Map<string, Set<string>> {
  const methodToGroups = new Map<string, Set<string>>();
  const record = (method: string, group: string): void => {
    let groups = methodToGroups.get(method);
    if (!groups) {
      groups = new Set<string>();
      methodToGroups.set(method, groups);
    }
    groups.add(group);
  };

  for (const [group, toolNames] of Object.entries(TOOL_GROUPS)) {
    for (const toolName of toolNames) {
      record(toolNameToMethodName(toolName, group), group);
    }
    const aliases = METHOD_ALIASES[group];
    if (aliases !== undefined) {
      for (const aliasName of Object.keys(aliases)) {
        record(aliasName, group);
      }
    }
  }
  return methodToGroups;
}

function findUnqualifiedCollisions(
  mapName: string,
  map: Record<string, unknown>,
  methodToGroups: Map<string, Set<string>>,
): string[] {
  const collisions: string[] = [];
  for (const key of Object.keys(map)) {
    if (key.includes(".")) continue;
    const groups = methodToGroups.get(key);
    if (groups && groups.size > 1) {
      collisions.push(
        `${mapName}.${key} collides across groups: ${[...groups].sort().join(", ")}`,
      );
    }
  }
  return collisions;
}

function walkToolSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__") continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkToolSourceFiles(fullPath));
    } else if (
      entry.isFile() &&
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".spec.ts") &&
      !entry.name.endsWith(".d.ts")
    ) {
      results.push(fullPath);
    }
  }
  return results;
}

function skipStringOrComment(src: string, idx: number): number {
  const ch = src[idx];
  const next = src[idx + 1];
  if (ch === "/" && next === "/") {
    const nl = src.indexOf("\n", idx + 2);
    return nl === -1 ? src.length : nl + 1;
  }
  if (ch === "/" && next === "*") {
    const close = src.indexOf("*/", idx + 2);
    return close === -1 ? src.length : close + 2;
  }
  if (ch === "'" || ch === '"' || ch === "`") {
    let i = idx + 1;
    while (i < src.length) {
      if (src[i] === "\\") {
        i += 2;
        continue;
      }
      if (src[i] === ch) return i + 1;
      i++;
    }
    return src.length;
  }
  return idx;
}

function splitCallArgs(src: string, openParenIdx: number): string[] | null {
  const args: string[] = [];
  let depth = 1;
  let argStart = openParenIdx + 1;
  let i = openParenIdx + 1;

  while (i < src.length && depth > 0) {
    const skipped = skipStringOrComment(src, i);
    if (skipped !== i) {
      i = skipped;
      continue;
    }
    const ch = src[i];
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) {
        const last = src.slice(argStart, i).trim();
        if (last !== "" || args.length > 0) args.push(last);
        return args;
      }
    } else if (ch === "," && depth === 1) {
      args.push(src.slice(argStart, i).trim());
      argStart = i + 1;
    }
    i++;
  }
  return null;
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

function findSanitizeTableNameViolations(
  repoRoot: string,
  filePath: string,
): string[] {
  const src = readFileSync(filePath, "utf8");
  const rel = relative(repoRoot, filePath).replace(/\\/g, "/");
  const needle = "sanitizeTableName(";
  const violations: string[] = [];
  let i = 0;

  while (i < src.length) {
    const skipped = skipStringOrComment(src, i);
    if (skipped !== i) {
      i = skipped;
      continue;
    }
    if (
      src.startsWith(needle, i) &&
      !isIdentChar(src[i - 1])
    ) {
      const openParenIdx = i + needle.length - 1;
      // Skip function definition declarations like `export function sanitizeTableName(`
      const prefix = src.slice(Math.max(0, i - 16), i);
      if (!/function\s+$/.test(prefix)) {
        const args = splitCallArgs(src, openParenIdx);
        const line = src.slice(0, i).split("\n").length;
        if (args === null) {
          violations.push(`${rel}:${String(line)} unclosed sanitizeTableName() call`);
        } else if (args.length < 2) {
          violations.push(
            `${rel}:${String(line)} sanitizeTableName() must pass explicit 2nd schema argument`,
          );
        } else {
          const schemaArg = (args[1] ?? "").replace(/\s+/g, " ");
          if (
            schemaArg === "undefined" ||
            /(!==|===)\s*["']public["']/.test(schemaArg)
          ) {
            violations.push(
              `${rel}:${String(line)} sanitizeTableName() omits/strips "public": ${schemaArg}`,
            );
          }
        }
      }
      i = openParenIdx + 1;
      continue;
    }
    i++;
  }
  return violations;
}

describe("code-quality invariants", () => {
  it("keeps POSITIONAL_PARAM_MAP, ARRAY_WRAP_MAP, and OBJECT_WRAP_MAP free of unqualified cross-group collisions", () => {
    const methodToGroups = collectMethodToGroups();
    const collisions = [
      ...findUnqualifiedCollisions(
        "POSITIONAL_PARAM_MAP",
        POSITIONAL_PARAM_MAP,
        methodToGroups,
      ),
      ...findUnqualifiedCollisions(
        "ARRAY_WRAP_MAP",
        ARRAY_WRAP_MAP,
        methodToGroups,
      ),
      ...findUnqualifiedCollisions(
        "OBJECT_WRAP_MAP",
        OBJECT_WRAP_MAP,
        methodToGroups,
      ),
    ];
    expect(collisions).toEqual([]);
  });

  it("passes an unconditional schema argument to every sanitizeTableName() call under tools/", () => {
    const repoRoot = process.cwd();
    const toolsDir = join(repoRoot, "src", "adapters", "postgresql", "tools");
    const files = walkToolSourceFiles(toolsDir);
    expect(files.length).toBeGreaterThan(0);

    const violations = files.flatMap((filePath) =>
      findSanitizeTableNameViolations(repoRoot, filePath),
    );
    expect(violations).toEqual([]);
  });
});
