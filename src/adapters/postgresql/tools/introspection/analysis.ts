/**
 * PostgreSQL Introspection Tools - Schema Analysis
 *
 * Constraint analysis tool. Re-exports createMigrationRisksTool from ./migration-risks.js.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { asString } from "../../../../utils/type-guards.js";
import { quoteCatalogIdentifier } from "../../../../utils/identifiers.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import {
  fenceMetadataIdentifier,
  fenceMetadataQualifiedIdentifier,
  fenceMetadataSqlExpr,
  fenceMetadataType,
} from "../../metadata-fencing.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  parseArrayColumn,
  qualifiedName,
  checkSchemaExists,
  checkTableExists,
} from "./helpers.js";
import {
  ConstraintAnalysisSchemaBase,
  ConstraintAnalysisSchema,
  ConstraintAnalysisOutputSchema,
} from "../../schemas/index.js";

export { createMigrationRisksTool } from "./migration-risks.js";

interface ConstraintFinding {
  type: string;
  severity: "info" | "warning" | "error";
  table: string;
  description: string;
  suggestion?: string;
}

const MAX_FINDINGS_PER_CHECK = 500;
const CHECK_LIMIT_CLAUSE = `LIMIT ${String(MAX_FINDINGS_PER_CHECK + 1)}`;

interface ConstraintQueryFilter {
  extensionSchemaExclude: string;
  schemaWhere: string;
  tableWhere: string;
  schemaParams: unknown[];
}

async function checkMissingPks(
  adapter: PostgresAdapter,
  filter: ConstraintQueryFilter,
): Promise<{ findings: ConstraintFinding[]; truncated: boolean }> {
  const nonce = createResponseFenceNonce();
  const result = await adapter.executeQuery(
    `SELECT n.nspname AS schema, c.relname AS table_name
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE (c.relkind = 'p' OR (c.relkind = 'r' AND c.relispartition = false))
       AND n.nspname NOT IN ('pg_catalog', 'information_schema')
       AND n.nspname !~ '^pg_toast'
       AND NOT EXISTS (
         SELECT 1 FROM pg_constraint pk
         WHERE pk.conrelid = c.oid AND pk.contype = 'p'
       )
       ${filter.extensionSchemaExclude} ${filter.schemaWhere} ${filter.tableWhere}
     ORDER BY n.nspname, c.relname
     ${CHECK_LIMIT_CLAUSE}`,
    filter.schemaParams.length > 0 ? filter.schemaParams : undefined,
  );
  const rows = result.rows ?? [];
  return {
    truncated: rows.length > MAX_FINDINGS_PER_CHECK,
    findings: rows.slice(0, MAX_FINDINGS_PER_CHECK).map((row) => ({
      type: "missing_pk",
      severity: "error",
      table: fenceMetadataQualifiedIdentifier(
        qualifiedName(asString(row["schema"]), asString(row["table_name"])),
        nonce,
      ),
      description: "Table has no primary key",
      suggestion:
        "Add a primary key column (e.g., id SERIAL PRIMARY KEY) for data integrity and efficient lookups",
    })),
  };
}

async function checkUnindexedFks(
  adapter: PostgresAdapter,
  filter: ConstraintQueryFilter,
): Promise<{ findings: ConstraintFinding[]; truncated: boolean }> {
  const result = await adapter.executeQuery(
    `SELECT
      n.nspname AS schema, t.relname AS table_name,
      c.conname AS constraint_name,
      array_agg(a.attname ORDER BY x.ordinality) AS columns
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS x(attnum, ordinality)
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = x.attnum
    WHERE c.contype = 'f'
      AND t.relispartition = false
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      ${filter.extensionSchemaExclude}
      AND NOT EXISTS (
        SELECT 1 FROM pg_index ix
        WHERE ix.indrelid = t.oid
          AND ix.indisvalid = true
          AND ix.indpred IS NULL
          AND ix.indnkeyatts >= array_length(c.conkey, 1)
          AND c.conkey <@ (ix.indkey::smallint[])[0 : array_length(c.conkey, 1) - 1]
      )
      ${filter.schemaWhere} ${filter.tableWhere.replace("c.relname", "t.relname")}
    GROUP BY n.nspname, t.relname, c.conname
    ORDER BY n.nspname, t.relname
    ${CHECK_LIMIT_CLAUSE}`,
    filter.schemaParams.length > 0 ? filter.schemaParams : undefined,
  );
  const nonce = createResponseFenceNonce();
  const rows = result.rows ?? [];
  return {
    truncated: rows.length > MAX_FINDINGS_PER_CHECK,
    findings: rows.slice(0, MAX_FINDINGS_PER_CHECK).map((row) => {
      const cols = parseArrayColumn(row["columns"]);
      const qName = qualifiedName(
        asString(row["schema"]),
        asString(row["table_name"]),
      );
      const safeTable = fenceMetadataQualifiedIdentifier(qName, nonce);
      const safeConstraint = fenceMetadataIdentifier(
        asString(row["constraint_name"]),
        nonce,
      );
      const safeCols = cols.map((c) => fenceMetadataIdentifier(c, nonce));
      return {
        type: "unindexed_fk",
        severity: "warning",
        table: safeTable,
        description: `Foreign key '${safeConstraint}' on column(s) [${safeCols.join(", ")}] has no supporting index`,
        suggestion: `CREATE INDEX ON ${safeTable} (${safeCols.join(", ")})`,
      };
    }),
  };
}

async function checkMissingNotNull(
  adapter: PostgresAdapter,
  filter: ConstraintQueryFilter,
): Promise<{ findings: ConstraintFinding[]; truncated: boolean }> {
  const result = await adapter.executeQuery(
    `SELECT
      n.nspname AS schema, c.relname AS table_name,
      a.attname AS column_name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE (c.relkind = 'p' OR (c.relkind = 'r' AND c.relispartition = false))
      AND a.attnum > 0 AND NOT a.attisdropped AND a.attnotnull = false
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname !~ '^pg_toast'
      ${filter.extensionSchemaExclude}
      AND a.attname IN ('id', 'uuid', 'email', 'name', 'created_at', 'updated_at', 'status', 'type')
      AND NOT EXISTS (SELECT 1 FROM pg_constraint pk WHERE pk.conrelid = c.oid AND a.attnum = ANY(pk.conkey) AND pk.contype = 'p')
      ${filter.schemaWhere} ${filter.tableWhere}
    ORDER BY n.nspname, c.relname, a.attname
    ${CHECK_LIMIT_CLAUSE}`,
    filter.schemaParams.length > 0 ? filter.schemaParams : undefined,
  );
  const nonce = createResponseFenceNonce();
  const rows = result.rows ?? [];
  return {
    truncated: rows.length > MAX_FINDINGS_PER_CHECK,
    findings: rows.slice(0, MAX_FINDINGS_PER_CHECK).map((row) => {
      const rawSchema = asString(row["schema"]);
      const rawTable = asString(row["table_name"]);
      const rawCol = asString(row["column_name"]);
      const qName = qualifiedName(rawSchema, rawTable);
      const safeTable = fenceMetadataQualifiedIdentifier(qName, nonce);
      const colName = fenceMetadataIdentifier(rawCol, nonce);
      const typeName = fenceMetadataType(asString(row["type"]), nonce);
      return {
        type: "missing_not_null",
        severity: "info",
        table: safeTable,
        description: `Column '${colName}' (${typeName}) is nullable but commonly expected to be NOT NULL`,
        suggestion: fenceMetadataSqlExpr(
          `ALTER TABLE ${quoteCatalogIdentifier(rawSchema)}.${quoteCatalogIdentifier(rawTable)} ALTER COLUMN ${quoteCatalogIdentifier(rawCol)} SET NOT NULL`,
          nonce,
        ),
      };
    }),
  };
}

async function checkRedundantIndexes(
  adapter: PostgresAdapter,
  filter: ConstraintQueryFilter,
): Promise<{ findings: ConstraintFinding[]; truncated: boolean }> {
  const result = await adapter.executeQuery(
    `SELECT
      n.nspname AS schema,
      t.relname AS table_name,
      idx1.relname AS redundant_index,
      idx2.relname AS covering_index
    FROM pg_index i1
    JOIN pg_index i2
      ON i1.indrelid = i2.indrelid
     AND i1.indexrelid <> i2.indexrelid
     AND i1.indisprimary = false
     AND i1.indisunique = false
     AND i1.indisvalid = true
     AND i2.indisvalid = true
     AND i1.indpred IS NULL
     AND i2.indpred IS NULL
     AND pg_get_expr(i1.indexprs, i1.indrelid) IS NOT DISTINCT FROM pg_get_expr(i2.indexprs, i2.indrelid)
     AND i1.indnkeyatts <= i2.indnkeyatts
     AND (i1.indkey::int2[])[0 : i1.indnkeyatts - 1] = (i2.indkey::int2[])[0 : i1.indnkeyatts - 1]
     AND (i1.indclass::oid[])[0 : i1.indnkeyatts - 1] = (i2.indclass::oid[])[0 : i1.indnkeyatts - 1]
     AND (i1.indcollation::oid[])[0 : i1.indnkeyatts - 1] = (i2.indcollation::oid[])[0 : i1.indnkeyatts - 1]
     AND (i1.indoption::int2[])[0 : i1.indnkeyatts - 1] = (i2.indoption::int2[])[0 : i1.indnkeyatts - 1]
     AND (i2.indnkeyatts > i1.indnkeyatts OR i1.indexrelid < i2.indexrelid)
    JOIN pg_class t ON t.oid = i1.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_class idx1 ON idx1.oid = i1.indexrelid
    JOIN pg_class idx2 ON idx2.oid = i2.indexrelid
    WHERE (t.relkind = 'p' OR (t.relkind = 'r' AND t.relispartition = false))
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname !~ '^pg_toast'
      ${filter.extensionSchemaExclude} ${filter.schemaWhere} ${filter.tableWhere.replace("c.relname", "t.relname")}
    ORDER BY n.nspname, t.relname, idx1.relname
    ${CHECK_LIMIT_CLAUSE}`,
    filter.schemaParams.length > 0 ? filter.schemaParams : undefined,
  );
  const nonce = createResponseFenceNonce();
  const rows = result.rows ?? [];
  return {
    truncated: rows.length > MAX_FINDINGS_PER_CHECK,
    findings: rows.slice(0, MAX_FINDINGS_PER_CHECK).map((row) => {
      const rawSchema = asString(row["schema"]);
      const rawTable = asString(row["table_name"]);
      const rawRedundant = asString(row["redundant_index"]);
      const qName = qualifiedName(rawSchema, rawTable);
      const safeTable = fenceMetadataQualifiedIdentifier(qName, nonce);
      const redundant = fenceMetadataIdentifier(rawRedundant, nonce);
      const covering = fenceMetadataIdentifier(asString(row["covering_index"]), nonce);
      return {
        type: "redundant",
        severity: "warning",
        table: safeTable,
        description: `Index '${redundant}' is redundant because its leading columns are covered by '${covering}'`,
        suggestion: fenceMetadataSqlExpr(
          `DROP INDEX IF EXISTS ${quoteCatalogIdentifier(rawSchema)}.${quoteCatalogIdentifier(rawRedundant)}`,
          nonce,
        ),
      };
    }),
  };
}

async function checkMissingFks(
  adapter: PostgresAdapter,
  filter: ConstraintQueryFilter,
): Promise<{ findings: ConstraintFinding[]; truncated: boolean }> {
  const result = await adapter.executeQuery(
    `SELECT
      n.nspname AS schema, c.relname AS table_name,
      a.attname AS column_name
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE (c.relkind = 'p' OR (c.relkind = 'r' AND c.relispartition = false))
      AND a.attnum > 0 AND NOT a.attisdropped
      AND a.attname ~ '_id$'
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname !~ '^pg_toast'
      ${filter.extensionSchemaExclude}
      AND NOT EXISTS (
        SELECT 1 FROM pg_constraint fk
        WHERE fk.conrelid = c.oid AND fk.contype = 'f' AND a.attnum = ANY(fk.conkey)
      )
      ${filter.schemaWhere} ${filter.tableWhere}
    ORDER BY n.nspname, c.relname, a.attname
    ${CHECK_LIMIT_CLAUSE}`,
    filter.schemaParams.length > 0 ? filter.schemaParams : undefined,
  );
  const nonce = createResponseFenceNonce();
  const rows = result.rows ?? [];
  return {
    truncated: rows.length > MAX_FINDINGS_PER_CHECK,
    findings: rows.slice(0, MAX_FINDINGS_PER_CHECK).map((row) => {
      const rawSchema = asString(row["schema"]);
      const rawTable = asString(row["table_name"]);
      const rawCol = asString(row["column_name"]);
      const qName = qualifiedName(rawSchema, rawTable);
      const safeTable = fenceMetadataQualifiedIdentifier(qName, nonce);
      const colName = fenceMetadataIdentifier(rawCol, nonce);
      return {
        type: "missing_fk",
        severity: "info",
        table: safeTable,
        description: `Column '${colName}' follows foreign-key naming (*_id) without a foreign key constraint`,
        suggestion: fenceMetadataSqlExpr(
          `Add a FOREIGN KEY constraint on ${quoteCatalogIdentifier(rawSchema)}.${quoteCatalogIdentifier(rawTable)} (${quoteCatalogIdentifier(rawCol)}) if it references another table`,
          nonce,
        ),
      };
    }),
  };
}

async function handleConstraintAnalysis(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = ConstraintAnalysisSchema.parse(params);
    const effectiveSchema =
      parsed.schema ?? (parsed.table ? "public" : undefined);
    await Promise.all([
      checkSchemaExists(adapter, parsed.schema),
      checkTableExists(adapter, parsed.table, effectiveSchema),
    ]);

    const runAll = !parsed.checks || parsed.checks.length === 0;
    const checks = new Set(parsed.checks ?? []);
    const schemaParams: unknown[] = [];
    let schemaWhere = "";
    let tableWhere = "";

    if (effectiveSchema) {
      schemaParams.push(effectiveSchema);
      schemaWhere = `AND n.nspname = $${String(schemaParams.length)}`;
    }
    if (parsed.table) {
      schemaParams.push(parsed.table);
      // [INVARIANT]: Alias must stay 'c.relname' (single occurrence); checkUnindexedFks/checkRedundantIndexes rewrite it to 't.relname'.
      tableWhere = `AND c.relname = $${String(schemaParams.length)}`;
    }
    const extensionSchemaExclude =
      !parsed.schema &&
      !parsed.table &&
      parsed.excludeExtensionSchemas !== false
        ? "AND n.nspname NOT IN ('cron', 'topology', 'tiger', 'tiger_data')"
        : "";

    const filter: ConstraintQueryFilter = {
      extensionSchemaExclude,
      schemaWhere,
      tableWhere,
      schemaParams,
    };
    const checkTasks: Promise<{ findings: ConstraintFinding[]; truncated: boolean }>[] = [];
    if (runAll || checks.has("redundant")) {
      checkTasks.push(checkRedundantIndexes(adapter, filter));
    }
    if (runAll || checks.has("missing_fk")) {
      checkTasks.push(checkMissingFks(adapter, filter));
    }
    if (runAll || checks.has("missing_pk")) {
      checkTasks.push(checkMissingPks(adapter, filter));
    }
    if (runAll || checks.has("unindexed_fk")) {
      checkTasks.push(checkUnindexedFks(adapter, filter));
    }
    if (runAll || checks.has("missing_not_null")) {
      checkTasks.push(checkMissingNotNull(adapter, filter));
    }
    const checkResults = await Promise.all(checkTasks);
    const findings = checkResults.flatMap((r) => r.findings);
    const truncated = checkResults.some((r) => r.truncated);

    const byType: Record<string, number> = {};
    const bySeverity: Record<string, number> = {};
    for (const f of findings) {
      byType[f.type] = (byType[f.type] ?? 0) + 1;
      bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
    }

    return {
      success: true,
      ...(findings.length > 0 ? { findings } : {}),
      ...(truncated ? { truncated: true } : {}),
      summary: {
        totalFindings: findings.length,
        ...(Object.keys(byType).length > 0 ? { byType } : {}),
        ...(Object.keys(bySeverity).length > 0 ? { bySeverity } : {}),
      },
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_constraint_analysis",
    });
  }
}

export function createConstraintAnalysisTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_constraint_analysis",
    description:
      "Analyze all constraints for issues: redundant indexes, missing foreign keys, missing NOT NULL, missing primary keys, and unindexed foreign keys.",
    group: "introspection",
    inputSchema: ConstraintAnalysisSchemaBase,
    outputSchema: ConstraintAnalysisOutputSchema,
    annotations: readOnly("Constraint Analysis"),
    icons: getToolIcons("introspection", readOnly("Constraint Analysis")),
    handler: (params: unknown, _context: RequestContext) =>
      handleConstraintAnalysis(adapter, params),
  };
}
