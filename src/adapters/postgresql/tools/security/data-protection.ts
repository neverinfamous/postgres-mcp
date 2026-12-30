/**
 * PostgreSQL Security - Data Protection Tools
 *
 * Tools for data masking, privilege management, and sensitive data identification.
 * 3 tools total (re-exports pg_security_user_privileges from ./user-privileges.js).
 */

import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  createResponseFenceNonce,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import {
  fenceMetadataIdentifier,
  fenceMetadataSqlExpr,
  fenceMetadataType,
} from "../../metadata-fencing.js";
import { asString } from "../../../../utils/type-guards.js";
import {
  MaskDataSchemaBase,
  MaskDataSchema,
  SensitiveTablesSchemaBase,
  SensitiveTablesSchema,
  MaskDataOutputSchema,
  SensitiveTablesOutputSchema,
} from "../../schemas/index.js";

export { createSecurityUserPrivilegesTool } from "./user-privileges.js";

const VALID_MASK_TYPES: readonly string[] = [
  "email",
  "phone",
  "ssn",
  "credit_card",
  "partial",
];

function computeMaskedValue(
  value: string,
  type: string,
  keepFirst: number,
  keepLast: number,
  maskChar: string,
): { masked: string; warning?: string } {
  switch (type) {
    case "email": {
      const atIndex = value.indexOf("@");
      if (atIndex <= 0) return { masked: maskChar.repeat(value.length) };
      const localPart = value.substring(0, atIndex);
      const domain = value.substring(atIndex);
      const maskedLocal =
        localPart.length > 2
          ? (localPart[0] ?? "") +
            maskChar.repeat(localPart.length - 2) +
            (localPart[localPart.length - 1] ?? "")
          : maskChar.repeat(localPart.length);
      return { masked: maskedLocal + domain };
    }
    case "phone": {
      const digits = value.replace(/\D/g, "");
      return {
        masked:
          maskChar.repeat(Math.max(0, digits.length - 4)) + digits.slice(-4),
      };
    }
    case "ssn": {
      const ssnDigits = value.replace(/\D/g, "");
      return {
        masked: `${maskChar}${maskChar}${maskChar}-${maskChar}${maskChar}-${ssnDigits.slice(-4)}`,
      };
    }
    case "credit_card": {
      const ccDigits = value.replace(/\D/g, "");
      if (ccDigits.length <= 8) {
        return {
          masked: maskChar.repeat(value.length),
          warning:
            "Value too short for credit_card format (expected more than 8 digits); fully masked instead",
        };
      }
      return {
        masked:
          ccDigits.slice(0, 4) +
          maskChar.repeat(Math.max(0, ccDigits.length - 8)) +
          ccDigits.slice(-4),
      };
    }
    case "partial": {
      if (keepFirst + keepLast >= value.length) {
        return {
          masked: value,
          warning:
            "Masking ineffective: keepFirst + keepLast covers entire value length; returned unchanged",
        };
      }
      const maskLength = value.length - keepFirst - keepLast;
      return {
        masked:
          value.slice(0, keepFirst) +
          maskChar.repeat(maskLength) +
          (keepLast > 0 ? value.slice(-keepLast) : ""),
      };
    }
    default:
      return { masked: maskChar.repeat(value.length) };
  }
}

function handleMaskData(params: unknown): Promise<unknown> {
  try {
    const { value, type, keepFirst, keepLast, maskChar } =
      MaskDataSchema.parse(params);

    if (!Number.isSafeInteger(keepFirst) || keepFirst < 0) {
      return Promise.resolve({
        success: false,
        error: "Validation error: keepFirst must be a non-negative safe integer",
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
      });
    }
    if (!Number.isSafeInteger(keepLast) || keepLast < 0) {
      return Promise.resolve({
        success: false,
        error: "Validation error: keepLast must be a non-negative safe integer",
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
      });
    }
    if (maskChar.length < 1 || maskChar.length > 4) {
      return Promise.resolve({
        success: false,
        error: "Validation error: maskChar must be between 1 and 4 characters",
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
      });
    }

    if (!VALID_MASK_TYPES.includes(type)) {
      return Promise.resolve({
        success: false,
        error: `Invalid type: '${sanitizeLogText(type)}' — expected one of: ${VALID_MASK_TYPES.join(", ")}`,
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
      });
    }

    const { masked, warning } = computeMaskedValue(
      value,
      type,
      keepFirst,
      keepLast,
      maskChar,
    );
    return Promise.resolve({
      success: true,
      original: value,
      masked,
      type,
      ...(warning !== undefined ? { warning } : {}),
    });
  } catch (error) {
    return Promise.resolve(
      formatHandlerErrorResponse(error, {
        tool: "pg_security_mask_data",
      }),
    );
  }
}

/**
 * Mask sensitive data (pure JS, no database queries)
 */
export function createSecurityMaskDataTool(
  _adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_security_mask_data",
    description:
      "Apply data masking to sensitive values. Supports email, phone, SSN, credit card, and partial masking.",
    group: "security",
    inputSchema: MaskDataSchemaBase,
    outputSchema: MaskDataOutputSchema,
    annotations: readOnly("Data Masking"),
    icons: getToolIcons("security", readOnly("Data Masking")),
    handler: (params: unknown, _context: RequestContext): Promise<unknown> =>
      handleMaskData(params),
  };
}

