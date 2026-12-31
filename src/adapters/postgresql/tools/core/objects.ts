/**
 * PostgreSQL Core Tools - Object Operations
 *
 * List and describe database objects (tables, views, functions, etc.).
 * [INVARIANT]: Fences catalog identifiers, owners, versions, and descriptions with one nonce per response.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  ValidationError,
  type ToolDefinition,
  type RequestContext,
} from "../../../../types/index.js";
import { z } from "zod";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  createResponseFenceNonce,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import { asString } from "../../../../utils/type-guards.js";
import {
  fenceMetadataComment,
  fenceMetadataIdentifier,
} from "../../metadata-fencing.js";
import { formatHandlerErrorResponse } from "./error-helpers.js";
import { fetchObjectTypeDetails } from "./objects-helpers.js";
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

const MAX_LIST_OBJECTS_LIMIT = 10_000;

function mapObjectRows(
  rows: Record<string, unknown>[] | undefined,
  nonce: string,
): ListedObject[] {
  if (!rows) return [];
  return rows.map((row) => ({
    type: asString(row["type"]),
    schema: fenceMetadataIdentifier(asString(row["schema"]), nonce),
    name: fenceMetadataIdentifier(asString(row["name"]), nonce),
    owner: fenceMetadataIdentifier(asString(row["owner"]), nonce),
  }));
}

function buildSchemaFilter(
  schema: string | undefined,
  exclude: string[] | undefined,
): { clause: string; params: unknown[] } {
  const params: unknown[] = [];
  let clause: string;
  if (schema !== undefined && schema.trim() !== "") {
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
      SELECT type, schema, name, owner, COUNT(*) OVER() as total_count
      FROM (
        SELECT DISTINCT 'trigger' as type, n.nspname as schema, t.tgname as name, pg_get_userbyid(c.relowner) as owner
        FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE NOT t.tgisinternal ${clause}
      ) distinct_triggers
      ORDER BY schema, name${limitSql}`);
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

  const rawRows: Record<string, unknown>[] = [];
  const batches = await Promise.all(
    sqls.map(async (sql) => {
      const res =
        filterParams.length > 0
          ? await adapter.executeQuery(sql, filterParams)
          : await adapter.executeQuery(sql);
      const rows = res.rows ?? [];
      const firstTotal = rows[0]?.["total_count"];
      const branchTotal =
        firstTotal !== undefined && firstTotal !== null
          ? Number(firstTotal)
          : rows.length;
      return { rows, branchTotal };
    }),
  );
  for (const batch of batches) {
    rawRows.push(...batch.rows);
    totalCount += batch.branchTotal;
  }
  const sliced =
    effectiveLimit !== undefined && rawRows.length > effectiveLimit
      ? rawRows.slice(0, effectiveLimit)
      : rawRows;
  objects.push(...mapObjectRows(sliced, createResponseFenceNonce()));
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
      const sample = invalidTypes
        .slice(0, 10)
        .map((t) => `"${sanitizeLogText(t).slice(0, 64)}"`)
        .join(", ");
      const suffix =
        invalidTypes.length > 10
          ? ` (+${String(invalidTypes.length - 10)} more)`
          : "";
      throw new ValidationError(
        `Invalid type(s): ${sample}${suffix}. Valid types: ${VALID_OBJECT_TYPES.join(", ")}`,
      );
    }
  }

  const selectedTypes = types ?? [
    "table",
    "view",
    "materialized_view",
    "function",
    "sequence",
  ];
  const effectiveLimit =
    limit === 0 ? MAX_LIST_OBJECTS_LIMIT : (limit ?? 20);
  const { objects, totalCount } = await fetchObjectsByType(
    adapter,
    selectedTypes,
    buildSchemaFilter(schema, exclude),
    effectiveLimit,
  );
  const truncated = totalCount > effectiveLimit;
  const limitedObjects =
    objects.length > effectiveLimit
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

async function handleObjectDetails(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  const { name, schema, type } = ObjectDetailsSchema.parse(params);
  const validDetailTypes: readonly string[] = VALID_OBJECT_DETAIL_TYPES;
  if (type && !validDetailTypes.includes(type)) {
    throw new ValidationError(
      `Invalid type "${sanitizeLogText(type).slice(0, 64)}". Valid types: ${VALID_OBJECT_DETAIL_TYPES.join(", ")}`,
    );
  }
  const schemaName = schema !== undefined && schema.trim() !== "" ? schema : "public";
  const detectChecks: readonly { type: string; sql: string }[] = [
    { type: "table", sql: "EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = $1 AND n.nspname = $2 AND c.relkind = 'r')" },
    { type: "partitioned_table", sql: "EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = $1 AND n.nspname = $2 AND c.relkind = 'p')" },
    { type: "view", sql: "EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = $1 AND n.nspname = $2 AND c.relkind = 'v')" },
    { type: "materialized_view", sql: "EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = $1 AND n.nspname = $2 AND c.relkind = 'm')" },
    { type: "index", sql: "EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = $1 AND n.nspname = $2 AND c.relkind = 'i')" },
    { type: "sequence", sql: "EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = $1 AND n.nspname = $2 AND c.relkind = 'S')" },
    { type: "function", sql: "EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.proname = $1 AND n.nspname = $2)" },
  ];
  // [INVARIANT]: When caller passes explicit `type`, check that catalog first so same-named table + function resolve accurately.
  const orderedChecks = type
    ? [...detectChecks.filter((c) => c.type === type), ...detectChecks.filter((c) => c.type !== type)]
    : detectChecks;
  const detectResult = await adapter.executeQuery(
    `SELECT CASE\n${orderedChecks.map((c) => `        WHEN ${c.sql} THEN '${c.type}'`).join("\n")}\n     END as object_type`,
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
      "Get detailed metadata for a specific database object (table, view, materialized_view, partitioned_table, function, sequence, index).",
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
  const strictSchema = z.object({}).strict();
  return {
    name: "pg_list_extensions",
    description: "List installed PostgreSQL extensions with versions.",
    group: "core",
    inputSchema: z.object({}),
    outputSchema: ExtensionListOutputSchema,
    annotations: readOnly("List Extensions"),
    icons: getToolIcons("core", readOnly("List Extensions")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        strictSchema.parse(params ?? {});
        const result = await adapter.executeQuery(`
          SELECT
            e.extname as name,
            e.extversion as version,
            n.nspname as schema,
            c.description
          FROM pg_extension e
          LEFT JOIN pg_namespace n ON n.oid = e.extnamespace
          LEFT JOIN pg_description c ON c.objoid = e.oid AND c.classoid = 'pg_extension'::regclass AND c.objsubid = 0
          ORDER BY e.extname
        `);
        const nonce = createResponseFenceNonce();
        const extensions = (result.rows ?? []).map((row) => {
          const out: Record<string, unknown> = { ...row };
          if (typeof out["name"] === "string" && out["name"] !== "") {
            out["name"] = fenceMetadataIdentifier(out["name"], nonce);
          }
          if (typeof out["schema"] === "string" && out["schema"] !== "") {
            out["schema"] = fenceMetadataIdentifier(out["schema"], nonce);
          }
          if (typeof out["version"] === "string" && out["version"] !== "") {
            out["version"] = fenceMetadataComment(out["version"], nonce);
          }
          if (typeof out["description"] === "string" && out["description"] !== "") {
            out["description"] = fenceMetadataComment(out["description"], nonce);
          }
          return out;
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
