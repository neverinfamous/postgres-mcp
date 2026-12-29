/**
 * PostgreSQL Backup Tools - COPY Operations
 *
 * COPY-based data export and import tools.
 * 2 tools total.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  ValidationError,
  type ToolDefinition,
  type RequestContext,
  type QueryResult,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  buildProgressContext,
  sendProgress,
} from "../../../../utils/progress-utils.js";
import {
  CopyExportSchema,
  CopyExportSchemaBase,
  CopyImportSchema,
  CopyImportSchemaBase,
  CopyExportOutputSchema,
  CopyImportOutputSchema,
} from "../../schemas/index.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { stripUnsafeControlChars } from "../../../../utils/log-sanitizer.js";
import {
  sanitizeIdentifiers,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import { assertSafeIoPath } from "../../../../utils/security-utils.js";

function formatCsvCell(v: unknown, delim: string): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? "" : v.toISOString();
  const s =
    typeof v === "object" ||
    (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean")
      ? (JSON.stringify(v) ?? "")
      : String(v);
  // [INVARIANT]: Neutralize CSV formula injection on string cells only so negative numbers remain intact.
  const safe =
    typeof v === "string" && /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return safe.includes(delim) ||
    safe.includes('"') ||
    safe.includes("\n") ||
    safe.includes("\r")
    ? `"${safe.replace(/"/g, '""')}"`
    : safe;
}

const TEXT_CELL_ESCAPE_MAP: Record<string, string> = {
  "\\": "\\\\",
  "\t": "\\t",
  "\r": "\\r",
  "\n": "\\n",
};

function formatTextCell(v: unknown): string {
  if (v === null || v === undefined) return "\\N";
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? "\\N" : v.toISOString();
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  const raw = typeof v === "string" ? v : (JSON.stringify(v) ?? "\\N");
  return raw.replace(/[\\\t\r\n]/g, (ch) => TEXT_CELL_ESCAPE_MAP[ch] ?? ch);
}

async function buildDelimitedExport(
  result: QueryResult,
  options: {
    delim: string;
    includeHeader: boolean;
    formatCell: (v: unknown, delim: string) => string;
    effectiveLimit: number | undefined;
    conflictWarning: string | undefined;
    progress: ReturnType<typeof buildProgressContext>;
  },
): Promise<Record<string, unknown>> {
  const firstRow = result.rows?.[0];
  const headers = result.fields
    ? result.fields.map((f) => f.name)
    : firstRow !== undefined
      ? Object.keys(firstRow)
      : [];
  const lines: string[] = [];

  if (options.includeHeader && headers.length > 0) {
    lines.push(
      headers.map((h) => options.formatCell(h, options.delim)).join(options.delim),
    );
  }

  if (result.rows === undefined || result.rows.length === 0) {
    await sendProgress(options.progress, 3, 3, "Export complete");
    return {
      success: true,
      data: lines.join("\n"),
      rowCount: 0,
      note: "Query returned no rows.",
      ...(options.conflictWarning !== undefined
        ? { warning: options.conflictWarning }
        : {}),
    };
  }

  const hasMoreRows =
    options.effectiveLimit !== undefined &&
    result.rows.length > options.effectiveLimit;
  const rowsToExport = hasMoreRows
    ? result.rows.slice(0, options.effectiveLimit)
    : result.rows;
  let charCount = lines.reduce((sum, l) => sum + l.length + 1, 0);
  let exportedRowCount = 0;
  let brokeEarly = false;
  for (const row of rowsToExport) {
    const formatted = headers
      .map((h) => options.formatCell(row[h], options.delim))
      .join(options.delim);
    lines.push(formatted);
    exportedRowCount++;
    charCount += formatted.length + 1;
    if (charCount > 50000) {
      brokeEarly = true;
      break;
    }
  }

  let dataStr = lines.join("\n");
  let isPayloadTruncated = brokeEarly || hasMoreRows;

  if (dataStr.length > 50000) {
    dataStr =
      dataStr.substring(0, 50000) +
      "\n...[WARNING: Data payload truncated to 50KB to protect system limits. Specify a limit parameter.]";
    isPayloadTruncated = true;
  }

  await sendProgress(options.progress, 3, 3, "Export complete");

  return {
    success: true,
    data: stripUnsafeControlChars(dataStr, true),
    rowCount: exportedRowCount,
    ...(isPayloadTruncated
      ? { truncated: true, limit: options.effectiveLimit }
      : {}),
    ...(options.conflictWarning !== undefined
      ? { warning: options.conflictWarning }
      : {}),
  };
}

async function handleCopyExport(
  adapter: PostgresAdapter,
  params: unknown,
  context: RequestContext,
): Promise<Record<string, unknown>> {
  const {
    query,
    format,
    header,
    delimiter,
    conflictWarning,
    effectiveLimit,
  } = CopyExportSchema.parse(params);

  if (format && !["csv", "text", "binary"].includes(format)) {
    throw new ValidationError(
      "Validation error: format must be 'csv', 'text', or 'binary'",
    );
  }

  if (format === "binary") {
    throw new ValidationError(
      'Validation error: Binary format is not supported via MCP protocol. Use format: "csv" or "text" instead. For binary export, use pg_dump_schema to generate a pg_dump command.',
    );
  }

  const progress = buildProgressContext(context);
  await sendProgress(progress, 1, 3, "Preparing COPY export...");

  await sendProgress(progress, 2, 3, "Executing query...");
  const result = await adapter.executeReadQuery(query);

  if (format === "csv" || format === undefined) {
    return buildDelimitedExport(result, {
      delim: delimiter ?? ",",
      includeHeader: header !== false,
      formatCell: formatCsvCell,
      effectiveLimit,
      conflictWarning,
      progress,
    });
  }

  return buildDelimitedExport(result, {
    delim: delimiter ?? "\t",
    includeHeader: header !== false,
    formatCell: (v) => formatTextCell(v),
    effectiveLimit,
    conflictWarning,
    progress,
  });
}

export function createCopyExportTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_copy_export",
    description:
      "Export query results using COPY TO. Use query/sql for custom query or table for SELECT *.",
    group: "backup",
    inputSchema: CopyExportSchemaBase,
    outputSchema: CopyExportOutputSchema,
    annotations: readOnly("Copy Export"),
    icons: getToolIcons("backup", readOnly("Copy Export")),
    handler: async (params: unknown, context: RequestContext) => {
      try {
        return await handleCopyExport(adapter, params, context);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_copy_export" });
      }
    },
  };
}

function parseSchemaTable(
  table: string,
  schema: string | undefined,
): { tableNamePart: string; schemaNamePart: string | undefined } {
  if (table.includes(".")) {
    const parts = table.split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new ValidationError(
        `Validation error: invalid table identifier "${table}" (expected "table" or "schema.table")`,
      );
    }
    if (schema !== undefined && schema !== parts[0]) {
      throw new ValidationError(
        `Validation error: conflicting schema "${schema}" and qualified table "${table}"`,
      );
    }
    return { schemaNamePart: parts[0], tableNamePart: parts[1] };
  }
  return { tableNamePart: table, schemaNamePart: schema };
}

async function handleCopyImport(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  const rawParams = CopyImportSchema.parse(params);
  const tableValue = rawParams.table ?? rawParams.tableName;
  if (!tableValue) {
    throw new ValidationError("Validation error: table parameter is required");
  }

  if (
    rawParams.format &&
    !["csv", "text", "binary"].includes(rawParams.format)
  ) {
    throw new ValidationError(
      "Validation error: format must be 'csv', 'text', or 'binary'",
    );
  }

  const { tableNamePart, schemaNamePart } = parseSchemaTable(
    tableValue,
    rawParams.schema,
  );

  const checkSchema = schemaNamePart !== undefined && schemaNamePart.trim() !== "" ? schemaNamePart : "public";
  const tableExists = await adapter.executeQuery(
    "SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = $1 AND n.nspname = $2 AND c.relkind IN ('r', 'p')",
    [tableNamePart, checkSchema],
  );
  if (tableExists.rows === undefined || tableExists.rows.length === 0) {
    throw new Error(`relation "${tableNamePart}" does not exist`);
  }

  const tableName = sanitizeTableName(tableNamePart, checkSchema);
  const columnClause =
    rawParams.columns !== undefined && rawParams.columns.length > 0
      ? ` (${sanitizeIdentifiers(rawParams.columns).join(", ")})`
      : "";

  const options: string[] = [`FORMAT ${rawParams.format ?? "csv"}`];
  if (rawParams.header) options.push("HEADER");
  if (rawParams.delimiter !== undefined) {
    if (
      rawParams.delimiter.length !== 1 ||
      rawParams.delimiter.charCodeAt(0) < 0x09 ||
      rawParams.delimiter === "\r" ||
      rawParams.delimiter === "\n"
    ) {
      throw new ValidationError(
        "Validation error: delimiter must be a single non-newline character",
      );
    }
    options.push(`DELIMITER '${rawParams.delimiter.replace(/'/g, "''")}'`);
  }

  const ext =
    rawParams.format === "text"
      ? "txt"
      : rawParams.format === "binary"
        ? "bin"
        : "csv";
  if (rawParams.filePath?.trim() === "") {
    throw new ValidationError("Validation error: filePath must not be empty");
  }
  const allowedIoRoots = adapter.getAllowedIoRoots();
  if (rawParams.filePath !== undefined && allowedIoRoots !== undefined) {
    assertSafeIoPath(rawParams.filePath, allowedIoRoots);
  }
  const rawFilePath = rawParams.filePath ?? `/path/to/file.${ext}`;
  for (let i = 0; i < rawFilePath.length; i++) {
    const code = rawFilePath.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new ValidationError(
        "Validation error: filePath must not contain control characters",
      );
    }
  }
  const escapedFilePath = rawFilePath.replace(/'/g, "''");

  return {
    success: true,
    command: `COPY ${tableName}${columnClause} FROM '${escapedFilePath}' WITH (${options.join(", ")})`,
    stdinCommand: `COPY ${tableName}${columnClause} FROM STDIN WITH (${options.join(", ")})`,
    notes: "Use \\copy in psql for client-side files",
  };
}

export function createCopyImportTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_copy_import",
    description: "Generate COPY FROM command for importing data.",
    group: "backup",
    inputSchema: CopyImportSchemaBase,
    outputSchema: CopyImportOutputSchema,
    annotations: readOnly("Copy Import"),
    icons: getToolIcons("backup", readOnly("Copy Import")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleCopyImport(adapter, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_copy_import" });
      }
    },
  };
}
