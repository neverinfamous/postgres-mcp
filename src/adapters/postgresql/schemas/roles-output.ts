/**
 * postgres-mcp - Role Management Tool Output Schemas
 *
 * Output validation schemas for role management and RLS tools.
 */

import { z } from "zod";
import { ErrorResponseFields } from "./error-response-fields.js";

/**
 * pg_role_list output
 */
export const RoleListOutputSchema = z
  .object({
    roles: z
      .array(
        z.object({
          name: z.string().describe("Role name"),
          login: z.boolean().describe("Can log in"),
          superuser: z.boolean().describe("Is superuser"),
          createdb: z.boolean().describe("Can create databases"),
          createrole: z.boolean().describe("Can create roles"),
          replication: z.boolean().describe("Can replicate"),
          bypassrls: z.boolean().describe("Can bypass RLS"),
          connectionLimit: z
            .number()
            .describe("Max connections (-1=unlimited)"),
          validUntil: z
            .string()
            .nullable()
            .optional()
            .describe("Password expiration"),
        }),
      )
      .optional()
      .describe("Matching roles"),
    count: z.number().optional().describe("Number of roles returned"),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

/**
 * pg_role_create output
 */
export const RoleCreateOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether role was created"),
    name: z.string().optional().describe("Created role name"),
    skipped: z
      .boolean()
      .optional()
      .describe("True if role already existed (with ifNotExists)"),
    reason: z
      .string()
      .optional()
      .describe("Reason for skipping, if applicable"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

/**
 * pg_role_drop output
 */
export const RoleDropOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether role was dropped"),
    name: z.string().optional().describe("Dropped role name"),
    skipped: z
      .boolean()
      .optional()
      .describe("True if role did not exist (with ifExists)"),
    reason: z
      .string()
      .optional()
      .describe("Reason for skipping, if applicable"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

/**
 * pg_role_attributes output
 */
export const RoleAttributesOutputSchema = z
  .object({
    exists: z.boolean().optional().describe("Whether the role exists"),
    role: z
      .object({
        name: z.string().describe("Role name"),
        login: z.boolean().describe("Can log in"),
        superuser: z.boolean().describe("Is superuser"),
        createdb: z.boolean().describe("Can create databases"),
        createrole: z.boolean().describe("Can create roles"),
        replication: z.boolean().describe("Can replicate"),
        bypassrls: z.boolean().describe("Can bypass RLS"),
        inherit: z.boolean().describe("Inherits privileges from member roles"),
        connectionLimit: z.number().describe("Max connections (-1=unlimited)"),
        validUntil: z
          .string()
          .nullable()
          .optional()
          .describe("Password expiration"),
        oid: z.number().describe("Role OID"),
      })
      .optional()
      .describe("Role attributes"),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

/**
 * pg_role_grants output
 */
export const RoleGrantsOutputSchema = z
  .object({
    exists: z.boolean().optional().describe("Whether the role exists"),
    role: z.string().optional().describe("Role name"),
    memberOf: z
      .array(
        z.object({
          role: z.string().describe("Parent role name"),
          adminOption: z.boolean().describe("Has admin option"),
        }),
      )
      .optional()
      .describe("Roles this role is a member of"),
    tableGrants: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Object-level grants"),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

/**
 * pg_role_grant output
 */
export const RoleGrantOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether grant succeeded"),
    role: z.string().optional().describe("Role that received privileges"),
    privileges: z.array(z.string()).optional().describe("Privileges granted"),
    target: z.string().optional().describe("Target object"),
    exists: z
      .boolean()
      .optional()
      .describe("Whether target role exists (false if not found)"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

/**
 * pg_role_assign output
 */
export const RoleAssignOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether assignment succeeded"),
    role: z.string().optional().describe("Role assigned"),
    user: z.string().optional().describe("User that received membership"),
    withAdminOption: z
      .boolean()
      .optional()
      .describe("Whether admin option was granted"),
    withSet: z
      .boolean()
      .optional()
      .describe("Whether SET option was granted (PG 16+)"),
    exists: z.boolean().optional().describe("Whether target user/role exists"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

/**
 * pg_role_revoke output
 */
export const RoleRevokeOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether revocation succeeded"),
    role: z.string().optional().describe("Role revoked"),
    user: z
      .string()
      .optional()
      .describe("User that lost membership/privileges"),
    privileges: z
      .array(z.string())
      .optional()
      .describe("Privileges revoked (for object-level revocation)"),
    target: z
      .string()
      .optional()
      .describe("Target object (for object-level revocation)"),
    exists: z.boolean().optional().describe("Whether target role/user exists"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

/**
 * pg_user_roles output
 */
export const UserRolesOutputSchema = z
  .object({
    exists: z.boolean().optional().describe("Whether the user/role exists"),
    user: z.string().optional().describe("User/role name"),
    roles: z
      .array(
        z.object({
          role: z.string().describe("Granted role name"),
          adminOption: z.boolean().describe("Has admin option"),
          setOption: z.boolean().optional().describe("Has SET option (PG 16+)"),
        }),
      )
      .optional()
      .describe("Roles assigned to the user"),
    count: z.number().optional().describe("Number of roles"),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

/**
 * pg_role_set output
 */
export const RoleSetOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether SET ROLE succeeded"),
    currentRole: z
      .string()
      .optional()
      .describe("Active role after the operation"),
    previousRole: z.string().optional().describe("Role before the operation"),
    reset: z.boolean().optional().describe("Whether RESET ROLE was performed"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

/**
 * pg_role_rls_enable output
 */
export const RoleRlsEnableOutputSchema = z
  .object({
    success: z
      .boolean()
      .optional()
      .describe("Whether RLS was enabled/disabled"),
    table: z.string().optional().describe("Table name"),
    schema: z.string().optional().describe("Schema name"),
    enabled: z
      .boolean()
      .optional()
      .describe("Current RLS enabled state after operation"),
    forced: z
      .boolean()
      .optional()
      .describe("Whether FORCE ROW LEVEL SECURITY is active"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

/**
 * pg_role_rls_policies output
 */
export const RoleRlsPoliciesOutputSchema = z
  .object({
    policies: z
      .array(
        z.object({
          policyName: z.string().describe("Policy name"),
          tableName: z.string().describe("Table name"),
          schemaName: z.string().describe("Schema name"),
          command: z
            .string()
            .describe("Command (SELECT, INSERT, UPDATE, DELETE, ALL)"),
          permissive: z.string().describe("PERMISSIVE or RESTRICTIVE"),
          roles: z.array(z.string()).describe("Roles this policy applies to"),
          usingExpr: z
            .string()
            .nullable()
            .optional()
            .describe("USING expression"),
          withCheckExpr: z
            .string()
            .nullable()
            .optional()
            .describe("WITH CHECK expression"),
        }),
      )
      .optional()
      .describe("RLS policies"),
    count: z.number().optional().describe("Number of policies returned"),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);
