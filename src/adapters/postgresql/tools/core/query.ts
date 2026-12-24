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
import { buildProgressContext } from "../../../../utils/progress-utils.js";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import { streamResultRows } from "../../../../utils/stream-utils.js";
import { ValidationError } from "../../../../types/errors.js";
import { formatHandlerErrorResponse } from "./error-helpers.js";
import {
  preparePaginatedReadSql,
  sliceReadPageRows,
} from "./query-pagination.js";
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

async function executeReadSqlWithOptionalTx(
  adapter: PostgresAdapter,
  sql: string,
  queryParams: unknown[] | undefined,
  transactionId: string | undefined,
): Promise<
  | { ok: true; result: Awaited<ReturnType<PostgresAdapter["executeReadQuery"]>> }
  | { ok: false; errorResponse: { success: false; error: string } }
> {
  if (transactionId !== undefined) {
    const client = adapter.getTransactionConnection(transactionId);
    if (!client) {
      return {
        ok: false,
        errorResponse: {
          success: false,
          error: `Invalid or expired transactionId: ${sanitizeLogText(transactionId)}. Use pg_transaction_begin to start a new transaction.`,
        },
      };
    }
    return {
      ok: true,
      result: await adapter.executeOnConnection(client, sql, queryParams),
    };
  }
  return {
    ok: true,
    result: await adapter.executeReadQuery(sql, queryParams),
  };
}

/**
 * Execute a read-only SQL query
 */
export function createReadQueryTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_read_query",
    description:
      "Execute a read-only SQL query (SELECT, WITH). Supports cursor pagination (limit, cursor) and MCP progress result streaming (stream, chunkSize).",
    group: "core",
    inputSchema: ReadQuerySchemaBase,
    outputSchema: ReadQueryOutputSchema,
    annotations: readOnly("Read Query"),
    icons: getToolIcons("core", readOnly("Read Query")),
    handler: async (params: unknown, context: RequestContext) => {
      const sql = isRecord(params) ? asOptionalString(params["sql"]) : undefined;
      try {
        const parsed = ReadQuerySchema.parse(params);
        // [BOUNDARY]: pg_read_query must lexically reject non-read/multi-statement SQL before dispatching to executeReadOnlyPoolQuery or tx.
        const tokens = tokenizePgSql(parsed.sql);
        classifySqlForRead(parsed.sql, { tokens });
        const pagination = preparePaginatedReadSql(parsed.sql, parsed.limit, parsed.cursor, tokens);
        const execOut = await executeReadSqlWithOptionalTx(
          adapter,
          pagination.effectiveSql,
          parsed.params,
          parsed.transactionId,
        );
        if (!execOut.ok) return execOut.errorResponse;
        const { result } = execOut;

        const progressCtx = buildProgressContext(context);
        const canStream =
          parsed.stream === true &&
          progressCtx !== undefined &&
          context.isCodeMode !== true;

        const paged = sliceReadPageRows(
          result.rows ?? [],
          pagination,
          canStream,
        );
        const fields = result.fields?.map((f) => ({
          name: f.name,
          dataTypeID: f.dataTypeID,
        }));
        const pageMeta = {
          fields,
          executionTimeMs: result.executionTimeMs,
          ...(paged.truncated === true ? { truncated: true } : {}),
          ...(paged.nextCursor !== undefined
            ? { nextCursor: paged.nextCursor }
            : {}),
        };

        if (canStream) {
          const streamedOut = await streamResultRows(
            progressCtx,
            paged.rows,
            parsed.chunkSize,
          );
          if (streamedOut.streamed) {
            return {
              streamed: true,
              chunksEmitted: streamedOut.chunksEmitted,
              rowCount: paged.rows.length,
              ...pageMeta,
            };
          }
        }

        return {
          rows: result.rows === undefined ? undefined : paged.rows,
          rowCount: paged.rows.length,
          ...pageMeta,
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
    inputSchema: WriteQuerySchemaBase, // Base schema for MCP visibility (sql or query alias)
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
        // [BOUNDARY]: Non-admin OAuth tokens are restricted to DML-only statements; read-only transactions reject writes fail-closed.
        classifySqlForWrite(parsedSql, { restrictToDml, tokens });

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
              error: `Invalid or expired transactionId: ${sanitizeLogText(transactionId)}. Use pg_transaction_begin to start a new transaction.`,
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
