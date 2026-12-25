/**
 * postgres-mcp - DDL Secondary Scope Target Extraction
 *
 * [INTENT]: Extracts secondary relation, column-type, constraint-expression,
 * and sequence `OWNED BY` targets for `pg_create_table`, `pg_create_partitioned_table`,
 * and `pg_create_sequence`.
 * [INVARIANT]: Every exported extractor fails closed (returning `false`) when
 * targets cannot be statically scoped or when multi-dot identifiers appear.
 */

import type { extractSqlRelations } from "../utils/pg-sql-relations.js";
import { tokenizePgSql, type PgToken } from "../utils/pg-sql-lexer.js";
import { isRecord } from "../utils/type-guards.js";
import type { ScopedTarget } from "./scope-target-extraction.js";

const UNQUALIFIED_BUILTIN_SCHEMAS = new Set(["pg_catalog"]);

export interface DdlTargetDeps {
  readonly sequenceTargetFunctions: ReadonlySet<string>;
  readonly pushQualifiedRelation: (
    rawTable: string,
    defaultSchema: string,
    explicitSchema: string | undefined,
    targets: ScopedTarget[],
  ) => boolean;
  readonly scanSqlAndSequenceTargets: (
    sql: string,
    targets: ScopedTarget[],
  ) => {
    ok: boolean;
    extracted: ReturnType<typeof extractSqlRelations>;
    seqCount: number;
  };
}

function extractColumnTypeTargets(
  colType: string,
  targets: ScopedTarget[],
  sequenceTargetFunctions: ReadonlySet<string>,
): boolean {
  let tokens: PgToken[];
  try {
    tokens = tokenizePgSql(colType);
  } catch {
    return false;
  }
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const isSeqFn =
      (tok?.kind === "word" || tok?.kind === "ident") &&
      sequenceTargetFunctions.has(tok.lower);
    if (isSeqFn && tokens[i + 1]?.kind === "lparen") {
      return false;
    }
    if (tokens[i + 1]?.kind === "dot") {
      if (tokens[i + 3]?.kind === "dot") return false;
      const schemaTok = tok;
      const typeTok = tokens[i + 2];
      if (
        (schemaTok?.kind === "word" || schemaTok?.kind === "ident") &&
        (typeTok?.kind === "word" || typeTok?.kind === "ident")
      ) {
        if (
          sequenceTargetFunctions.has(typeTok.lower) &&
          tokens[i + 3]?.kind === "lparen"
        ) {
          return false;
        }
        const schemaName =
          schemaTok.kind === "ident" ? schemaTok.raw : schemaTok.lower;
        const typeName =
          typeTok.kind === "ident" ? typeTok.raw : typeTok.lower;
        if (schemaName === "" || typeName === "") return false;
        if (!UNQUALIFIED_BUILTIN_SCHEMAS.has(schemaName)) {
          targets.push({ schema: schemaName, table: typeName });
        }
        i += 2;
      } else {
        return false;
      }
    }
  }
  return true;
}

function extractSqlExpressionRelations(
  expr: string,
  targets: ScopedTarget[],
  deps: DdlTargetDeps,
): boolean {
  const scanned = deps.scanSqlAndSequenceTargets(expr, targets);
  if (!scanned.ok) return false;
  for (const rel of scanned.extracted) {
    targets.push({ schema: rel.schema ?? "public", table: rel.table });
  }
  return true;
}

function pushReferenceTableTarget(
  rawRefTable: string,
  defaultSchema: string,
  explicitSchema: string | undefined,
  targets: ScopedTarget[],
  deps: DdlTargetDeps,
): boolean {
  const trimmed = rawRefTable.trim();
  if (trimmed === "") return true;
  // [INVARIANT]: Unqualified `REFERENCES "tbl"` emitted by `table-ddl-builders.ts`
  // is resolved by PostgreSQL via `search_path` (`public`), NOT the created table's
  // schema; authorize `"public"` as well as `defaultSchema` when they differ.
  if (!trimmed.includes(".")) {
    if (!deps.pushQualifiedRelation(trimmed, "public", undefined, targets)) {
      return false;
    }
    if (defaultSchema !== "public") {
      return deps.pushQualifiedRelation(
        trimmed,
        defaultSchema,
        explicitSchema,
        targets,
      );
    }
    return true;
  }
  return deps.pushQualifiedRelation(
    trimmed,
    defaultSchema,
    explicitSchema,
    targets,
  );
}

