/**
 * postgres-mcp - Per-Response Metadata Fencing Helpers
 *
 * [INVARIANT]: Keep raw metadata in `metadataCache` and apply redaction,
 * control-character stripping, truncation, and 128-bit per-response nonce fencing
 * only on shallow clones at MCP tool/resource egress.
 */

import type { IndexInfo, SchemaInfo, TableInfo } from "../../types/index.js";
import {
  fenceUntrustedContent,
  sanitizeLogText,
} from "../../utils/log-sanitizer.js";
import { redactPgSqlLiterals } from "../../utils/pg-sql-redactor.js";

const MAX_METADATA_SCAN_CHARS = 8192;
const MAX_METADATA_TEXT_CHARS = 1024;
const SIMPLE_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_$]*$/;

export function fenceMetadataComment(comment: string): string {
  const bounded =
    comment.length > MAX_METADATA_SCAN_CHARS
      ? comment.slice(0, MAX_METADATA_SCAN_CHARS)
      : comment;
  return fenceUntrustedContent(
    sanitizeLogText(bounded),
    MAX_METADATA_TEXT_CHARS,
  );
}

export function fenceMetadataSqlExpr(sql: string): string {
  const bounded =
    sql.length > MAX_METADATA_SCAN_CHARS
      ? sql.slice(0, MAX_METADATA_SCAN_CHARS)
      : sql;
  return fenceUntrustedContent(
    redactPgSqlLiterals(sanitizeLogText(bounded)),
    MAX_METADATA_TEXT_CHARS,
  );
}

export function fenceIndexColumns<T extends { columns: string[] }>(
  indexes: T[],
): T[] {
  return indexes.map((idx) => {
    if (!Array.isArray(idx.columns)) return idx;
    let changed = false;
    const cols = idx.columns.map((col) => {
      if (SIMPLE_IDENTIFIER_RE.test(col)) return col;
      changed = true;
      return fenceMetadataSqlExpr(col);
    });
    return changed ? { ...idx, columns: cols } : idx;
  });
}

export function fenceTableCommentList<
  T extends { comment?: string | undefined },
>(tables: T[]): T[] {
  return tables.map((t) =>
    t.comment !== undefined
      ? { ...t, comment: fenceMetadataComment(t.comment) }
      : t,
  );
}

export function fenceTableInfo(info: TableInfo): TableInfo {
  const columns = info.columns?.map((col) => {
    let next = col;
    if (col.comment !== undefined) {
      next = { ...next, comment: fenceMetadataComment(col.comment) };
    }
    if (
      typeof col.defaultValue === "string" &&
      !SIMPLE_IDENTIFIER_RE.test(col.defaultValue)
    ) {
      next = { ...next, defaultValue: fenceMetadataSqlExpr(col.defaultValue) };
    }
    if (col.generatedExpression !== undefined) {
      next = {
        ...next,
        generatedExpression: fenceMetadataSqlExpr(col.generatedExpression),
      };
    }
    return next;
  });

  const indexes = info.indexes
    ? fenceIndexColumns(info.indexes).map((idx) =>
        idx.definition !== undefined
          ? { ...idx, definition: fenceMetadataSqlExpr(idx.definition) }
          : idx,
      )
    : undefined;

  const constraints = info.constraints?.map((c) =>
    c.definition !== undefined
      ? { ...c, definition: fenceMetadataSqlExpr(c.definition) }
      : c,
  );

  return {
    ...info,
    ...(info.comment !== undefined
      ? { comment: fenceMetadataComment(info.comment) }
      : {}),
    ...(columns !== undefined ? { columns } : {}),
    ...(indexes !== undefined ? { indexes } : {}),
    ...(constraints !== undefined ? { constraints } : {}),
  };
}

export function fenceSchemaInfo(schema: SchemaInfo): SchemaInfo {
  return {
    ...schema,
    tables: (schema.tables ?? []).map(fenceTableInfo),
    ...(schema.views !== undefined
      ? { views: schema.views.map(fenceTableInfo) }
      : {}),
    ...(schema.materializedViews !== undefined
      ? { materializedViews: schema.materializedViews.map(fenceTableInfo) }
      : {}),
    ...(schema.indexes !== undefined
      ? {
          indexes: fenceIndexColumns<IndexInfo>(schema.indexes).map((idx) => {
            const def: unknown = Reflect.get(idx, "definition");
            return typeof def === "string"
              ? { ...idx, definition: fenceMetadataSqlExpr(def) }
              : idx;
          }),
        }
      : {}),
  };
}
