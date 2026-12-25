/**
 * postgres-mcp — PostgreSQL Query Execution Helpers
 *
 * [BOUNDARY]: Enforces Code Mode readonly barriers, COPY ... PROGRAM rejection,
 * query error sanitization, and DDL cache invalidation uniformly across pool,
 * read-only, and transactional query paths.
 */

import type { PoolClient } from "pg";
import type { ConnectionPool } from "../../pool/connection-pool.js";
import type { QueryResult, SchemaChangeEvent } from "../../types/index.js";
import { ConnectionError, QueryError } from "../../types/index.js";
import { redactPgSqlLiterals, sanitizeLogText } from "../../utils/log-sanitizer.js";
import { assertNoCopyProgram } from "../../utils/pg-sql-classifier.js";
import { detectsSessionDirtyingSql } from "../../utils/pg-sql-fragments.js";
import {
  assertWriteAllowedInContext,
  isReadonlyContextActive,
  isReadOnlyPostgresStatement,
} from "../../codemode/readonly-context.js";
import { sanitizePgErrorCause } from "./tools/core/error-helpers.js";
import { analyzeTransactionSql } from "./ddl-analyzer.js";
import {
  invalidateCacheForDdl,
  mergeTransactionDdlTargets,
  type MetadataCache,
} from "./adapter-cache.js";
import { mapPgQueryResult, type TransactionRecord } from "./transaction-operations.js";

function wrapQueryError(sql: string, error: unknown): QueryError {
  const message = error instanceof Error ? error.message : String(error);
  return new QueryError(
    `Query failed: ${sanitizeLogText(message)}`,
    { sql: sanitizeLogText(redactPgSqlLiterals(sql)) },
    error instanceof Error ? { cause: sanitizePgErrorCause(error) } : undefined,
  );
}

export async function executeReadOnlyPoolQuery(
  pool: ConnectionPool | null,
  sql: string,
  params?: unknown[],
): Promise<QueryResult> {
  assertNoCopyProgram(sql);
  if (!pool) {
    throw new ConnectionError("Not connected to database");
  }
  const startTime = Date.now();
  try {
    if (typeof pool.executeReadOnly !== "function") {
      throw new ConnectionError(
        "Read-only query execution requires pool.executeReadOnly support",
      );
    }
    const result = await pool.executeReadOnly(sql, params);
    return mapPgQueryResult(result, Date.now() - startTime);
  } catch (error: unknown) {
    throw wrapQueryError(sql, error);
  }
}

export async function executePoolQuery(
  pool: ConnectionPool | null,
  metadataCache: MetadataCache,
  notifySchemaChanged: (event: SchemaChangeEvent) => void,
  sql: string,
  params?: unknown[],
): Promise<QueryResult> {
  // [BOUNDARY]: Active Code Mode readonly contexts force executeReadOnlyPoolQuery;
  // assertNoCopyProgram blocks COPY ... PROGRAM.
  if (isReadonlyContextActive()) {
    if (!isReadOnlyPostgresStatement(sql)) {
      assertWriteAllowedInContext("write query");
    }
    return executeReadOnlyPoolQuery(pool, sql, params);
  }
  assertNoCopyProgram(sql);
  if (!pool) {
    throw new ConnectionError("Not connected to database");
  }
  const startTime = Date.now();
  try {
    const result = await pool.query(sql, params);
    const ddlChange = invalidateCacheForDdl(metadataCache, sql);
    if (ddlChange !== null) {
      notifySchemaChanged(ddlChange);
    }
    return mapPgQueryResult(result, Date.now() - startTime);
  } catch (error: unknown) {
    throw wrapQueryError(sql, error);
  }
}

export async function executeOnTransactionConnection(
  activeTransactions: Map<string, TransactionRecord>,
  client: PoolClient,
  sql: string,
  params?: unknown[],
): Promise<QueryResult> {
  let matchedRecord: TransactionRecord | undefined;
  for (const record of activeTransactions.values()) {
    if (record.client === client) {
      matchedRecord = record;
      break;
    }
  }
  if (isReadonlyContextActive()) {
    if (!isReadOnlyPostgresStatement(sql)) {
      assertWriteAllowedInContext("transaction write query");
    }
    // [INVARIANT]: Refuse executing SQL inside a read-write transaction from a readonly
    // Code Mode context because lexical checks cannot catch mutating user-defined functions.
    if (matchedRecord?.readOnly !== true) {
      assertWriteAllowedInContext("read-write transaction in readonly context");
    }
  }
  assertNoCopyProgram(sql);
  // [INVARIANT]: When `isReadonlyContextActive()` is true, the guard above already verified
  // `isReadOnlyPostgresStatement(sql)` (blocking DDL, search_path, temp objects, and
  // session-dirtying statements), avoiding a redundant full-SQL tokenization pass.
  if (matchedRecord !== undefined && !isReadonlyContextActive()) {
    const { ddlChange, searchPathChanged, tempObjectCreated, tokens } =
      analyzeTransactionSql(sql);
    if (searchPathChanged) {
      matchedRecord.searchPathChanged = true;
      matchedRecord.sessionDirty = true;
    } else if (tempObjectCreated || detectsSessionDirtyingSql(sql, tokens)) {
      matchedRecord.sessionDirty = true;
    }
    if (ddlChange !== null) {
      matchedRecord.hasDdl = true;
      matchedRecord.ddlTargets = mergeTransactionDdlTargets(
        matchedRecord.ddlTargets,
        ddlChange,
      );
    }
    if (matchedRecord.searchPathChanged === true && matchedRecord.hasDdl) {
      matchedRecord.ddlTargets = "all";
    }
  }
  const startTime = Date.now();
  try {
    const result = await client.query<Record<string, unknown>>(sql, params);
    return mapPgQueryResult(result, Date.now() - startTime);
  } catch (error: unknown) {
    throw wrapQueryError(sql, error);
  }
}