function extractReferenceTarget(
  refs: unknown,
  defaultSchema: string,
  explicitSchema: string | undefined,
  targets: ScopedTarget[],
  deps: DdlTargetDeps,
): boolean {
  if (isRecord(refs) && typeof refs["table"] === "string" && refs["table"].trim() !== "") {
    return pushReferenceTableTarget(
      refs["table"],
      defaultSchema,
      explicitSchema,
      targets,
      deps,
    );
  }
  if (typeof refs === "string" && refs.trim() !== "") {
    const parenIdx = refs.indexOf("(");
    const refTable = parenIdx >= 0 ? refs.slice(0, parenIdx) : refs;
    return pushReferenceTableTarget(
      refTable,
      defaultSchema,
      explicitSchema,
      targets,
      deps,
    );
  }
  return true;
}

export function extractCreateTableSecondaryTargets(
  args: Record<string, unknown>,
  defaultSchema: string,
  explicitSchema: string | undefined,
  targets: ScopedTarget[],
  deps: DdlTargetDeps,
): boolean {
  const columns = args["columns"];
  if (Array.isArray(columns)) {
    for (const col of columns) {
      if (!isRecord(col)) continue;
      if (
        !extractReferenceTarget(
          col["references"],
          defaultSchema,
          explicitSchema,
          targets,
          deps,
        )
      ) {
        return false;
      }
      const colType = col["type"];
      if (
        typeof colType === "string" &&
        colType.trim() !== "" &&
        !extractColumnTypeTargets(colType, targets, deps.sequenceTargetFunctions)
      ) {
        return false;
      }
      for (const exprKey of ["default", "defaultValue", "check"] as const) {
        const expr = col[exprKey];
        if (
          typeof expr === "string" &&
          expr.trim() !== "" &&
          !extractSqlExpressionRelations(expr, targets, deps)
        ) {
          return false;
        }
      }
    }
  }
  const constraints = args["constraints"];
  if (Array.isArray(constraints)) {
    for (const c of constraints) {
      if (!isRecord(c)) continue;
      if (
        !extractReferenceTarget(
          c["references"],
          defaultSchema,
          explicitSchema,
          targets,
          deps,
        )
      ) {
        return false;
      }
      const expr = c["expression"];
      if (
        typeof expr === "string" &&
        expr.trim() !== "" &&
        !extractSqlExpressionRelations(expr, targets, deps)
      ) {
        return false;
      }
    }
  }
  return true;
}

function readQuotedIdentSegment(
  s: string,
  start: number,
): { value: string; next: number } | null {
  let out = "";
  let i = start + 1;
  while (i < s.length) {
    if (s[i] !== '"') {
      out += s[i] ?? "";
      i++;
      continue;
    }
    if (s[i + 1] === '"') {
      out += '"';
      i += 2;
      continue;
    }
    return out === "" ? null : { value: out, next: i + 1 };
  }
  return null;
}

function parseDottedIdentifiers(raw: string): string[] | null {
  const s = raw.trim();
  if (s === "") return null;
  const parts: string[] = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i] ?? "")) i++;
    if (i >= s.length) return null;
    if (s[i] === '"') {
      const seg = readQuotedIdentSegment(s, i);
      if (seg === null) return null;
      parts.push(seg.value);
      i = seg.next;
    } else {
      const start = i;
      while (i < s.length && s[i] !== "." && !/\s/.test(s[i] ?? "")) {
        if (s[i] === '"') return null;
        i++;
      }
      if (i === start) return null;
      parts.push(s.slice(start, i).replace(/[A-Z]/g, (c) => c.toLowerCase()));
    }
    while (i < s.length && /\s/.test(s[i] ?? "")) i++;
    if (i === s.length) break;
    if (s[i] !== ".") return null;
    i++;
    if (i >= s.length) return null;
  }
  return parts;
}

export function extractSequenceOwnedByTarget(
  ownedBy: unknown,
  defaultSchema: string,
  targets: ScopedTarget[],
): boolean {
  if (typeof ownedBy !== "string" || ownedBy.trim() === "") return true;
  const parts = parseDottedIdentifiers(ownedBy);
  if (parts === null) return false;
  if (parts.length === 2 && parts[0] && parts[1]) {
    // [INVARIANT]: Unqualified 2-part `OWNED BY "table"."column"` emitted by
    // `tools/schema/objects.ts` is resolved by PostgreSQL via `search_path` (`public`),
    // NOT the sequence's schema; authorize `"public"` alongside `defaultSchema`
    // (matching `pushReferenceTableTarget`).
    targets.push({ schema: "public", table: parts[0] });
    if (defaultSchema !== "public") {
      targets.push({ schema: defaultSchema, table: parts[0] });
    }
    return true;
  }
  if (parts.length === 3 && parts[0] && parts[1] && parts[2]) {
    targets.push({ schema: parts[0], table: parts[1] });
    return true;
  }
  return false;
}
