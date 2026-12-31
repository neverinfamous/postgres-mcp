/**
 * postgres-mcp - Code Mode AST Node Security Rules
 *
 * [INTENT]: Static deny-lists and node-level violation checks for forbidden globals,
 * prototype/reflective member access, and computed property destructuring.
 * [BOUNDARY]: Pure AST inspection helpers over Acorn nodes; dynamic computed
 * `MemberExpression` (`obj[expr]`) bypasses the static deny-list intentionally, leaving
 * `isolated-vm` isolation and bootstrap intrinsic pinning as the primary boundary.
 */

import { isRecord } from "../utils/type-guards.js";
import { resolveStaticStringExpr } from "./ast-constant-eval.js";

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

/** Return `true` if `name` matches any forbidden member or prototype-mutation property. */
export function isForbiddenPropName(name: string): boolean {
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

/** Check a single Acorn AST node for forbidden syntax, member access, destructuring, or identifiers. */
export function checkNodeViolations(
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
