/**
 * postgres-mcp - Code Mode AST Static String & Scope Binding Evaluator
 *
 * [INTENT]: Static string expression evaluation and constant propagation with
 * separate function-vs-block lexical undo tracking for `var`/`let`/`const`.
 */

import { isRecord } from "../utils/type-guards.js";

export type ScopeUndoMap = Map<string, string | undefined>;

export const MAX_STATIC_STRING_LEN = 256;

export interface ScopeUndoContext {
  readonly fnScopeUndo: ScopeUndoMap | undefined;
  readonly blockScopeUndo: ScopeUndoMap | undefined;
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
  let totalLen = 0;
  for (const el of obj["elements"]) {
    const part = resolveStaticStringExpr(el, env, depth + 1);
    if (part === null) return null;
    totalLen += part.length + (parts.length > 0 ? sep.length : 0);
    if (totalLen > MAX_STATIC_STRING_LEN) return null;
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
    if (acc.length > MAX_STATIC_STRING_LEN) return null;
    if (i < exprs.length) {
      const resolvedExpr = resolveStaticStringExpr(exprs[i], env, depth + 1);
      if (resolvedExpr === null) return null;
      if (acc.length + resolvedExpr.length > MAX_STATIC_STRING_LEN) return null;
      acc += resolvedExpr;
    }
  }
  return acc;
}

export function resolveStaticStringExpr(
  node: unknown,
  env?: ReadonlyMap<string, string>,
  depth = 0,
): string | null {
  if (depth > 16 || !isRecord(node)) return null;
  if (node["type"] === "Literal" && typeof node["value"] === "string") {
    return node["value"].length <= MAX_STATIC_STRING_LEN ? node["value"] : null;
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
    if (left !== null && right !== null && left.length + right.length <= MAX_STATIC_STRING_LEN) {
      return left + right;
    }
  }
  return null;
}

export function recordVarDeclarator(
  decl: Record<string, unknown>,
  kind: string,
  env: Map<string, string>,
  scopes: ScopeUndoContext,
  preservePrev?: (value: string) => boolean,
): void {
  if (
    (kind !== "const" && kind !== "let" && kind !== "var") ||
    decl["type"] !== "VariableDeclarator"
  ) {
    return;
  }
  const id = decl["id"];
  const targetUndo =
    kind === "var"
      ? scopes.fnScopeUndo
      : (scopes.blockScopeUndo ?? scopes.fnScopeUndo);
  if (!isRecord(id)) return;
  if (id["type"] !== "Identifier" || typeof id["name"] !== "string") {
    invalidatePatternBindings(id, env, targetUndo, scopes.fnScopeUndo);
    if (
      kind === "var" &&
      scopes.blockScopeUndo !== undefined &&
      scopes.blockScopeUndo !== scopes.fnScopeUndo
    ) {
      invalidatePatternBindings(id, env, scopes.blockScopeUndo, undefined, preservePrev);
    }
    return;
  }
  const name = id["name"];
  const prev = env.get(name);
  if (targetUndo !== undefined && !targetUndo.has(name)) {
    targetUndo.set(name, prev);
  }
  // [INVARIANT]: Also snapshot into fnScopeUndo so inner block-shadowed let/const reassignments cannot poison outer bindings after function exit.
  if (scopes.fnScopeUndo !== undefined && !scopes.fnScopeUndo.has(name)) {
    scopes.fnScopeUndo.set(name, prev);
  }
  // [INVARIANT]: Restore outer forbidden `var` bindings on conditional/block exit so `if (cond) var x = "safe"` cannot mask outer forbidden values.
  if (
    kind === "var" &&
    scopes.blockScopeUndo !== undefined &&
    scopes.blockScopeUndo !== scopes.fnScopeUndo &&
    !scopes.blockScopeUndo.has(name) &&
    prev !== undefined &&
    (preservePrev === undefined || preservePrev(prev))
  ) {
    scopes.blockScopeUndo.set(name, prev);
  }
  const val = resolveStaticStringExpr(decl["init"], env);
  if (val !== null) env.set(name, val);
  else env.delete(name);
}

