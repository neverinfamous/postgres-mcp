/**
 * PostgreSQL citext Extension Tools - Setup
 *
 * Tools for enabling and configuring citext: create extension, convert columns.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  type ToolDefinition,
  type RequestContext,
  ExtensionNotAvailableError,
  ValidationError,
} from "../../../../types/index.js";
import { adminIdempotent, write } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  asBoolean,
  asOptionalString,
  asString,
  isRecord,
} from "../../../../utils/type-guards.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import {
  CitextCreateExtensionSchemaBase,
  CitextCreateExtensionSchema,
  CitextConvertColumnSchema,
  CitextConvertColumnSchemaBase,
  CitextCreateExtensionOutputSchema,
  CitextConvertColumnOutputSchema,
} from "../../schemas/index.js";

/**
 * Enable the citext extension
 */
export function createCitextExtensionTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_citext_create_extension",
    description: `Enable the citext extension for case-insensitive text columns.
citext is ideal for emails, usernames, and other identifiers where case shouldn't matter.`,
    group: "citext",
    inputSchema: CitextCreateExtensionSchemaBase,
    outputSchema: CitextCreateExtensionOutputSchema,
    annotations: adminIdempotent("Create Citext Extension"),
    icons: getToolIcons("citext", adminIdempotent("Create Citext Extension")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed: unknown = CitextCreateExtensionSchema.parse(params ?? {});
        const schema = isRecord(parsed)
          ? asOptionalString(parsed["schema"])
          : undefined;

        let query = "CREATE EXTENSION IF NOT EXISTS citext";
        if (schema !== undefined && schema.length > 0) {
          const quotedSchema = sanitizeIdentifier(schema);
          const schemaCheck = await adapter.executeQuery(
            `SELECT 1 FROM information_schema.schemata WHERE schema_name = $1`,
            [schema],
          );
          if (!schemaCheck.rows || schemaCheck.rows.length === 0) {
            throw new ValidationError(`Schema "${schema}" does not exist.`, {
              code: "SCHEMA_NOT_FOUND",
            });
          }
          query += ` SCHEMA ${quotedSchema}`;
        }

        await adapter.executeQuery(query);
        return {
          success: true,
          message:
            "citext extension enabled" +
            (schema !== undefined && schema.length > 0 ? ` in schema ${schema}` : ""),
          usage:
            "Create columns with type CITEXT instead of TEXT for case-insensitive comparisons",
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_citext_create_extension",
        });
      }
    },
  };
}

function validateColumnTypeConversion(
  column: string,
  dataType: string,
  currentType: string,
  toType: string,
): void {
  const normalizedType = dataType.toLowerCase();
  if (toType === "citext") {
    const allowedTypes = [
      "text",
      "character varying",
      "character",
      "char",
      "varchar",
    ];
    if (!allowedTypes.includes(normalizedType)) {
      throw new ValidationError(
        `Column "${column}" is type "${currentType}", not a text-based type. citext conversion only works for text-based columns.`,
        {
          currentType,
          allowedTypes: [
            "text",
            "varchar",
            "character varying",
            "character",
            "char",
          ],
          code: "COLUMN_TYPE_MISMATCH",
        },
      );
    }
    return;
  }
  if (currentType !== "citext" && normalizedType !== "citext") {
    throw new ValidationError(
      `Column "${column}" is type "${currentType}". This tool is designed to convert text columns to citext, or citext columns back to text.`,
      { currentType, code: "COLUMN_TYPE_MISMATCH" },
    );
  }
}

async function fetchDependentViews(
  adapter: PostgresAdapter,
  schemaName: string,
  table: string,
  column: string,
): Promise<string[]> {
  const depCheck = await adapter.executeQuery(
    `SELECT DISTINCT
        c.relname as dependent_view,
        n.nspname as view_schema
     FROM pg_depend d
     JOIN pg_rewrite r ON d.objid = r.oid
     JOIN pg_class c ON r.ev_class = c.oid
     JOIN pg_namespace n ON c.relnamespace = n.oid
     JOIN pg_class t ON d.refobjid = t.oid
     JOIN pg_namespace tn ON t.relnamespace = tn.oid
     JOIN pg_attribute a ON d.refobjid = a.attrelid AND d.refobjsubid = a.attnum
     WHERE c.relkind IN ('v', 'm')
       AND tn.nspname = $1
       AND t.relname = $2
       AND a.attname = $3`,
    [schemaName, table, column],
  );
  return (depCheck.rows ?? []).map(
    (v) => `${asString(v["view_schema"])}.${asString(v["dependent_view"])}`,
  );
}

