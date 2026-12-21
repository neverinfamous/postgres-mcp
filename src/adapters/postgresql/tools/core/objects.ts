/**
 * PostgreSQL Core Tools - Object Operations
 *
 * List and describe database objects (tables, views, functions, etc.).
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { z } from "zod";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { asBoolean, asNumber, asString } from "../../../../utils/type-guards.js";
import { sanitizeTableName } from "../../../../utils/identifiers.js";
import {
  fenceMetadataComment,
  fenceMetadataSqlExpr,
  fenceTableInfo,
} from "../../metadata-fencing.js";
import { formatHandlerErrorResponse } from "./error-helpers.js";
import {
  ListObjectsSchemaBase,
  ListObjectsSchema,
  VALID_OBJECT_TYPES,
  ObjectDetailsSchema,
  ObjectDetailsSchemaBase,
  VALID_OBJECT_DETAIL_TYPES,
  ObjectListOutputSchema,
  ObjectDetailsOutputSchema,
  ExtensionListOutputSchema,
} from "./schemas/index.js";

interface ListedObject {
  type: string;
  schema: string;
  name: string;
  owner: string;
}

function mapObjectRows(rows: Record<string, unknown>[] | undefined): ListedObject[] {
  if (!rows) return [];
  return rows.map((row) => ({
    type: asString(row["type"]),
    schema: asString(row["schema"]),
    name: asString(row["name"]),
    owner: asString(row["owner"]),
  }));
}

function buildSchemaFilter(
  schema: string | undefined,
  exclude: string[] | undefined,
): { clause: string; params: unknown[] } {
  const params: unknown[] = [];
  let clause: string;
  if (schema !== undefined) {
    params.push(schema);
    clause = `AND n.nspname = $${String(params.length)}`;
  } else {
    clause = `AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')`;
  }
  if (exclude && exclude.length > 0) {
    params.push(exclude);
    clause += ` AND NOT (n.nspname = ANY($${String(params.length)}::text[]))`;
  }
  return { clause, params };
}

function buildObjectCatalogSqls(
  selectedTypes: string[],
  clause: string,
  limitSql: string,
): string[] {
  const sqls: string[] = [];
  const classKinds = selectedTypes
    .map((t) => {
      if (t === "table") return `'r'`;
      if (t === "view") return `'v'`;
      if (t === "materialized_view") return `'m'`;
      if (t === "sequence") return `'S'`;
      if (t === "index") return `'i'`;
      return null;
    })
    .filter((k): k is "'r'" | "'v'" | "'m'" | "'S'" | "'i'" => k !== null);

  if (classKinds.length > 0) {
    sqls.push(`
      SELECT
          CASE c.relkind
              ${selectedTypes.includes("table") ? `WHEN 'r' THEN 'table'` : ""}
              ${selectedTypes.includes("view") ? `WHEN 'v' THEN 'view'` : ""}
              ${selectedTypes.includes("materialized_view") ? `WHEN 'm' THEN 'materialized_view'` : ""}
              ${selectedTypes.includes("sequence") ? `WHEN 'S' THEN 'sequence'` : ""}
              ${selectedTypes.includes("index") ? `WHEN 'i' THEN 'index'` : ""}
          END as type,
          n.nspname as schema, c.relname as name, pg_get_userbyid(c.relowner) as owner,
          COUNT(*) OVER() as total_count
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN (${classKinds.join(", ")}) ${clause}
      ORDER BY n.nspname, c.relname${limitSql}`);
  }
  if (selectedTypes.includes("function") || selectedTypes.includes("procedure")) {
    const kindFilter: string[] = [];
    if (selectedTypes.includes("function")) kindFilter.push(`'f'`, `'a'`);
    if (selectedTypes.includes("procedure")) kindFilter.push(`'p'`);
    sqls.push(`
      SELECT CASE p.prokind WHEN 'p' THEN 'procedure' ELSE 'function' END as type,
             n.nspname as schema, p.proname as name, pg_get_userbyid(p.proowner) as owner,
             COUNT(*) OVER() as total_count
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.prokind IN (${kindFilter.join(", ")}) ${clause}
      ORDER BY n.nspname, p.proname${limitSql}`);
  }
  if (selectedTypes.includes("trigger")) {
    sqls.push(`
      SELECT DISTINCT 'trigger' as type, n.nspname as schema, t.tgname as name, pg_get_userbyid(c.relowner) as owner,
             COUNT(*) OVER() as total_count
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE NOT t.tgisinternal ${clause} ORDER BY n.nspname, t.tgname${limitSql}`);
  }
  return sqls;
}

async function fetchObjectsByType(
  adapter: PostgresAdapter,
  selectedTypes: string[],
  schemaFilter: { clause: string; params: unknown[] },
  effectiveLimit: number | undefined,
): Promise<{ objects: ListedObject[]; totalCount: number }> {
  const objects: ListedObject[] = [];
  let totalCount = 0;
  const { clause, params: filterParams } = schemaFilter;
  const limitSql =
    effectiveLimit !== undefined ? ` LIMIT ${String(effectiveLimit)}` : "";
  const sqls = buildObjectCatalogSqls(selectedTypes, clause, limitSql);
  if (sqls.length === 0) return { objects, totalCount: 0 };

  const batches = await Promise.all(
    sqls.map(async (sql) => {
      const res =
        filterParams.length > 0
          ? await adapter.executeQuery(sql, filterParams)
          : await adapter.executeQuery(sql);
      const mapped = mapObjectRows(res.rows);
      const firstTotal = res.rows?.[0]?.["total_count"];
      const branchTotal =
        firstTotal !== undefined && firstTotal !== null
          ? Number(firstTotal)
          : mapped.length;
      return { rows: mapped, branchTotal };
    }),
  );
  for (const batch of batches) {
    objects.push(...batch.rows);
    totalCount += batch.branchTotal;
  }
  return { objects, totalCount };
}

async function handleListObjects(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  const { schema, types, limit, exclude } = ListObjectsSchema.parse(params);
  if (types) {
    const validTypes: readonly string[] = VALID_OBJECT_TYPES;
    const invalidTypes = types.filter((t) => !validTypes.includes(t));
    if (invalidTypes.length > 0) {
      return {
        success: false,
        error: `Validation error: Invalid type(s): ${invalidTypes.map((t) => `"${t}"`).join(", ")}. Valid types: ${VALID_OBJECT_TYPES.join(", ")}`,
        code: "VALIDATION_ERROR",
        category: "validation",
        suggestion: "Check the input parameters match the expected schema.",
        recoverable: false,
      };
    }
  }

  const selectedTypes = types ?? [
    "table",
    "view",
    "materialized_view",
    "function",
    "sequence",
  ];
  const effectiveLimit = limit === 0 ? undefined : (limit ?? 20);
  const { objects, totalCount } = await fetchObjectsByType(
    adapter,
    selectedTypes,
    buildSchemaFilter(schema, exclude),
    effectiveLimit,
  );
  const truncated =
    effectiveLimit !== undefined && totalCount > effectiveLimit;
  const limitedObjects =
    effectiveLimit !== undefined && objects.length > effectiveLimit
      ? objects.slice(0, effectiveLimit)
      : objects;

  return {
    objects: limitedObjects,
    count: limitedObjects.length,
    totalCount,
    byType: limitedObjects.reduce<Record<string, number>>((acc, obj) => {
      acc[obj.type] = (acc[obj.type] ?? 0) + 1;
      return acc;
    }, {}),
    ...(truncated && {
      truncated: true,
      hint: `Showing ${String(effectiveLimit)} of ${String(totalCount)} objects. Use 'limit' to see more, or 'schema'/'types' to filter.`,
    }),
  };
}

/**
 * List database objects
 */
