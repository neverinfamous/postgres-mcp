/**
 * postgres-mcp — Code Mode Auto-Return Transform (AST-Based)
 *
 * [INTENT]: Transforms user code so the final top-level `ExpressionStatement` is
 * implicitly returned from the `async function __pg_auto()` wrapper using `acorn` AST span positions,
 * eliminating trailing-comment `;` and string-literal parenthesis mis-splits.
 */

import * as acorn from "acorn";
import { isRecord } from "../utils/type-guards.js";

export const WRAPPER_PREFIX = '"use strict";\nasync function __pg_auto() {\n';
const WRAPPER_SUFFIX = "\n}";

export function extractAutoReturnOffsetFromAst(
  ast: unknown,
  codeLength: number,
): number | null {
  if (!isRecord(ast) || !Array.isArray(ast["body"])) return null;
  // [INVARIANT]: Index 1 assumes WRAPPER_PREFIX starts with exactly one prologue statement ("use strict";) before async function __pg_auto().
  const fnDecl: unknown = ast["body"][1];
  if (!isRecord(fnDecl) || fnDecl["type"] !== "FunctionDeclaration") return null;
  const block: unknown = fnDecl["body"];
  if (!isRecord(block) || !Array.isArray(block["body"])) return null;
  const stmts: unknown[] = block["body"];
  if (stmts.length === 0) return null;
  const lastStmt: unknown = stmts[stmts.length - 1];
  if (!isRecord(lastStmt) || lastStmt["type"] !== "ExpressionStatement") return null;
  const start = lastStmt["start"];
  if (typeof start !== "number") return null;
  const localOffset = start - WRAPPER_PREFIX.length;
  return localOffset >= 0 && localOffset < codeLength ? localOffset : null;
}

function findLastExpressionOffset(code: string): number | null {
  let ast: unknown;
  try {
    ast = acorn.parse(WRAPPER_PREFIX + code + WRAPPER_SUFFIX, {
      ecmaVersion: "latest",
      sourceType: "script",
    });
  } catch {
    return null;
  }
  return extractAutoReturnOffsetFromAst(ast, code.length);
}

/**
 * Prepend `return ` at a precomputed AST offset (used with `validateAstAndExtractOffset`
 * to avoid a duplicate `acorn.parse()` pass).
 */
export function applyAutoReturnAtOffset(
  code: string,
  offset: number | null,
): string {
  if (offset === null || code.trimEnd() === "") {
    return code;
  }
  return `${code.slice(0, offset)}return ${code.slice(offset)}`;
}

/**
 * Prepend `return ` to the final top-level `ExpressionStatement` in `code`.
 * Leaves `code` untouched when the last statement is non-expression control flow
 * or when syntax errors are present (so `validateAstOrError` surfaces the syntax error).
 */
export function transformAutoReturn(code: string): string {
  const trimmed = code.trimEnd();
  if (trimmed === "") return code;
  const offset = findLastExpressionOffset(code);
  return applyAutoReturnAtOffset(code, offset);
}