async function assertCitextAndColumn(
  adapter: PostgresAdapter,
  schemaName: string,
  table: string,
  column: string,
  qualifiedTable: string,
): Promise<{ dataType: string; currentType: string }> {
  const [extCheck, tableCheck, colCheck] = await Promise.all([
    adapter.executeQuery(
      `SELECT EXISTS(SELECT 1 FROM pg_extension WHERE extname = 'citext') as installed`,
    ),
    adapter.executeQuery(
      `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
      [schemaName, table],
    ),
    adapter.executeQuery(
      `SELECT data_type, udt_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`,
      [schemaName, table, column],
    ),
  ]);
  if (!asBoolean(extCheck.rows?.[0]?.["installed"])) {
    throw new ExtensionNotAvailableError("citext");
  }
  if (!tableCheck.rows || tableCheck.rows.length === 0) {
    throw new ValidationError(
      `Table ${qualifiedTable} does not exist. Verify the table name and schema.`,
      { code: "TABLE_NOT_FOUND" },
    );
  }
  if (!colCheck.rows || colCheck.rows.length === 0) {
    throw new ValidationError(
      `Column "${column}" does not exist in table ${qualifiedTable}. Verify the column name.`,
      { code: "COLUMN_NOT_FOUND" },
    );
  }
  const dataType = asString(colCheck.rows[0]?.["data_type"]);
  const udtName = asString(colCheck.rows[0]?.["udt_name"]);
  return { dataType, currentType: dataType === "USER-DEFINED" ? udtName : dataType };
}

// [BOUNDARY]: Sole allowlist guarding unquoted ${normalizedToType} interpolation in ALTER TABLE ... TYPE.
const ALLOWED_CITEXT_TARGET_TYPE_RE =
  /^(?:citext|text|varchar|character varying|varchar\([1-9]\d{0,4}\)|character varying\([1-9]\d{0,4}\))$/i;

async function handleCitextConvertColumn(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  const parsed = CitextConvertColumnSchema.parse(params ?? {});
  const { table, column, schema: schemaOpt, toType } = parsed;
  const trimmedToType = toType.trim();
  if (!ALLOWED_CITEXT_TARGET_TYPE_RE.test(trimmedToType)) {
    throw new ValidationError(
      `Invalid target type "${toType}". Allowed types: citext, text, varchar, varchar(N), character varying, character varying(N)`,
      { code: "INVALID_TARGET_TYPE" },
    );
  }
  const normalizedToType = trimmedToType.toLowerCase();
  const schemaName =
    schemaOpt !== undefined && schemaOpt.trim() !== "" ? schemaOpt : "public";
  const qualifiedTable = sanitizeTableName(table, schemaName);
  const quotedCol = sanitizeIdentifier(column);

  const { dataType, currentType } = await assertCitextAndColumn(
    adapter, schemaName, table, column, qualifiedTable,
  );
  if (currentType.toLowerCase() === normalizedToType) {
    return {
      success: true,
      message: `Column ${column} is already ${normalizedToType}`,
      wasAlreadyCitext: currentType === "citext",
    };
  }

  validateColumnTypeConversion(column, dataType, currentType, normalizedToType);
  const dependentViews = await fetchDependentViews(adapter, schemaName, table, column);
  if (dependentViews.length > 0) {
    throw new ValidationError(
      "Column has dependent views that must be dropped before conversion. " +
        "Drop the listed views, run this conversion, then recreate the views. PostgreSQL cannot ALTER COLUMN TYPE when views depend on it.",
      { dependentViews },
    );
  }

  try {
    await adapter.executeQuery(
      `ALTER TABLE ${qualifiedTable} ALTER COLUMN ${quotedCol} TYPE ${normalizedToType} USING ${quotedCol}::${normalizedToType}`,
    );
    return {
      success: true,
      message: `Column ${column} converted from ${currentType} to ${normalizedToType}`,
      table: qualifiedTable,
      previousType: currentType,
    };
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new ValidationError(
      `Failed to convert column: ${errorMessage}`,
      {
        hint: "If views depend on this column, they may need to be dropped and recreated",
        code: "CONVERT_ERROR",
      },
      error instanceof Error ? { cause: error } : undefined,
    );
  }
}

/**
 * Convert an existing text-based column to citext, or citext back to text/varchar.
 */
export function createCitextConvertColumnTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_citext_convert_column",
    description: `Convert an existing text-based column to CITEXT for case-insensitive comparisons, or convert a CITEXT column back to text/varchar/character varying.
This is useful for retrofitting case-insensitivity to existing columns like email or username.
Note: If views depend on this column, you must drop and recreate them manually before conversion.`,
    group: "citext",
    inputSchema: CitextConvertColumnSchemaBase,
    outputSchema: CitextConvertColumnOutputSchema,
    annotations: write("Convert to Citext"),
    icons: getToolIcons("citext", write("Convert to Citext")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleCitextConvertColumn(adapter, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_citext_convert_column",
        });
      }
    },
  };
}