export function createListObjectsTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_list_objects",
    description:
      'List database objects filtered by type. Use type: "table" (singular) or types: ["table","view"] (array). Supports: table, view, materialized_view, function, procedure, sequence, index, trigger.',
    group: "core",
    annotations: readOnly("List Objects"),
    icons: getToolIcons("core", readOnly("List Objects")),
    inputSchema: ListObjectsSchemaBase,
    outputSchema: ObjectListOutputSchema,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleListObjects(adapter, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_list_objects",
        });
      }
    },
  };
}

async function fetchSequenceDetails(
  adapter: PostgresAdapter,
  schemaName: string,
  name: string,
): Promise<Record<string, unknown>> {
  let out: Record<string, unknown> = {};
  const qualifiedSeq = sanitizeTableName(name, schemaName);
  const [metaResult, valueResult] = await Promise.all([
    adapter.executeQuery(
      `SELECT s.seqstart as start_value, s.seqmin as min_value, s.seqmax as max_value,
              s.seqincrement as increment, s.seqcycle as cycle, s.seqcache as cache,
              pg_get_userbyid(c.relowner) as owner
       FROM pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = $2`,
      [schemaName, name],
    ),
    adapter.executeQuery(
      `SELECT last_value, is_called FROM ${qualifiedSeq}`,
    ).catch(() => null), // Best-effort sequence value read; unprivileged callers may lack SELECT on the sequence
  ]);
  if (metaResult.rows && metaResult.rows.length > 0) out = { ...out, ...metaResult.rows[0] };
  const seqRow = valueResult?.rows?.[0];
  if (seqRow) {
    const lastValue = asNumber(seqRow["last_value"]);
    const isCalled = asBoolean(seqRow["is_called"]);
    out["last_value"] = lastValue;
    out["is_called"] = isCalled;
    out["current_value"] = isCalled
      ? lastValue
      : `${String(lastValue)} (not yet used, next call returns this value)`;
  }
  return out;
}

