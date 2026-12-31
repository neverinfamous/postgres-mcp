/**
 * PostgreSQL citext Extension Tools - List & Compare
 *
 * List citext columns and compare values case-insensitively.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  type ToolDefinition,
  type RequestContext,
  ValidationError,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  asBoolean,
  asNullableNumber,
  asOptionalString,
  asString,
  isRecord,
} from "../../../../utils/type-guards.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import {
  fenceMetadataIdentifier,
  fenceMetadataSqlExpr,
} from "../../metadata-fencing.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  CitextListColumnsSchema,
  CitextListColumnsSchemaBase,
  CitextCompareSchemaBase,
  CitextCompareSchema,
  CitextListColumnsOutputSchema,
  CitextCompareOutputSchema,
} from "../../schemas/index.js";

export function validateCitextLimit(rawLimit: unknown): number {
  const safeLimit = asNullableNumber(rawLimit);
  if (safeLimit !== null) {
    if (!Number.isInteger(safeLimit) || safeLimit < 0) {
      throw new ValidationError("limit must be a non-negative integer", {
        code: "VALIDATION_ERROR",
      });
    }
    if (safeLimit === 0) {
      throw new ValidationError(
        "limit must be greater than 0 to prevent large payloads. Max limit is 100.",
        { code: "VALIDATION_ERROR" },
      );
    }
  }
  const DEFAULT_LIMIT = 50;
  const MAX_LIMIT = 100;
  const effectiveLimit = safeLimit ?? DEFAULT_LIMIT;
  if (effectiveLimit > MAX_LIMIT) {
    throw new ValidationError(`limit must not exceed ${String(MAX_LIMIT)}`, {
      code: "VALIDATION_ERROR",
    });
  }
  return effectiveLimit;
}

async function assertListTargetExists(
  adapter: PostgresAdapter,
  schema: string | undefined,
  table: string | undefined,
): Promise<void> {
  const [schemaCheck, tableCheck] = await Promise.all([
    schema !== undefined
      ? adapter.executeQuery(
          `SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1`,
          [schema],
        )
      : Promise.resolve(null),
    table !== undefined
      ? adapter.executeQuery(
          schema !== undefined
            ? `SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = $1 AND n.nspname = $2 AND c.relkind IN ('r', 'v', 'm', 'f', 'p')`
            : `SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = $1 AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND c.relkind IN ('r', 'v', 'm', 'f', 'p')`,
          schema !== undefined ? [table, schema] : [table],
        )
      : Promise.resolve(null),
  ]);
  if (schema !== undefined && (!schemaCheck?.rows || schemaCheck.rows.length === 0)) {
    throw new ValidationError(
      `Schema "${schema}" does not exist. Verify the schema name.`,
      { code: "SCHEMA_NOT_FOUND" },
    );
  }
  if (table !== undefined && (!tableCheck?.rows || tableCheck.rows.length === 0)) {
    throw new ValidationError(
      schema !== undefined
        ? `Table "${schema}"."${table}" does not exist. Verify the table name and schema.`
        : `Table "${table}" does not exist. Verify the table name.`,
      { code: "TABLE_NOT_FOUND" },
    );
  }
}

async function handleCitextListColumns(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  const parsed: unknown = CitextListColumnsSchema.parse(params);
  const record = isRecord(parsed) ? parsed : {};
  const rawSchema = asOptionalString(record["schema"])?.trim();
  const schema = rawSchema !== undefined && rawSchema !== "" ? rawSchema : undefined;
  const table = asOptionalString(record["table"]);
  const effectiveLimit = validateCitextLimit(record["limit"]);

  await assertListTargetExists(adapter, schema, table);

  const conditions: string[] = [
    "udt_name = 'citext'",
    "table_schema NOT IN ('pg_catalog', 'information_schema')",
  ];
  const queryParams: unknown[] = [];
  let paramIndex = 1;

  if (schema !== undefined) {
    conditions.push(`table_schema = $${String(paramIndex++)}`);
    queryParams.push(schema);
  }
  if (table !== undefined) {
    conditions.push(`table_name = $${String(paramIndex)}`);
    queryParams.push(table);
  }

  const whereClause = conditions.join(" AND ");
  const result = await adapter.executeQuery(
    `SELECT
        table_schema as "schema",
        table_name as "tableName",
        column_name as "columnName",
        is_nullable as "isNullable",
        column_default as "columnDefault",
        COUNT(*) OVER () as _total_count
     FROM information_schema.columns
     WHERE ${whereClause}
     ORDER BY table_schema, table_name, ordinal_position
     LIMIT ${String(effectiveLimit)}`,
    queryParams,
  );
  const rowsWithTotal = result.rows ?? [];
  const totalCount =
    rowsWithTotal.length > 0
      ? Number(rowsWithTotal[0]?.["_total_count"] ?? rowsWithTotal.length)
      : 0;
  const nonce = createResponseFenceNonce();
  const columns = rowsWithTotal.map(({ _total_count, ...rest }) => ({
    ...rest,
    ...(typeof rest["schema"] === "string"
      ? { schema: fenceMetadataIdentifier(rest["schema"], nonce) }
      : {}),
    ...(typeof rest["tableName"] === "string"
      ? { tableName: fenceMetadataIdentifier(rest["tableName"], nonce) }
      : {}),
    ...(typeof rest["columnName"] === "string"
      ? { columnName: fenceMetadataIdentifier(rest["columnName"], nonce) }
      : {}),
    ...(typeof rest["columnDefault"] === "string"
      ? { columnDefault: fenceMetadataSqlExpr(rest["columnDefault"], nonce) }
      : {}),
  }));

  return {
    success: true,
    columns,
    count: columns.length,
    totalCount,
    truncated: columns.length < totalCount,
    limit: effectiveLimit,
    ...(schema !== undefined && { schema: fenceMetadataIdentifier(schema, nonce) }),
    ...(table !== undefined && { table: fenceMetadataIdentifier(table, nonce) }),
  };
}

/**
 * List all citext columns in the database
 */
