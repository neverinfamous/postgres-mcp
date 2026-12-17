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

// [INVARIANT]: Bounded LRU (MAX_AST_CACHE_SIZE = 500) caches only validated-safe script keys -> auto-return offset; never caches rejections.
const astHashCache = new Map<string, number | null>();
const MAX_AST_CACHE_SIZE = 500;
const WRAPPER_PREFIX = '"use strict";\nasync function __wrapper() {\n';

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
): string | null {
  const properties = n["properties"];
  if (!Array.isArray(properties)) return null;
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
        return `Property access to '${name}' is forbidden.`;
      }
      continue;
    }
    const resolved = resolveStaticStringExpr(key, env);
    if (resolved === null) {
      return "Dynamic computed property destructuring is forbidden in sandbox code.";
    }
    if (isForbiddenPropName(resolved)) {
      return `Property access to '${resolved}' is forbidden.`;
    }
  }
  return null;
}

function checkMemberProperty(
  n: Record<string, unknown>,
  env: ReadonlyMap<string, string>,
): string | null {
  const prop = n["property"];
  if (!isRecord(prop)) return null;
  const computed = n["computed"] === true;
  if (
    !computed &&
    prop["type"] === "Identifier" &&
    typeof prop["name"] === "string" &&
    isForbiddenPropName(prop["name"])
  ) {
    return `Property access to '${prop["name"]}' is forbidden.`;
  }
  if (!computed) return null;
  const staticProp = resolveStaticStringExpr(prop, env);
  if (staticProp !== null && isForbiddenPropName(staticProp)) {
    return `Property access to '${staticProp}' is forbidden.`;
  }
  return null;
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
): string | null {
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
    return `'${label}' is forbidden in sandbox code.`;
  }

  if (nodeType === "VariableDeclaration") {
    recordVarBinding(node, env);
  } else if (nodeType === "AssignmentExpression") {
    recordAssignmentBinding(node, env);
  } else if (nodeType === "MemberExpression") {
    const err = checkMemberProperty(node, env);
    if (err !== null) return err;
  } else if (nodeType === "ObjectPattern") {
    const err = checkObjectPatternProps(node, env);
    if (err !== null) return err;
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
    return `Access to '${node["name"]}' is forbidden.`;
  }
  return null;
}

function validateAstNode(
  node: unknown,
  env: Map<string, string>,
  parentType?: string,
  parentKey?: string,
  parentComputed?: boolean,
): string | null {
  if (!isRecord(node)) return null;
  const nodeType = typeof node["type"] === "string" ? node["type"] : "";
  const violation = checkNodeViolations(
    node,
    nodeType,
    env,
    parentType,
    parentKey,
    parentComputed,
  );
  if (violation !== null) return violation;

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
        if (!isRecord(item)) continue;
        const err = validateAstNode(item, env, nodeType, key, ownComputed);
        if (err !== null) return err;
      }
    } else if (isRecord(value)) {
      const err = validateAstNode(value, env, nodeType, key, ownComputed);
      if (err !== null) return err;
    }
  }
  return null;
}

function extractAutoReturnOffsetFromAst(
  ast: unknown,
  codeLength: number,
): number | null {
  if (!isRecord(ast) || !Array.isArray(ast["body"])) return null;
  const fnDecl: unknown = ast["body"][1];
  if (!isRecord(fnDecl) || fnDecl["type"] !== "FunctionDeclaration") return null;
  const block: unknown = fnDecl["body"];
  if (!isRecord(block) || !Array.isArray(block["body"])) return null;
  const stmts: unknown[] = block["body"];
  if (stmts.length === 0) return null;
  const lastStmt: unknown = stmts[stmts.length - 1];
  if (!isRecord(lastStmt) || lastStmt["type"] !== "ExpressionStatement") {
    return null;
  }
  const start = lastStmt["start"];
  if (typeof start !== "number") return null;
  const localOffset = start - WRAPPER_PREFIX.length;
  return localOffset >= 0 && localOffset < codeLength ? localOffset : null;
}

function buildValidationErrorResult(message: string): SandboxResult {
  return {
    success: false,
    error: `Code validation failed: ${message}`,
    metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
  };
}

/**
 * Validate user code AST and extract the cached top-level auto-return offset
 * in a single `acorn.parse()` pass.
 */
export function validateAstAndExtractOffset(code: string): {
  error: SandboxResult | null;
  autoReturnOffset: number | null;
} {
  if (code.includes("\x00")) {
    return {
      error: buildValidationErrorResult(
        "Null bytes are not allowed in sandbox code.",
      ),
      autoReturnOffset: null,
    };
  }
  const codeHash =
    code.length <= 2048
      ? code
      : createHash("sha256").update(code, "utf8").digest("hex");
  const cachedOffset = astHashCache.get(codeHash);
  if (cachedOffset !== undefined) {
    astHashCache.delete(codeHash);
    astHashCache.set(codeHash, cachedOffset);
    return { error: null, autoReturnOffset: cachedOffset };
  }

  let ast: unknown;
  try {
    ast = acorn.parse(`${WRAPPER_PREFIX}${code}\n}`, {
      ecmaVersion: "latest",
      sourceType: "script",
    });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    return { error: buildValidationErrorResult(message), autoReturnOffset: null };
  }

  const violation = validateAstNode(ast, new Map<string, string>());
  if (violation !== null) {
    return {
      error: buildValidationErrorResult(violation),
      autoReturnOffset: null,
    };
  }

  const autoReturnOffset = extractAutoReturnOffsetFromAst(ast, code.length);
  if (astHashCache.size >= MAX_AST_CACHE_SIZE) {
    const firstKey = astHashCache.keys().next().value;
    if (firstKey !== undefined) astHashCache.delete(firstKey);
  }
  astHashCache.set(codeHash, autoReturnOffset);
  return { error: null, autoReturnOffset };
}

/**
 * Validate user code AST in strict mode before execution in `isolated-vm`.
 * Returns `null` if valid, or a `SandboxResult` error payload on failure.
 */
export function validateAstOrError(code: string): SandboxResult | null {
  return validateAstAndExtractOffset(code).error;
}
