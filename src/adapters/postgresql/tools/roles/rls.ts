/**
 * PostgreSQL Role Management - Row-Level Security (RLS) Tools
 */

import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { QueryError, ValidationError } from "../../../../types/errors.js";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
  ErrorResponse,
} from "../../../../types/index.js";
import { readOnly, adminIdempotent } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { sanitizeTableName } from "../../../../utils/identifiers.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import {
  fenceMetadataIdentifier,
  fenceMetadataSqlExpr,
} from "../../metadata-fencing.js";
import {
  asBoolean,
  asNullableString,
  asString,
  asStringArray,
} from "../../../../utils/type-guards.js";
import {
  RoleRlsEnableSchemaBase,
  RoleRlsEnableSchema,
  RoleRlsPoliciesSchemaBase,
  RoleRlsPoliciesSchema,
  RoleRlsEnableOutputSchema,
  RoleRlsPoliciesOutputSchema,
} from "../../schemas/index.js";

function isValidRoleOrTableIdent(name: string): boolean {
  return (
    /^[a-zA-Z_][a-zA-Z0-9_$]*$/.test(name) &&
    Buffer.byteLength(name, "utf8") <= 63
  );
}

async function handleRoleRlsEnable(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown> | ErrorResponse> {
  try {
    const parsed = RoleRlsEnableSchema.parse(params);
    const schema =
      parsed.schema !== undefined && parsed.schema.trim() !== ""
        ? parsed.schema
        : "public";
    const enable = parsed.enable ?? true;
    const force = parsed.force ?? false;

    if (!isValidRoleOrTableIdent(parsed.table)) {
      return formatHandlerErrorResponse(
        new ValidationError(`Invalid table name: '${parsed.table}'`),
        { tool: "pg_role_rls_enable" },
      );
    }
    if (!isValidRoleOrTableIdent(schema)) {
      return formatHandlerErrorResponse(
        new ValidationError(`Invalid schema name: '${schema}'`),
        { tool: "pg_role_rls_enable" },
      );
    }

    const tableCheck = await adapter.executeQuery(
      `SELECT 1 FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p')`,
      [schema, parsed.table],
    );
    if ((tableCheck.rows?.length ?? 0) === 0) {
      return formatHandlerErrorResponse(
        new QueryError(`Table '${schema}.${parsed.table}' does not exist`),
        { tool: "pg_role_rls_enable" },
      );
    }

    const qualifiedName = sanitizeTableName(parsed.table, schema);

    if (enable) {
      await adapter.executeQuery(
        `ALTER TABLE ${qualifiedName} ENABLE ROW LEVEL SECURITY`,
      );
      if (force) {
        await adapter.executeQuery(
          `ALTER TABLE ${qualifiedName} FORCE ROW LEVEL SECURITY`,
        );
      }
    } else {
      // [INVARIANT]: Clear FORCE on disable so re-enabling RLS does not unexpectedly enforce it on the table owner.
      await adapter.executeQuery(
        `ALTER TABLE ${qualifiedName} DISABLE ROW LEVEL SECURITY`,
      );
      await adapter.executeQuery(
        `ALTER TABLE ${qualifiedName} NO FORCE ROW LEVEL SECURITY`,
      );
    }

    const stateResult = await adapter.executeQuery(
      `SELECT
            relrowsecurity AS rls_enabled,
            relforcerowsecurity AS rls_forced
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relname = $2`,
      [schema, parsed.table],
    );

    const stateRow = stateResult.rows?.[0];

    return {
      success: true,
      table: parsed.table,
      schema,
      enabled: asBoolean(stateRow?.["rls_enabled"], enable),
      forced: asBoolean(stateRow?.["rls_forced"], enable && force),
    };
  } catch (err) {
    return formatHandlerErrorResponse(err, { tool: "pg_role_rls_enable" });
  }
}

/**
 * Enable or disable row-level security on a table
 */
export function createRoleRlsEnableTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_role_rls_enable",
    description:
      "Enable or disable row-level security (RLS) on a table. Optionally use FORCE to apply RLS even to the table owner.",
    group: "roles",
    inputSchema: RoleRlsEnableSchemaBase.partial(),
    outputSchema: RoleRlsEnableOutputSchema,
    annotations: adminIdempotent("RLS Enable/Disable"),
    icons: getToolIcons("roles", adminIdempotent("RLS Enable/Disable")),
    handler: (params: unknown, _context: RequestContext) =>
      handleRoleRlsEnable(adapter, params),
  };
}

