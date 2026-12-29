/**
 * postgres-mcp - Code Mode Acorn AST Security Validator
 *
 * [INTENT]: Pre-execution linear-time AST walker that rejects prototype/reflective escapes,
 * dynamic `import()`, `with` statements, `import.meta`, dynamic computed destructuring,
 * and forbidden Node/V8 runtime globals before compiling inside `isolated-vm`.
 * [BOUNDARY]: Dynamic computed `MemberExpression` (`obj[expr]`) intentionally bypasses the
 * static deny-list (e.g., `({})["CONSTRUCTOR".toLowerCase()]`); `isolated-vm` isolation
 * and bootstrap intrinsic pinning remain the primary enforcement boundary.
 */

import { createHash } from "node:crypto";
import * as acorn from "acorn";
import type { SandboxResult } from "./types.js";
import { isRecord } from "../utils/type-guards.js";
import {
  extractAutoReturnOffsetFromAst,
  WRAPPER_PREFIX,
} from "./auto-return.js";
import {
  invalidatePatternBindings,
  recordAssignmentBinding,
  recordVarDeclarator,
  resolveStaticStringExpr,
  restoreScopeUndo,
  type ScopeUndoContext,
  type ScopeUndoMap,
} from "./ast-constant-eval.js";

// [INVARIANT]: Bounded LRU (MAX_AST_CACHE_SIZE = 500) caches only validated-safe script keys -> auto-return offset; never caches rejections.
const astHashCache = new Map<string, number | null>();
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

  if (nodeType === "MemberExpression") {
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
      (parentType === "PropertyDefinition" && parentKey === "key") ||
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

const MAX_AST_DEPTH = 256;
const FUNCTION_SCOPE_NODES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "StaticBlock",
]);
const BLOCK_SCOPE_NODES = new Set([
  "BlockStatement",
  "SwitchStatement",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "CatchClause",
]);

function validateAstChildren(
  node: Record<string, unknown>,
  nodeType: string,
  env: Map<string, string>,
  depth: number,
  scopes: ScopeUndoContext,
): string | null {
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
        const err = validateAstNode(item, env, nodeType, key, ownComputed, depth + 1, scopes);
        if (err !== null) return err;
      }
    } else if (isRecord(value)) {
      const err = validateAstNode(value, env, nodeType, key, ownComputed, depth + 1, scopes);
      if (err !== null) return err;
    }
  }
  return null;
}

function validateInBranchScope(
  node: unknown,
  env: Map<string, string>,
  parentType: string,
  parentKey: string,
  depth: number,
  scopes: ScopeUndoContext,
): string | null {
  const branchUndo: ScopeUndoMap = new Map<string, string | undefined>();
  const branchScopes: ScopeUndoContext = {
    fnScopeUndo: scopes.fnScopeUndo,
    blockScopeUndo: branchUndo,
  };
  try {
    return validateAstNode(node, env, parentType, parentKey, false, depth + 1, branchScopes);
  } finally {
    restoreScopeUndo(env, branchUndo);
  }
}

function validateBranchingChildren(
  node: Record<string, unknown>,
  nodeType: string,
  env: Map<string, string>,
  depth: number,
  scopes: ScopeUndoContext,
): string | null {
  if (nodeType === "ForStatement") {
    // [INVARIANT]: Traverse `init -> test -> body -> update` in runtime order so `update` cannot mask iteration-1 bindings in `body`.
    const initErr = validateAstNode(node["init"], env, nodeType, "init", false, depth + 1, scopes);
    if (initErr !== null) return initErr;
    const testErr = validateAstNode(node["test"], env, nodeType, "test", false, depth + 1, scopes);
    if (testErr !== null) return testErr;
    const bodyErr = validateAstNode(node["body"], env, nodeType, "body", false, depth + 1, scopes);
    if (bodyErr !== null) return bodyErr;
    return validateAstNode(node["update"], env, nodeType, "update", false, depth + 1, scopes);
  }
  if (nodeType === "IfStatement" || nodeType === "ConditionalExpression") {
    const testErr = validateAstNode(node["test"], env, nodeType, "test", false, depth + 1, scopes);
    if (testErr !== null) return testErr;
    const consErr = validateInBranchScope(node["consequent"], env, nodeType, "consequent", depth, scopes);
    if (consErr !== null) return consErr;
    if (node["alternate"] !== undefined && node["alternate"] !== null) {
      return validateInBranchScope(node["alternate"], env, nodeType, "alternate", depth, scopes);
    }
    return null;
  }
  if (nodeType === "SwitchCase") {
    if (node["test"] !== undefined && node["test"] !== null) {
      const testErr = validateAstNode(node["test"], env, nodeType, "test", false, depth + 1, scopes);
      if (testErr !== null) return testErr;
    }
    const consequent = node["consequent"];
    if (!Array.isArray(consequent)) return null;
    const branchUndo: ScopeUndoMap = new Map<string, string | undefined>();
    const branchScopes: ScopeUndoContext = {
      fnScopeUndo: scopes.fnScopeUndo,
      blockScopeUndo: branchUndo,
    };
    try {
      for (const stmt of consequent) {
        if (!isRecord(stmt)) continue;
        const err = validateAstNode(stmt, env, nodeType, "consequent", false, depth + 1, branchScopes);
        if (err !== null) return err;
      }
      return null;
    } finally {
      restoreScopeUndo(env, branchUndo);
    }
  }
  return validateAstChildren(node, nodeType, env, depth, scopes);
}

