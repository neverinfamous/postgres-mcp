/**
 * postgres-mcp - Read-Only Pool Query Helper
 *
 * [BOUNDARY]: Routes read-only tools that accept user-supplied `WHERE` or `SELECT`
 * SQL fragments through `executeReadOnlyPoolQuery` (`BEGIN TRANSACTION READ ONLY` +
 * `ROLLBACK`), falling back to `executeQuery` only on minimal test mocks.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type { QueryResult } from "../../../../types/index.js";

export function executeReadOnlyQuery(
  adapter: PostgresAdapter,
  sql: string,
  params?: unknown[],
): Promise<QueryResult> {
  if (typeof adapter.executeReadOnlyPoolQuery === "function") {
    return params !== undefined
      ? adapter.executeReadOnlyPoolQuery(sql, params)
      : adapter.executeReadOnlyPoolQuery(sql);
  }
  return params !== undefined
    ? adapter.executeQuery(sql, params)
    : adapter.executeQuery(sql);
}