function mapRlsPolicyRows(
  rows: Record<string, unknown>[],
): Record<string, unknown>[] {
  const nonce = createResponseFenceNonce();
  return rows.map((row) => {
    const usingExpr = asNullableString(row["usingExpr"]);
    const withCheckExpr = asNullableString(row["withCheckExpr"]);
    return {
      policyName: fenceMetadataIdentifier(asString(row["policyName"]), nonce),
      tableName: fenceMetadataIdentifier(asString(row["tableName"]), nonce),
      schemaName: fenceMetadataIdentifier(asString(row["schemaName"]), nonce),
      command: asString(row["command"]),
      permissive: asString(row["permissive"]),
      roles: asStringArray(row["roles"]).map((role) =>
        fenceMetadataIdentifier(role, nonce),
      ),
      usingExpr:
        usingExpr !== null ? fenceMetadataSqlExpr(usingExpr, nonce) : null,
      withCheckExpr:
        withCheckExpr !== null
          ? fenceMetadataSqlExpr(withCheckExpr, nonce)
          : null,
    };
  });
}

async function handleRoleRlsPolicies(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown> | ErrorResponse> {
  try {
    const parsed = RoleRlsPoliciesSchema.parse(params);
    const schema =
      parsed.schema !== undefined && parsed.schema.trim() !== ""
        ? parsed.schema
        : "public";

    if (!isValidRoleOrTableIdent(schema)) {
      return formatHandlerErrorResponse(
        new ValidationError(`Invalid schema name: '${schema}'`),
        { tool: "pg_role_rls_policies" },
      );
    }

    if (parsed.table) {
      if (!isValidRoleOrTableIdent(parsed.table)) {
        return formatHandlerErrorResponse(
          new ValidationError(`Invalid table name: '${parsed.table}'`),
          { tool: "pg_role_rls_policies" },
        );
      }
      const tableCheck = await adapter.executeQuery(
        `SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p')`,
        [schema, parsed.table],
      );
      if ((tableCheck.rows?.length ?? 0) === 0) {
        return formatHandlerErrorResponse(
          new QueryError(`Table '${schema}.${parsed.table}' does not exist`),
          { tool: "pg_role_rls_policies" },
        );
      }
    }

    let query = `
          SELECT
            pol.polname AS "policyName",
            cls.relname AS "tableName",
            nsp.nspname AS "schemaName",
            CASE pol.polcmd
              WHEN 'r' THEN 'SELECT'
              WHEN 'a' THEN 'INSERT'
              WHEN 'w' THEN 'UPDATE'
              WHEN 'd' THEN 'DELETE'
              WHEN '*' THEN 'ALL'
              ELSE pol.polcmd::text
            END AS command,
            CASE pol.polpermissive
              WHEN true THEN 'PERMISSIVE'
              ELSE 'RESTRICTIVE'
            END AS permissive,
            ARRAY(
              SELECT rolname FROM pg_roles
              WHERE oid = ANY(pol.polroles)
            ) AS roles,
            pg_get_expr(pol.polqual, pol.polrelid) AS "usingExpr",
            pg_get_expr(pol.polwithcheck, pol.polrelid) AS "withCheckExpr"
          FROM pg_policy pol
          JOIN pg_class cls ON cls.oid = pol.polrelid
          JOIN pg_namespace nsp ON nsp.oid = cls.relnamespace
          WHERE nsp.nspname = $1
        `;

    const queryParams: string[] = [schema];
    if (parsed.table) {
      queryParams.push(parsed.table);
      query += ` AND cls.relname = $${String(queryParams.length)}`;
    }
    query += ` ORDER BY nsp.nspname, cls.relname, pol.polname`;

    const result = await adapter.executeQuery(query, queryParams);
    const policies = mapRlsPolicyRows(result.rows ?? []);

    return {
      success: true,
      policies,
      count: policies.length,
    };
  } catch (err) {
    return formatHandlerErrorResponse(err, { tool: "pg_role_rls_policies" });
  }
}

/**
 * List RLS policies for a table or all tables in a schema
 */
export function createRoleRlsPoliciesTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_role_rls_policies",
    description:
      "List row-level security (RLS) policies for a table or all tables in a schema. Shows policy name, command, roles, USING/WITH CHECK expressions, and permissive/restrictive type.",
    group: "roles",
    inputSchema: RoleRlsPoliciesSchemaBase.partial(),
    outputSchema: RoleRlsPoliciesOutputSchema,
    annotations: readOnly("RLS Policies"),
    icons: getToolIcons("roles", readOnly("RLS Policies")),
    handler: (params: unknown, _context: RequestContext) =>
      handleRoleRlsPolicies(adapter, params),
  };
}