function validateOrderedChildren(
  node: Record<string, unknown>,
  nodeType: string,
  env: Map<string, string>,
  depth: number,
  scopes: ScopeUndoContext,
): string | null {
  // [INVARIANT]: Validate RHS/initializer before mutating LHS/binding env so self-referencing expressions cannot bypass constant propagation.
  if (nodeType === "AssignmentExpression") {
    const rightErr = validateAstNode(node["right"], env, nodeType, "right", false, depth + 1, scopes);
    if (rightErr !== null) return rightErr;
    const leftErr = validateAstNode(node["left"], env, nodeType, "left", false, depth + 1, scopes);
    if (leftErr !== null) return leftErr;
    recordAssignmentBinding(
      node,
      env,
      scopes.blockScopeUndo ?? scopes.fnScopeUndo,
      scopes.fnScopeUndo,
      isForbiddenPropName,
    );
    return null;
  }
  if (nodeType === "VariableDeclaration") {
    const kind = typeof node["kind"] === "string" ? node["kind"] : "";
    const declarations = node["declarations"];
    if (!Array.isArray(declarations)) return null;
    for (const decl of declarations) {
      if (!isRecord(decl)) continue;
      if (decl["init"] !== undefined) {
        const initErr = validateAstNode(decl["init"], env, "VariableDeclarator", "init", false, depth + 2, scopes);
        if (initErr !== null) return initErr;
      }
      const idErr = validateAstNode(decl["id"], env, "VariableDeclarator", "id", false, depth + 2, scopes);
      if (idErr !== null) return idErr;
      recordVarDeclarator(decl, kind, env, scopes, isForbiddenPropName);
    }
    return null;
  }
  if (nodeType === "ForInStatement" || nodeType === "ForOfStatement") {
    const rightErr = validateAstNode(node["right"], env, nodeType, "right", false, depth + 1, scopes);
    if (rightErr !== null) return rightErr;
    const leftNode = node["left"];
    const leftErr = validateAstNode(leftNode, env, nodeType, "left", false, depth + 1, scopes);
    if (leftErr !== null) return leftErr;
    if (isRecord(leftNode) && leftNode["type"] !== "VariableDeclaration") {
      // [INVARIANT]: Scope invalidation to enclosing function so nested uncalled functions cannot erase outer constant-folded bindings.
      invalidatePatternBindings(
        leftNode,
        env,
        scopes.blockScopeUndo ?? scopes.fnScopeUndo,
        scopes.fnScopeUndo,
        isForbiddenPropName,
      );
    }
    return validateAstNode(node["body"], env, nodeType, "body", false, depth + 1, scopes);
  }
  return validateBranchingChildren(node, nodeType, env, depth, scopes);
}

function validateAstNode(
  node: unknown,
  env: Map<string, string>,
  parentType?: string,
  parentKey?: string,
  parentComputed?: boolean,
  depth = 0,
  activeScopes: ScopeUndoContext = { fnScopeUndo: undefined, blockScopeUndo: undefined },
): string | null {
  if (depth > MAX_AST_DEPTH) {
    return `Code exceeds maximum AST nesting depth (${String(MAX_AST_DEPTH)}).`;
  }
  if (!isRecord(node)) return null;
  const nodeType = typeof node["type"] === "string" ? node["type"] : "";
  // [INVARIANT]: Separate fnScopeUndo from blockScopeUndo so nested function `var` declarations restore outer `const`/`let` bindings on function exit while persisting across inner block exits.
  const isFnBoundary = FUNCTION_SCOPE_NODES.has(nodeType);
  const isBlockBoundary = BLOCK_SCOPE_NODES.has(nodeType);
  const newUndo: ScopeUndoMap | undefined =
    isFnBoundary || isBlockBoundary ? new Map<string, string | undefined>() : undefined;
  const scopes: ScopeUndoContext = isFnBoundary
    ? { fnScopeUndo: newUndo, blockScopeUndo: newUndo }
    : isBlockBoundary
      ? { fnScopeUndo: activeScopes.fnScopeUndo, blockScopeUndo: newUndo }
      : activeScopes;
  try {
    if (isFnBoundary && Array.isArray(node["params"])) {
      for (const param of node["params"]) {
        invalidatePatternBindings(param, env, scopes.fnScopeUndo);
      }
    } else if (nodeType === "CatchClause" && node["param"] !== undefined) {
      invalidatePatternBindings(node["param"], env, scopes.blockScopeUndo, scopes.fnScopeUndo);
    }
    const violation = checkNodeViolations(
      node,
      nodeType,
      env,
      parentType,
      parentKey,
      parentComputed,
    );
    if (violation !== null) return violation;
    return validateOrderedChildren(node, nodeType, env, depth, scopes);
  } finally {
    if (newUndo !== undefined) restoreScopeUndo(env, newUndo);
  }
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
      ? `raw:${code}`
      : `sha256:${createHash("sha256").update(code, "utf8").digest("hex")}`;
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

  if (
    !isRecord(ast) ||
    !Array.isArray(ast["body"]) ||
    ast["body"].length !== 2 ||
    !isRecord(ast["body"][1]) ||
    ast["body"][1]["type"] !== "FunctionDeclaration"
  ) {
    return {
      error: buildValidationErrorResult(
        "Syntax error: malformed code block boundary",
      ),
      autoReturnOffset: null,
    };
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

/** Validate user code AST in strict mode before execution in `isolated-vm`; returns `null` if valid or a `SandboxResult` error. */
export function validateAstOrError(code: string): SandboxResult | null {
  return validateAstAndExtractOffset(code).error;
}
