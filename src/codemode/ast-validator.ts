/**
 * postgres-mcp - Code Mode Acorn AST Security Validator
 *
 * [INTENT]: Pre-execution linear-time AST walker that rejects prototype/reflective escapes,
 * dynamic `import()`, `with` statements, `import.meta`, dynamic computed destructuring,
 * and forbidden Node/V8 runtime globals before compiling inside `isolated-vm`.
 */

import { createHash } from "node:crypto";
import * as acorn from "acorn";
import type { SandboxResult } from "./types.js";
import { isRecord } from "../utils/type-guards.js";
import { ValidationError } from "../types/index.js";

// [INVARIANT]: Bounded LRU (MAX_AST_CACHE_SIZE = 500) caches only validated-safe script keys; never caches rejections.
const astHashCache = new Set<string>();
const MAX_AST_CACHE_SIZE = 500;

const FORBIDDEN_IDENTIFIERS = new Set([
  "process",
  "require",
  "global",
  "globalThis",
  "eval",
  "Function",
  "Proxy",
  "Reflect",
  "WebAssembly",
  "SharedArrayBuffer",
  "Atomics",
  "WeakRef",
  "FinalizationRegistry",
  "Symbol",
  "import",
]);

const FORBIDDEN_MEMBER_PROPS = new Set([
  "constructor",
  "__proto__",
  "prototype",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

const DESTRUCTURE_PROTOTYPE_PROPS = new Set([
  "getPrototypeOf",
  "setPrototypeOf",
  "defineProperty",
  "defineProperties",
]);

function isForbiddenPropName(name: string): boolean {
  return (
    FORBIDDEN_MEMBER_PROPS.has(name) || DESTRUCTURE_PROTOTYPE_PROPS.has(name)
  );
}

function resolveArrayJoinCall(
  node: Record<string, unknown>,
  env: ReadonlyMap<string, string> | undefined,
  depth: number,
): string | null {
  const callee = node["callee"];
  const args = node["arguments"];
  if (
    !isRecord(callee) ||
    callee["type"] !== "MemberExpression" ||
    callee["computed"] === true
  ) {
    return null;
  }
  const prop = callee["property"];
  if (
    !isRecord(prop) ||
    prop["type"] !== "Identifier" ||
    prop["name"] !== "join"
  ) {
    return null;
  }
  const obj = callee["object"];
  if (
    !isRecord(obj) ||
    obj["type"] !== "ArrayExpression" ||
    !Array.isArray(obj["elements"])
  ) {
    return null;
  }
  let sep = ",";
  if (Array.isArray(args) && args.length > 0) {
    if (args.length > 1) return null;
    const resolvedSep = resolveStaticStringExpr(args[0], env, depth + 1);
    if (resolvedSep === null) return null;
    sep = resolvedSep;
  }
  const parts: string[] = [];
  for (const el of obj["elements"]) {
    const part = resolveStaticStringExpr(el, env, depth + 1);
    if (part === null) return null;
    parts.push(part);
  }
  return parts.join(sep);
}

function resolveTemplateLiteralExpr(
  node: Record<string, unknown>,
  env: ReadonlyMap<string, string> | undefined,
  depth: number,
): string | null {
  const quasis = node["quasis"];
  const exprs = node["expressions"];
  if (
    !Array.isArray(quasis) ||
    !Array.isArray(exprs) ||
    quasis.length !== exprs.length + 1
  ) {
    return null;
  }
  let acc = "";
  for (let i = 0; i < quasis.length; i++) {
    const q: unknown = quasis[i];
    const qValue = isRecord(q) ? q["value"] : undefined;
    const cooked = isRecord(qValue) ? qValue["cooked"] : undefined;
    if (typeof cooked !== "string") return null;
    acc += cooked;
    if (i < exprs.length) {
      const resolvedExpr = resolveStaticStringExpr(exprs[i], env, depth + 1);
      if (resolvedExpr === null) return null;
      acc += resolvedExpr;
    }
  }
  return acc;
}

function resolveStaticStringExpr(
  node: unknown,
  env?: ReadonlyMap<string, string>,
  depth = 0,
): string | null {
  if (depth > 16 || !isRecord(node)) return null;
  if (node["type"] === "Literal" && typeof node["value"] === "string") {
    return node["value"];
  }
  if (
    node["type"] === "Identifier" &&
    typeof node["name"] === "string" &&
    env !== undefined
  ) {
    return env.get(node["name"]) ?? null;
  }
  if (node["type"] === "CallExpression") {
    return resolveArrayJoinCall(node, env, depth);
  }
  if (node["type"] === "TemplateLiteral") {
    return resolveTemplateLiteralExpr(node, env, depth);
  }
  if (node["type"] === "BinaryExpression" && node["operator"] === "+") {
    const left = resolveStaticStringExpr(node["left"], env, depth + 1);
    const right = resolveStaticStringExpr(node["right"], env, depth + 1);
    if (left !== null && right !== null) return left + right;
  }
  return null;
}

function checkObjectPatternProps(
  n: Record<string, unknown>,
  env: ReadonlyMap<string, string>,
): void {
  const properties = n["properties"];
  if (!Array.isArray(properties)) return;
  for (const prop of properties) {
    if (!isRecord(prop) || prop["type"] !== "Property") continue;
    const key = prop["key"];
    if (!isRecord(key)) continue;
    const computed = prop["computed"] === true;
    if (!computed) {
      const name =
        key["type"] === "Identifier" && typeof key["name"] === "string"
          ? key["name"]
          : resolveStaticStringExpr(key, env);
      if (name !== null && isForbiddenPropName(name)) {
        throw new ValidationError(`Property access to '${name}' is forbidden.`);
      }
      continue;
    }
    const resolved = resolveStaticStringExpr(key, env);
    if (resolved === null) {
      throw new ValidationError(
        "Dynamic computed property destructuring is forbidden in sandbox code.",
      );
    }
    if (isForbiddenPropName(resolved)) {
      throw new ValidationError(
        `Property access to '${resolved}' is forbidden.`,
      );
    }
  }
}

function checkMemberProperty(
  n: Record<string, unknown>,
  env: ReadonlyMap<string, string>,
): void {
  const prop = n["property"];
  if (!isRecord(prop)) return;
  const computed = n["computed"] === true;
  if (
    !computed &&
    prop["type"] === "Identifier" &&
    typeof prop["name"] === "string" &&
    isForbiddenPropName(prop["name"])
  ) {
    throw new ValidationError(
      `Property access to '${prop["name"]}' is forbidden.`,
    );
  }
  if (!computed) return;
  const staticProp = resolveStaticStringExpr(prop, env);
  if (staticProp !== null && isForbiddenPropName(staticProp)) {
    throw new ValidationError(
      `Property access to '${staticProp}' is forbidden.`,
    );
  }
}

function recordVarBinding(
  node: Record<string, unknown>,
  env: Map<string, string>,
): void {
  const declarations = node["declarations"];
  const kind = node["kind"];
  if (
    (kind !== "const" && kind !== "let" && kind !== "var") ||
    !Array.isArray(declarations)
  ) {
    return;
  }
  for (const decl of declarations) {
    if (!isRecord(decl) || decl["type"] !== "VariableDeclarator") continue;
    const id = decl["id"];
    if (
      !isRecord(id) ||
      id["type"] !== "Identifier" ||
      typeof id["name"] !== "string"
    ) {
      continue;
    }
    const val = resolveStaticStringExpr(decl["init"], env);
    if (val !== null) env.set(id["name"], val);
    else env.delete(id["name"]);
  }
}

function recordAssignmentBinding(
  node: Record<string, unknown>,
  env: Map<string, string>,
): void {
  const left = node["left"];
  if (
    !isRecord(left) ||
    left["type"] !== "Identifier" ||
    typeof left["name"] !== "string"
  ) {
    return;
  }
  const op = node["operator"];
  if (op === "=") {
    const val = resolveStaticStringExpr(node["right"], env);
    if (val !== null) env.set(left["name"], val);
    else env.delete(left["name"]);
  } else if (op === "+=") {
    const prev = env.get(left["name"]);
    const rhs = resolveStaticStringExpr(node["right"], env);
    if (prev !== undefined && rhs !== null) env.set(left["name"], prev + rhs);
    else env.delete(left["name"]);
  }
}

function checkNodeViolations(
  node: Record<string, unknown>,
  nodeType: string,
  env: Map<string, string>,
  parentType?: string,
  parentKey?: string,
  parentComputed?: boolean,
): void {
  if (
    nodeType === "WithStatement" ||
    nodeType === "ImportExpression" ||
    nodeType === "MetaProperty"
  ) {
    const label =
      nodeType === "WithStatement"
        ? "with"
        : nodeType === "ImportExpression"
          ? "import()"
          : "import.meta";
    throw new ValidationError(`'${label}' is forbidden in sandbox code.`);
  }

  if (nodeType === "VariableDeclaration") {
    recordVarBinding(node, env);
  } else if (nodeType === "AssignmentExpression") {
    recordAssignmentBinding(node, env);
  } else if (nodeType === "MemberExpression") {
    checkMemberProperty(node, env);
  } else if (nodeType === "ObjectPattern") {
    checkObjectPatternProps(node, env);
  }

  const isNonComputedPropertyKey =
    parentComputed !== true &&
    ((parentType === "MemberExpression" && parentKey === "property") ||
      (parentType === "Property" && parentKey === "key") ||
      (parentType === "MethodDefinition" && parentKey === "key"));

  if (
    nodeType === "Identifier" &&
    !isNonComputedPropertyKey &&
    typeof node["name"] === "string" &&
    FORBIDDEN_IDENTIFIERS.has(node["name"])
  ) {
    throw new ValidationError(`Access to '${node["name"]}' is forbidden.`);
  }
}

function validateAstNode(
  node: unknown,
  env: Map<string, string>,
  parentType?: string,
  parentKey?: string,
  parentComputed?: boolean,
): void {
  if (!isRecord(node)) return;
  const nodeType = typeof node["type"] === "string" ? node["type"] : "";
  checkNodeViolations(
    node,
    nodeType,
    env,
    parentType,
    parentKey,
    parentComputed,
  );

  const ownComputed = node["computed"] === true;
  for (const key in node) {
    if (
      key === "loc" ||
      key === "start" ||
      key === "end" ||
      !Object.hasOwn(node, key)
    ) {
      continue;
    }
    const value = node[key];
    if (typeof value !== "object" || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isRecord(item)) {
          validateAstNode(item, env, nodeType, key, ownComputed);
        }
      }
    } else if (isRecord(value)) {
      validateAstNode(value, env, nodeType, key, ownComputed);
    }
  }
}

/**
 * Validate user code AST in strict mode before execution in `isolated-vm`.
 * Returns `null` if valid, or a `SandboxResult` error payload on failure.
 */
export function validateAstOrError(code: string): SandboxResult | null {
  try {
    if (code.includes("\x00")) {
      throw new ValidationError("Null bytes are not allowed in sandbox code.");
    }
    const codeHash =
      code.length <= 2048
        ? code
        : createHash("sha256").update(code, "utf8").digest("hex");
    if (astHashCache.has(codeHash)) {
      astHashCache.delete(codeHash);
      astHashCache.add(codeHash);
      return null;
    }

    const wrappedCode = `"use strict";\nasync function __wrapper() {\n${code}\n}`;
    const ast = acorn.parse(wrappedCode, {
      ecmaVersion: "latest",
      sourceType: "script",
    });
    validateAstNode(ast, new Map<string, string>());

    if (astHashCache.size >= MAX_AST_CACHE_SIZE) {
      const firstKey = astHashCache.values().next().value;
      if (firstKey !== undefined) astHashCache.delete(firstKey);
    }
    astHashCache.add(codeHash);
    return null;
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    return {
      success: false,
      error: `Code validation failed: ${message}`,
      metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
    };
  }
}
