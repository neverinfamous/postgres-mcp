/**
 * PostgreSQL Admin Tools — Structured Audit Log Search (`O4`)
 *
 * Queries `SystemDb` SQLite `audit_logs` (or falls back to JSONL tail filtering)
 * with pagination and wildcard-safe filtering.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  RequestContext,
  ToolDefinition,
} from "../../../../types/index.js";
import { ExtensionNotAvailableError } from "../../../../types/index.js";
import { getAuthContext } from "../../../../auth/auth-context.js";
import { InsufficientScopeError } from "../../../../auth/errors.js";
import { SCOPES, hasScope } from "../../../../auth/scopes.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  AuditSearchOutputSchema,
  AuditSearchSchema,
  AuditSearchSchemaBase,
} from "../../schemas/index.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";

export function createAuditSearchTool(adapter: PostgresAdapter): ToolDefinition {
  const annotations = readOnly("Audit Log Search");
  return {
    name: "pg_audit_search",
    description:
      "Search and filter structured MCP audit trail entries by tool, category, outcome, requestId, timestamp window, or keyword with pagination.",
    group: "admin",
    inputSchema: AuditSearchSchemaBase,
    outputSchema: AuditSearchOutputSchema,
    annotations,
    icons: getToolIcons("admin", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const authCtx = getAuthContext();
        if (authCtx?.authenticated && !hasScope(authCtx.scopes, SCOPES.ADMIN)) {
          throw new InsufficientScopeError([SCOPES.ADMIN]);
        }

        const parsed = AuditSearchSchema.parse(params ?? {});
        const auditLogger = adapter.getAuditLogger();
        if (!auditLogger) {
          throw new ExtensionNotAvailableError("audit-log", {
            reason:
              "Audit logging is not enabled. Start postgres-mcp with --audit-log <path>.",
          });
        }

        const { entries, totalCount, source } =
          await auditLogger.search(parsed);

        return {
          success: true,
          entries: entries.map((e) => ({ ...e })),
          count: entries.length,
          totalCount,
          source,
        };
      } catch (err: unknown) {
        return formatHandlerErrorResponse(err, { tool: "pg_audit_search" });
      }
    },
  };
}