export function createCitextListColumnsTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_citext_list_columns",
    description: `List all columns using the citext type in the database.
Useful for auditing case-insensitive columns.`,
    group: "citext",
    inputSchema: CitextListColumnsSchemaBase,
    outputSchema: CitextListColumnsOutputSchema,
    annotations: readOnly("List Citext Columns"),
    icons: getToolIcons("citext", readOnly("List Citext Columns")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleCitextListColumns(adapter, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_citext_list_columns",
        });
      }
    },
  };
}

/**
 * Compare values case-insensitively
 */
export function createCitextCompareTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_citext_compare",
    description: `Compare two values using case-insensitive semantics.
Useful for testing citext behavior before converting columns.`,
    group: "citext",
    inputSchema: CitextCompareSchemaBase,
    outputSchema: CitextCompareOutputSchema,
    annotations: readOnly("Compare Citext Values"),
    icons: getToolIcons("citext", readOnly("Compare Citext Values")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = CitextCompareSchema.parse(params);
        const value1 = asString(parsed.value1);
        const value2 = asString(parsed.value2);

        const extCheck = await adapter.executeQuery(`
          SELECT EXISTS(
            SELECT 1 FROM pg_extension WHERE extname = 'citext'
          ) as installed
        `);
        const hasExt = asBoolean(extCheck.rows?.[0]?.["installed"]);

        if (hasExt) {
          const result = await adapter.executeQuery(
            `SELECT
                $1::citext = $2::citext as citext_equal,
                $1::text = $2::text as text_equal,
                LOWER($1) = LOWER($2) as lower_equal`,
            [value1, value2],
          );
          const row = result.rows?.[0];
          return {
            success: true,
            value1,
            value2,
            citextEqual: asBoolean(row?.["citext_equal"]),
            textEqual: asBoolean(row?.["text_equal"]),
            lowerEqual: asBoolean(row?.["lower_equal"]),
            extensionInstalled: true,
          };
        }

        const result = await adapter.executeQuery(
          `SELECT
              $1::text = $2::text as text_equal,
              LOWER($1) = LOWER($2) as lower_equal`,
          [value1, value2],
        );
        const row = result.rows?.[0];
        return {
          success: true,
          value1,
          value2,
          textEqual: asBoolean(row?.["text_equal"]),
          lowerEqual: asBoolean(row?.["lower_equal"]),
          extensionInstalled: false,
          hint: "Install citext extension for native case-insensitive comparisons",
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_citext_compare",
        });
      }
    },
  };
}
