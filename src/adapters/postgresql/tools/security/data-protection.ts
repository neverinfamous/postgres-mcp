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
        error: `Invalid type: '${type}' — expected one of: ${VALID_MASK_TYPES.join(", ")}`,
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
  const tableMap = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    const tableName = asString(row["table_name"]);
    let cols = tableMap.get(tableName);
    if (!cols) {
      cols = [];
      tableMap.set(tableName, cols);
    }
    cols.push(row);
  }
  const allItems = Array.from(tableMap.entries()).map(([table, columns]) => ({
    table,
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

async function handleSensitiveTables(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { schema, patterns, limit } = SensitiveTablesSchema.parse(params);

    if (schema) {
      const schemaCheck = await adapter.executeQuery(
        `SELECT 1 FROM information_schema.schemata WHERE schema_name = $1`,
        [schema],
      );
      if (!schemaCheck.rows || schemaCheck.rows.length === 0) {
        return {
          success: false,
          error: `Schema '${schema}' does not exist. Use pg_list_schemas to see available schemas.`,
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

    const patternConditions = patterns
      .map((_: string, i: number) => `column_name ILIKE $${String(i + 2)}`)
      .join(" OR ");
    const result = await adapter.executeQuery(
      `SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_schema = $1 AND (${patternConditions})
       ORDER BY table_name, column_name`,
      [schema ?? "public", ...patterns.map((p: string) => `%${p}%`)],
    );
    const rows = result.rows ?? [];
    const { sensitiveTables, limited, totalAvailable } =
      groupSensitiveColumnsByTable(rows, limit);

    return {
      success: true,
      sensitiveTables,
      tableCount: sensitiveTables.length,
      totalSensitiveColumns: rows.length,
      patternsUsed: patterns,
      ...(limited ? { limited: true, totalAvailable } : {}),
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