function groupSensitiveColumnsByTable(
  rows: Record<string, unknown>[],
  limit: number,
): {
  sensitiveTables: Record<string, unknown>[];
  limited: boolean;
  totalAvailable: number;
} {
  const nonce = createResponseFenceNonce();
  const tableMap = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    const rawTableName = asString(row["table_name"]);
    let cols = tableMap.get(rawTableName);
    if (!cols) {
      cols = [];
      tableMap.set(rawTableName, cols);
    }
    const { _total_columns: _tc, _total_tables: _tt, ...rest } = row;
    const nextRow: Record<string, unknown> = {
      ...rest,
      ...(typeof row["table_name"] === "string"
        ? { table_name: fenceMetadataIdentifier(row["table_name"], nonce) }
        : {}),
      ...(typeof row["column_name"] === "string"
        ? { column_name: fenceMetadataIdentifier(row["column_name"], nonce) }
        : {}),
      ...(typeof row["data_type"] === "string"
        ? { data_type: fenceMetadataType(row["data_type"], nonce) }
        : {}),
      ...(typeof row["udt_name"] === "string"
        ? { udt_name: fenceMetadataIdentifier(row["udt_name"], nonce) }
        : {}),
      ...(typeof row["column_default"] === "string"
        ? { column_default: fenceMetadataSqlExpr(row["column_default"], nonce) }
        : {}),
    };
    cols.push(nextRow);
  }
  const allItems = Array.from(tableMap.entries()).map(([table, columns]) => ({
    table: fenceMetadataIdentifier(table, nonce),
    sensitiveColumns: columns,
    columnCount: columns.length,
  }));
  const totalAvailable = allItems.length;
  const limited = totalAvailable > limit;
  return {
    sensitiveTables: limited ? allItems.slice(0, limit) : allItems,
    limited,
    totalAvailable,
  };
}

const SENSITIVE_COLUMNS_SQL = `WITH matched AS (
  SELECT
    c.relname AS table_name,
    a.attname AS column_name,
    pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
    t.typname AS udt_name,
    CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END AS is_nullable,
    pg_get_expr(ad.adbin, ad.adrelid) AS column_default,
    DENSE_RANK() OVER (ORDER BY c.relname) AS table_rank,
    COUNT(*) OVER () AS _total_columns
  FROM pg_catalog.pg_attribute a
  JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
  LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
  WHERE n.nspname = $1
    AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND a.attnum > 0
    AND NOT a.attisdropped
    AND a.attname ILIKE ANY($2::text[])
)
SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default,
       _total_columns, (SELECT MAX(table_rank) FROM matched) AS _total_tables
FROM matched
WHERE table_rank <= $3
ORDER BY table_name, column_name`;

function escapeLikePattern(pattern: string): string {
  return pattern.replace(/[\\%_]/g, "\\$&");
}

async function handleSensitiveTables(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { schema, patterns, limit } = SensitiveTablesSchema.parse(params);

    if (schema !== undefined) {
      if (schema.trim() === "") {
        return {
          success: false,
          error: "Validation error: schema cannot be blank",
          code: "VALIDATION_ERROR",
          category: "validation",
          recoverable: false,
        };
      }
      const schemaCheck = await adapter.executeQuery(
        `SELECT 1 FROM information_schema.schemata WHERE schema_name = $1`,
        [schema],
      );
      if (!schemaCheck.rows || schemaCheck.rows.length === 0) {
        return {
          success: false,
          error: `Schema '${sanitizeLogText(schema)}' does not exist. Use pg_list_schemas to see available schemas.`,
          code: "OBJECT_NOT_FOUND",
          category: "resource",
          recoverable: false,
        };
      }
    }

    if (patterns.length === 0) {
      return {
        success: true,
        sensitiveTables: [],
        tableCount: 0,
        totalSensitiveColumns: 0,
        patternsUsed: [],
      };
    }

    const likePatterns = patterns.map((p: string) => `%${escapeLikePattern(p)}%`);
    const result = await adapter.executeQuery(SENSITIVE_COLUMNS_SQL, [
      schema ?? "public",
      likePatterns,
      limit + 1,
    ]);
    const rows = result.rows ?? [];
    const { sensitiveTables, limited, totalAvailable } =
      groupSensitiveColumnsByTable(rows, limit);
    const firstRow = rows[0];
    const totalSensitiveColumns =
      firstRow?.["_total_columns"] !== undefined
        ? Number(firstRow["_total_columns"])
        : rows.length;
    const totalTablesAvailable =
      firstRow?.["_total_tables"] !== undefined
        ? Number(firstRow["_total_tables"])
        : totalAvailable;

    return {
      success: true,
      sensitiveTables,
      tableCount: sensitiveTables.length,
      totalSensitiveColumns,
      patternsUsed: patterns,
      ...(limited ? { limited: true, totalAvailable: totalTablesAvailable } : {}),
    };
  } catch (err) {
    return formatHandlerErrorResponse(err, {
      tool: "pg_security_sensitive_tables",
    });
  }
}

/**
 * Identify tables with potentially sensitive data
 */
export function createSecuritySensitiveTablesTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_security_sensitive_tables",
    description:
      "Identify tables and columns that may contain sensitive data based on column name patterns.",
    group: "security",
    inputSchema: SensitiveTablesSchemaBase,
    outputSchema: SensitiveTablesOutputSchema,
    annotations: readOnly("Sensitive Tables"),
    icons: getToolIcons("security", readOnly("Sensitive Tables")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleSensitiveTables(adapter, params),
  };
}