function applyFencedSqlField(
  row: Record<string, unknown>,
  field: string,
): Record<string, unknown> {
  const raw = row[field];
  return typeof raw === "string"
    ? { ...row, [field]: fenceMetadataSqlExpr(raw) }
    : row;
}

async function fetchObjectTypeDetails(
  adapter: PostgresAdapter,
  objectType: string,
  name: string,
  schemaName: string,
): Promise<Record<string, unknown>> {
  let details: Record<string, unknown> = { name, schema: schemaName, type: objectType };
  if (
    objectType === "table" || objectType === "partitioned_table" ||
    objectType === "view" || objectType === "materialized_view"
  ) {
    if (objectType === "view" || objectType === "materialized_view") {
      const relkind = objectType === "view" ? "v" : "m";
      const [tableInfo, viewDefResult] = await Promise.all([
        adapter.describeTable(name, schemaName),
        adapter.executeQuery(
          `SELECT pg_get_viewdef(c.oid, true) as definition
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relname = $1 AND n.nspname = $2 AND c.relkind = '${relkind}'`,
          [name, schemaName],
        ),
      ]);
      details = { ...details, ...fenceTableInfo(tableInfo) };
      const viewRow = viewDefResult.rows?.[0];
      if (viewRow) {
        details = { ...details, ...applyFencedSqlField(viewRow, "definition"), hasDefinition: true };
      }
    } else {
      details = { ...details, ...fenceTableInfo(await adapter.describeTable(name, schemaName)) };
    }
  } else if (objectType === "function") {
    const result = await adapter.executeQuery(
      `SELECT p.proname as name, pg_get_function_arguments(p.oid) as arguments,
              pg_get_function_result(p.oid) as return_type, p.prosrc as source,
              l.lanname as language, p.provolatile as volatility,
              pg_get_userbyid(p.proowner) as owner
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       JOIN pg_language l ON l.oid = p.prolang
       WHERE p.proname = $1 AND n.nspname = $2`,
      [name, schemaName],
    );
    const funcRow = result.rows?.[0];
    if (funcRow) {
      details = { ...details, ...applyFencedSqlField(funcRow, "source"), returnType: funcRow["return_type"] };
    }
  } else if (objectType === "sequence") {
    details = { ...details, ...(await fetchSequenceDetails(adapter, schemaName, name)) };
  } else if (objectType === "index") {
    const result = await adapter.executeQuery(
      `SELECT i.relname as index_name, t.relname as table_name, am.amname as index_type,
              pg_get_indexdef(i.oid) as definition, ix.indisunique as is_unique,
              ix.indisprimary as is_primary, pg_size_pretty(pg_relation_size(i.oid)) as size
       FROM pg_index ix JOIN pg_class i ON i.oid = ix.indexrelid
       JOIN pg_class t ON t.oid = ix.indrelid JOIN pg_am am ON am.oid = i.relam
       JOIN pg_namespace n ON n.oid = i.relnamespace
       WHERE i.relname = $1 AND n.nspname = $2`,
      [name, schemaName],
    );
    const idxRow = result.rows?.[0];
    if (idxRow) {
      details = { ...details, ...applyFencedSqlField(idxRow, "definition") };
    }
  }
  return details;
}