/**
 * Invalidate constant-folded string bindings for any identifier introduced or
 * overwritten by a pattern (`Identifier`, `ArrayPattern`, `ObjectPattern`,
 * `AssignmentPattern`, or `RestElement`), optionally recording prior values in `undo` and `fnUndo`.
 */
export function invalidatePatternBindings(
  target: unknown,
  env: Map<string, string>,
  undo?: ScopeUndoMap,
  fnUndo?: ScopeUndoMap,
  preservePrev?: (value: string) => boolean,
): void {
  if (!isRecord(target)) return;
  const type = target["type"];
  if (type === "Identifier" && typeof target["name"] === "string") {
    const name = target["name"];
    const prev = env.get(name);
    // [INVARIANT]: On reassignments, restore prior outer values only when `preservePrev` marks them forbidden; otherwise record `undefined` so scope exit drops stale safe strings.
    const saved =
      prev !== undefined && (preservePrev === undefined || preservePrev(prev))
        ? prev
        : undefined;
    if (undo !== undefined && !undo.has(name)) {
      undo.set(name, saved);
    }
    if (fnUndo !== undefined && !fnUndo.has(name)) {
      fnUndo.set(name, saved);
    }
    env.delete(name);
  } else if (type === "ArrayPattern" && Array.isArray(target["elements"])) {
    for (const el of target["elements"]) {
      invalidatePatternBindings(el, env, undo, fnUndo, preservePrev);
    }
  } else if (type === "ObjectPattern" && Array.isArray(target["properties"])) {
    for (const prop of target["properties"]) {
      if (isRecord(prop)) {
        invalidatePatternBindings(
          prop["value"] ?? prop["argument"],
          env,
          undo,
          fnUndo,
          preservePrev,
        );
      }
    }
  } else if (type === "AssignmentPattern") {
    invalidatePatternBindings(target["left"], env, undo, fnUndo, preservePrev);
  } else if (type === "RestElement") {
    invalidatePatternBindings(target["argument"], env, undo, fnUndo, preservePrev);
  }
}

export function recordAssignmentBinding(
  node: Record<string, unknown>,
  env: Map<string, string>,
  undo?: ScopeUndoMap,
  fnUndo?: ScopeUndoMap,
  preservePrev?: (value: string) => boolean,
): void {
  const op = node["operator"];
  if (op === "=" || op === "+=") {
    const left = node["left"];
    if (isRecord(left) && left["type"] === "Identifier" && typeof left["name"] === "string") {
      const name = left["name"];
      const prev = env.get(name);
      const saved =
        prev !== undefined && (preservePrev === undefined || preservePrev(prev))
          ? prev
          : undefined;
      if (undo !== undefined && !undo.has(name)) {
        undo.set(name, saved);
      }
      if (fnUndo !== undefined && !fnUndo.has(name)) {
        fnUndo.set(name, saved);
      }
      const rightVal = resolveStaticStringExpr(node["right"], env);
      if (op === "=") {
        if (rightVal !== null && rightVal.length <= MAX_STATIC_STRING_LEN) {
          env.set(name, rightVal);
        } else {
          env.delete(name);
        }
      } else if (
        prev !== undefined &&
        rightVal !== null &&
        prev.length + rightVal.length <= MAX_STATIC_STRING_LEN
      ) {
        env.set(name, prev + rightVal);
      } else {
        env.delete(name);
      }
      return;
    }
  }
  if (
    op === "=" ||
    op === "+=" ||
    op === "||=" ||
    op === "&&=" ||
    op === "??="
  ) {
    invalidatePatternBindings(node["left"], env, undo, fnUndo, preservePrev);
  }
}

export function restoreScopeUndo(
  env: Map<string, string>,
  undo: ScopeUndoMap,
): void {
  for (const [name, prev] of undo) {
    if (prev === undefined) env.delete(name);
    else env.set(name, prev);
  }
}
