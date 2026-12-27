/**
 * PostgreSQL Schema Tools - Object Management
 *
 * Schema and sequence DDL/listing operations.
 * 6 tools total.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
  ErrorResponse,
} from "../../../../types/index.js";
import { z } from "zod";
import { readOnly, write, destructive } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import { formatHandlerErrorResponse, getPgSqlState } from "../core/error-helpers.js";
import { ValidationError } from "../../../../types/errors.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import { fenceMetadataIdentifier, fenceMetadataQualifiedIdentifier } from "../../metadata-fencing.js";
import {
  CreateSchemaSchemaBase,
  CreateSchemaSchema,
  DropSchemaSchemaBase,
  DropSchemaSchema,
  CreateSequenceSchemaBase,
  CreateSequenceSchema,
  DropSequenceSchemaBase,
  DropSequenceSchema,
  ListSequencesSchemaBase,
  ListSequencesSchema,
  ListSchemasOutputSchema,
  CreateSchemaOutputSchema,
  DropSchemaOutputSchema,
  ListSequencesOutputSchema,
  CreateSequenceOutputSchema,
  DropSequenceOutputSchema,
} from "../../schemas/index.js";

const SEQUENCE_IDENT_KEYS = ["schema", "name"] as const;

export function createListSchemasTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const inputSchema = z.object({});
  const strictSchema = z.object({}).strict();
  return {
    name: "pg_list_schemas",
    description: "List all schemas in the database.",
    group: "schema",
    inputSchema,
    outputSchema: ListSchemasOutputSchema,
    annotations: readOnly("List Schemas"),
    icons: getToolIcons("schema", readOnly("List Schemas")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        strictSchema.parse(params ?? {});
        const nonce = createResponseFenceNonce();
        const schemas = (await adapter.listSchemas()).map((s) =>
          fenceMetadataIdentifier(s, nonce),
        );
        return { schemas, count: schemas.length };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_list_schemas" });
      }
    },
  };
}

export function createCreateSchemaTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_create_schema",
    description: "Create a new schema.",
    group: "schema",
    inputSchema: CreateSchemaSchemaBase,
    outputSchema: CreateSchemaOutputSchema,
    annotations: write("Create Schema"),
    icons: getToolIcons("schema", write("Create Schema")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const {
          name: rawName,
          authorization,
          ifNotExists,
        } = CreateSchemaSchema.parse(params);
        const name = rawName ?? "";

        let alreadyExists: boolean | undefined;
        if (ifNotExists === true) {
          const existsResult = await adapter.executeQuery(
            `SELECT 1 FROM pg_namespace WHERE nspname = $1`,
            [name],
          );
          alreadyExists = (existsResult.rows?.length ?? 0) > 0;
        }

        const ifNotExistsClause = ifNotExists ? "IF NOT EXISTS " : "";
        const schemaName = sanitizeIdentifier(name);
        const authClause = authorization
          ? ` AUTHORIZATION ${sanitizeIdentifier(authorization)}`
          : "";

        const sql = `CREATE SCHEMA ${ifNotExistsClause}${schemaName}${authClause}`;
        try {
          await adapter.executeQuery(sql);
        } catch (error: unknown) {
          return formatHandlerErrorResponse(error, {
            tool: "pg_create_schema",
            schema: name,
            objectType: "schema",
          });
        }

        const result: Record<string, unknown> = { success: true, schema: name };
        if (alreadyExists !== undefined) {
          result["alreadyExists"] = alreadyExists;
        }
        return result;
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_create_schema" });
      }
    },
  };
}

export function createDropSchemaTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_drop_schema",
    description: "Drop a schema (optionally with all objects).",
    group: "schema",
    inputSchema: DropSchemaSchemaBase,
    outputSchema: DropSchemaOutputSchema,
    annotations: destructive("Drop Schema"),
    icons: getToolIcons("schema", destructive("Drop Schema")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const {
          name: rawName,
          cascade,
          ifExists,
        } = DropSchemaSchema.parse(params);
        const name = rawName ?? "";

        // Check if schema exists before dropping (for accurate response)
        const existsResult = await adapter.executeQuery(
          `SELECT 1 FROM pg_namespace WHERE nspname = $1`,
          [name],
        );
        const existed = (existsResult.rows?.length ?? 0) > 0;

        const ifExistsClause = ifExists === true ? "IF EXISTS " : "";
        const cascadeClause = cascade === true ? " CASCADE" : "";
        const schemaName = sanitizeIdentifier(name);

        const sql = `DROP SCHEMA ${ifExistsClause}${schemaName}${cascadeClause}`;
        try {
          await adapter.executeQuery(sql);
        } catch (error: unknown) {
          const sqlState = getPgSqlState(error);
          const msg = error instanceof Error ? error.message : String(error);
          if (sqlState === "2BP01" || msg.includes("because other objects depend on it")) {
            throw new ValidationError(
              `Cannot drop schema '${name}' because other objects depend on it. Use cascade: true to drop it and all its objects.`,
              { schema: name },
            );
          }
          return formatHandlerErrorResponse(error, {
            tool: "pg_drop_schema",
            schema: name,
          });
        }
        return {
          success: true,
          schema: name,
          existed,
          note: existed
            ? undefined
            : `Schema '${name}' did not exist (ifExists: true)`,
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_drop_schema" });
      }
    },
  };
}

async function handleListSequences(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown> | ErrorResponse> {
  try {
    const parsed = ListSequencesSchema.parse(params ?? {});
    const queryParams: unknown[] = [];

    const schemaClause = parsed.schema
      ? (queryParams.push(parsed.schema),
        `AND n.nspname = $${String(queryParams.length)}`)
      : "";

    const rawLimit = parsed.limit ?? 50;
    if (!Number.isSafeInteger(rawLimit) || rawLimit < 0 || rawLimit > 10_000) {
      throw new ValidationError("limit must be a non-negative safe integer up to 10000");
    }
    const limitVal = rawLimit === 0 ? 10_000 : rawLimit;
    const limitClause = `LIMIT ${String(limitVal + 1)}`;

    const sql = `WITH page AS (
      SELECT c.oid, n.nspname as schema, c.relname as name, COUNT(*) OVER()::int as total_count
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'S' AND n.nspname NOT IN ('pg_catalog', 'information_schema') ${schemaClause}
      ORDER BY n.nspname, c.relname ${limitClause}
    )
    SELECT schema, name, (SELECT tc.relname || '.' || a.attname
      FROM pg_depend d JOIN pg_class tc ON tc.oid = d.refobjid
      JOIN pg_attribute a ON a.attrelid = tc.oid AND a.attnum = d.refobjsubid
      WHERE d.objid = page.oid AND d.classid = 'pg_class'::regclass AND d.deptype = 'a' LIMIT 1) as owned_by,
      total_count
    FROM page ORDER BY schema, name`;

    const result =
      queryParams.length > 0
        ? await adapter.executeQuery(sql, queryParams)
        : await adapter.executeQuery(sql);
    const rawRows = result.rows ?? [];
    if (rawRows.length === 0 && parsed.schema) {
      const schemaCheck = await adapter.executeQuery(
        `SELECT 1 FROM pg_namespace WHERE nspname = $1`,
        [parsed.schema],
      );
      if ((schemaCheck.rows?.length ?? 0) === 0) {
        throw new ValidationError(
          `Schema '${parsed.schema}' does not exist. Use pg_list_schemas to see available schemas.`,
        );
      }
    }
    const rawTotal = rawRows[0]?.["total_count"];
    const hasMore = limitVal > 0 && rawRows.length > limitVal;
    const nonce = createResponseFenceNonce();
    const sequences = (hasMore ? rawRows.slice(0, limitVal) : rawRows).map((row) => {
      const { total_count: _tc, ...rest } = row;
      for (const k of SEQUENCE_IDENT_KEYS) {
        if (typeof rest[k] === "string") rest[k] = fenceMetadataIdentifier(rest[k], nonce);
      }
      if (typeof rest["owned_by"] === "string") rest["owned_by"] = fenceMetadataQualifiedIdentifier(rest["owned_by"], nonce);
      return rest;
    });

    const response: Record<string, unknown> = {
      sequences,
      count: sequences.length,
      truncated: hasMore,
    };

    if (hasMore) {
      response["totalCount"] =
        typeof rawTotal === "number" ? rawTotal : Number(rawTotal ?? sequences.length);
      response["note"] =
        limitVal < 10_000
          ? `Results limited to ${String(limitVal)}. Increase 'limit' (max 10000) for more.`
          : `Results capped at maximum limit of 10000 sequences.`;
    }

    return response;
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_list_sequences" });
  }
}

export function createListSequencesTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_list_sequences",
    description: "List all sequences in the database.",
    group: "schema",
    inputSchema: ListSequencesSchemaBase,
    outputSchema: ListSequencesOutputSchema,
    annotations: readOnly("List Sequences"),
    icons: getToolIcons("schema", readOnly("List Sequences")),
    handler: (params: unknown, _context: RequestContext) =>
      handleListSequences(adapter, params),
  };
}

function appendSequenceOptions(
  parts: string[],
  opts: {
    start?: number | undefined;
    increment?: number | undefined;
    minValue?: number | undefined;
    maxValue?: number | undefined;
    cache?: number | undefined;
    cycle?: boolean | undefined;
    ownedBy?: string | undefined;
  },
): void {
  for (const [label, num] of [
    ["start", opts.start],
    ["increment", opts.increment],
    ["minValue", opts.minValue],
    ["maxValue", opts.maxValue],
    ["cache", opts.cache],
  ] as const) {
    if (num !== undefined && !Number.isSafeInteger(num)) {
      throw new ValidationError(`${label} must be a safe integer`);
    }
  }
  if (opts.start !== undefined) parts.push(`START WITH ${String(opts.start)}`);
  if (opts.increment !== undefined)
    parts.push(`INCREMENT BY ${String(opts.increment)}`);
  if (opts.minValue !== undefined)
    parts.push(`MINVALUE ${String(opts.minValue)}`);
  if (opts.maxValue !== undefined)
    parts.push(`MAXVALUE ${String(opts.maxValue)}`);
  if (opts.cache !== undefined) parts.push(`CACHE ${String(opts.cache)}`);
  if (opts.cycle) parts.push("CYCLE");
  if (opts.ownedBy !== undefined) {
    const ownedByParts = opts.ownedBy.split(".");
    if (ownedByParts.length < 2 || ownedByParts.length > 3) {
      throw new ValidationError(
        `Invalid ownedBy format: '${opts.ownedBy}'. Expected 'table.column' or 'schema.table.column'.`,
      );
    }
    const sanitizedOwnedBy = ownedByParts
      .map((p) => sanitizeIdentifier(p))
      .join(".");
    parts.push(`OWNED BY ${sanitizedOwnedBy}`);
  }
}

async function handleCreateSequence(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown> | ErrorResponse> {
  try {
    const parsed = CreateSequenceSchema.parse(params);
    const { name, schema, ifNotExists } = parsed;
    const schemaName = schema !== undefined && schema.trim() !== "" ? schema : "public";

    let alreadyExists: boolean | undefined;
    if (ifNotExists === true) {
      // [INVARIANT]: Check all pg_class relkinds so a conflicting table/view/index never silently no-ops.
      const existsResult = await adapter.executeQuery(
        `SELECT c.relkind FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`,
        [schemaName, name],
      );
      const existingRow = existsResult.rows?.[0];
      if (existingRow !== undefined) {
        const relkind =
          typeof existingRow["relkind"] === "string"
            ? existingRow["relkind"]
            : "unknown";
        if (relkind !== "S") {
          throw new ValidationError(
            `Cannot create sequence '${schemaName}.${name}': relation already exists with incompatible type (relkind='${relkind}').`,
          );
        }
        alreadyExists = true;
      } else {
        alreadyExists = false;
      }
    }

    const schemaPrefix = `${sanitizeIdentifier(schemaName)}.`;
    const ifNotExistsClause = ifNotExists === true ? "IF NOT EXISTS " : "";
    const parts = [
      `CREATE SEQUENCE ${ifNotExistsClause}${schemaPrefix}${sanitizeIdentifier(name)}`,
    ];
    appendSequenceOptions(parts, parsed);

    const sql = parts.join(" ");
    try {
      await adapter.executeQuery(sql);
    } catch (error: unknown) {
      return formatHandlerErrorResponse(error, {
        tool: "pg_create_sequence",
        objectType: "sequence",
        ...(schema !== undefined && { schema }),
      });
    }

    const result: Record<string, unknown> = {
      success: true,
      sequence: `${schemaName}.${name}`,
      ifNotExists: ifNotExists ?? false,
    };
    if (alreadyExists !== undefined) {
      result["alreadyExists"] = alreadyExists;
    }
    return result;
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_create_sequence",
    });
  }
}

export function createCreateSequenceTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_create_sequence",
    description:
      "Create a new sequence with optional START, INCREMENT, MIN/MAX, CACHE, CYCLE, and OWNED BY.",
    group: "schema",
    inputSchema: CreateSequenceSchemaBase,
    outputSchema: CreateSequenceOutputSchema,
    annotations: write("Create Sequence"),
    icons: getToolIcons("schema", write("Create Sequence")),
    handler: (params: unknown, _context: RequestContext) =>
      handleCreateSequence(adapter, params),
  };
}

export function createDropSequenceTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_drop_sequence",
    description: "Drop a sequence. Supports IF EXISTS and CASCADE options.",
    group: "schema",
    inputSchema: DropSequenceSchemaBase,
    outputSchema: DropSequenceOutputSchema,
    annotations: destructive("Drop Sequence"),
    icons: getToolIcons("schema", destructive("Drop Sequence")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const {
          name: rawName,
          schema,
          ifExists,
          cascade,
        } = DropSequenceSchema.parse(params);
        const name = rawName ?? "";

        const schemaName = schema !== undefined && schema.trim() !== "" ? schema : "public";

        // Check if sequence exists before dropping (for accurate response)
        const existsResult = await adapter.executeQuery(
          `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'S' AND n.nspname = $1 AND c.relname = $2`,
          [schemaName, name],
        );
        const existed = (existsResult.rows?.length ?? 0) > 0;

        const qualifiedSequence = sanitizeTableName(name, schemaName);
        const ifExistsClause = ifExists === true ? "IF EXISTS " : "";
        const cascadeClause = cascade === true ? " CASCADE" : "";

        const sql = `DROP SEQUENCE ${ifExistsClause}${qualifiedSequence}${cascadeClause}`;
        try {
          await adapter.executeQuery(sql);
        } catch (error: unknown) {
          return formatHandlerErrorResponse(error, {
            tool: "pg_drop_sequence",
            objectType: "sequence",
            ...(schema !== undefined && { schema }),
          });
        }
        return { success: true, sequence: `${schemaName}.${name}`, existed };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_drop_sequence" });
      }
    },
  };
}