async function handleObjectDetails(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  const { name, schema, type } = ObjectDetailsSchema.parse(params);
  const validDetailTypes: readonly string[] = VALID_OBJECT_DETAIL_TYPES;
  if (type && !validDetailTypes.includes(type)) {
    return {
      success: false,
      error: `Validation error: Invalid type "${type}". Valid types: ${VALID_OBJECT_DETAIL_TYPES.join(", ")}`,
      code: "VALIDATION_ERROR",
      category: "validation",
      suggestion: "Check the input parameters match the expected schema.",
      recoverable: false,
    };
  }
  const schemaName = schema ?? "public";
  const detectResult = await adapter.executeQuery(
    `SELECT CASE
        WHEN EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = $1 AND n.nspname = $2 AND c.relkind = 'r') THEN 'table'
        WHEN EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = $1 AND n.nspname = $2 AND c.relkind = 'p') THEN 'partitioned_table'
        WHEN EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = $1 AND n.nspname = $2 AND c.relkind = 'v') THEN 'view'
        WHEN EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = $1 AND n.nspname = $2 AND c.relkind = 'm') THEN 'materialized_view'
        WHEN EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = $1 AND n.nspname = $2 AND c.relkind = 'i') THEN 'index'
        WHEN EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = $1 AND n.nspname = $2 AND c.relkind = 'S') THEN 'sequence'
        WHEN EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.proname = $1 AND n.nspname = $2) THEN 'function'
     END as object_type`,
    [name, schemaName],
  );
  const rawType = detectResult.rows?.[0]?.["object_type"];
  const detectedType = typeof rawType === "string" ? rawType : undefined;

  if (type && detectedType && type !== detectedType) {
    throw new Error(
      `Object '${schemaName}.${name}' is a ${detectedType}, not a ${type}. Use type: '${detectedType}' or omit type to auto-detect.`,
    );
  }
  if (type && !detectedType) {
    throw new Error(
      `Object '${schemaName}.${name}' not found (searched as ${type}). Use pg_list_objects to discover available objects.`,
    );
  }
  const objectType = type ?? detectedType;
  if (!objectType) {
    throw new Error(
      `Object '${schemaName}.${name}' not found. Use pg_list_objects to discover available objects.`,
    );
  }
  return fetchObjectTypeDetails(adapter, objectType, name, schemaName);
}

/**
 * Get object details
 */
export function createObjectDetailsTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_object_details",
    description:
      "Get detailed metadata for a specific database object (table, view, function, sequence, index).",
    group: "core",
    inputSchema: ObjectDetailsSchemaBase,
    outputSchema: ObjectDetailsOutputSchema,
    annotations: readOnly("Object Details"),
    icons: getToolIcons("core", readOnly("Object Details")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleObjectDetails(adapter, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_object_details",
        });
      }
    },
  };
}

/**
 * List installed PostgreSQL extensions
 */
export function createListExtensionsTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_list_extensions",
    description: "List installed PostgreSQL extensions with versions.",
    group: "core",
    inputSchema: z.object({}).strict(),
    outputSchema: ExtensionListOutputSchema,
    annotations: readOnly("List Extensions"),
    icons: getToolIcons("core", readOnly("List Extensions")),
    handler: async (_params: unknown, _context: RequestContext) => {
      try {
        const result = await adapter.executeQuery(`
          SELECT
            e.extname as name,
            e.extversion as version,
            n.nspname as schema,
            c.description
          FROM pg_extension e
          LEFT JOIN pg_namespace n ON n.oid = e.extnamespace
          LEFT JOIN pg_description c ON c.objoid = e.oid AND c.classoid = 'pg_extension'::regclass
          ORDER BY e.extname
        `);
        const extensions = (result.rows ?? []).map((row) => {
          const desc = row["description"];
          return typeof desc === "string" && desc !== ""
            ? { ...row, description: fenceMetadataComment(desc) }
            : row;
        });
        return {
          extensions,
          count: extensions.length,
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_list_extensions",
        });
      }
    },
  };
}
