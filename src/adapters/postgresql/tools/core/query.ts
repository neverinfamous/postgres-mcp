/**
 * PostgreSQL Core Tools - Query Operations
 *
 * Read and write query tools.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly, write } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { asOptionalString, isRecord } from "../../../../utils/type-guards.js";
import { getAuthContext } from "../../../../auth/auth-context.js";
import { hasScope, SCOPES } from "../../../../auth/scopes.js";
import {
  classifySqlForRead,
  classifySqlForWrite,
} from "../../../../utils/pg-sql-classifier.js";
import { tokenizePgSql } from "../../../../utils/pg-sql-lexer.js";
import { ValidationError } from "../../../../types/errors.js";
import { formatHandlerErrorResponse } from "./error-helpers.js";
import {
  ReadQuerySchemaBase,
  ReadQuerySchema,
  WriteQuerySchemaBase,
  WriteQuerySchema,
} from "../../schemas/index.js";
import {
  ReadQueryOutputSchema,
  WriteQueryOutputSchema,
} from "./schemas/index.js";

/**
 * Execute a read-only SQL query
 */
export function createReadQueryTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_read_query",
    description:
      "Execute a read-only SQL query (SELECT, WITH). Returns rows as JSON. Pass transactionId to execute within a transaction.",
    group: "core",
    inputSchema: ReadQuerySchemaBase, // Base schema for MCP visibility (sql required)
    outputSchema: ReadQueryOutputSchema,
    annotations: readOnly("Read Query"),
    icons: getToolIcons("core", readOnly("Read Query")),
    handler: async (params: unknown, _context: RequestContext) => {
      const sql = isRecord(params) ? asOptionalString(params["sql"]) : undefined;
      try {
        const {
          sql: parsedSql,
          params: queryParams,
          transactionId,
        } = ReadQuerySchema.parse(params);

        // Lexically enforce read-only statement grammar even when joining a transaction
        classifySqlForRead(parsedSql);

        let result;
        if (transactionId !== undefined) {
          const client = adapter.getTransactionConnection(transactionId);
          if (!client) {
            return {
              success: false,
              error: `Invalid or expired transactionId: ${transactionId}. Use pg_transaction_begin to start a new transaction.`,
            };
          }
          result = await adapter.executeOnConnection(
            client,
            parsedSql,
            queryParams,
          );
        } else {
          result = await adapter.executeReadQuery(parsedSql, queryParams);
        }

        return {
          rows: result.rows,
          rowCount: result.rows?.length ?? 0,
          // Include column metadata if available
          fields: result.fields?.map((f) => ({
            name: f.name,
            dataTypeID: f.dataTypeID,
          })),
          executionTimeMs: result.executionTimeMs,
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_read_query",
          ...(sql !== undefined && { sql }),
        });
      }
    },
  };
}

/**
 * Execute a write SQL query
 */
export function createWriteQueryTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_write_query",
    description:
      "Execute a write SQL query (INSERT, UPDATE, DELETE). Returns affected row count. Pass transactionId to execute within a transaction.",
    group: "core",
    inputSchema: WriteQuerySchemaBase, // Base schema for MCP visibility (sql required)
    outputSchema: WriteQueryOutputSchema,
    annotations: write("Write Query"),
    icons: getToolIcons("core", write("Write Query")),
    handler: async (params: unknown, _context: RequestContext) => {
      const sql = isRecord(params) ? asOptionalString(params["sql"]) : undefined;
      try {
        const {
          sql: parsedSql,
          params: queryParams,
          transactionId,
        } = WriteQuerySchema.parse(params);

        // Block SELECT statements lexically (including comment-prefixed SELECT)
        const tokens = tokenizePgSql(parsedSql);
        if (tokens[0]?.kind === "word" && tokens[0].upper === "SELECT") {
          return {
            success: false,
            error:
              "pg_write_query is for INSERT/UPDATE/DELETE only. Use pg_read_query for SELECT statements.",
          };
        }

        const authCtx = getAuthContext();
        const restrictToDml = Boolean(
          authCtx?.authenticated && !hasScope(authCtx.scopes, SCOPES.ADMIN),
        );
        classifySqlForWrite(parsedSql, { restrictToDml });

        let result;
        if (transactionId !== undefined) {
          const txRecord =
            typeof adapter.getTransactionRecord === "function"
              ? adapter.getTransactionRecord(transactionId)
              : undefined;
          if (txRecord?.readOnly === true) {
            throw new ValidationError(
              "Cannot execute write query inside a read-only transaction",
            );
          }
          const client =
            txRecord?.client ?? adapter.getTransactionConnection(transactionId);
          if (!client) {
            return {
              success: false,
              error: `Invalid or expired transactionId: ${transactionId}. Use pg_transaction_begin to start a new transaction.`,
            };
          }
          result = await adapter.executeOnConnection(
            client,
            parsedSql,
            queryParams,
          );
        } else {
          result = await adapter.executeWriteQuery(parsedSql, queryParams);
        }

        return {
          rowsAffected: result.rowsAffected ?? 0,
          command: result.command,
          executionTimeMs: result.executionTimeMs,
          // Include returned rows when using RETURNING clause
          ...(result.rows && result.rows.length > 0 && { rows: result.rows }),
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_write_query",
          ...(sql !== undefined && { sql }),
        });
      }
    },
  };
}
