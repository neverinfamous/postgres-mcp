/**
 * PgBouncer Tool Group (`pgbouncer`)
 *
 * 11 tools total: 7 read-only inspection + 4 admin control.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type { ToolDefinition } from "../../../../types/index.js";
import {
  createPgBouncerPoolsTool,
  createPgBouncerStatsTool,
  createPgBouncerClientsTool,
  createPgBouncerServersTool,
  createPgBouncerDatabasesTool,
  createPgBouncerListsTool,
  createPgBouncerConfigTool,
} from "./read-tools.js";
import {
  createPgBouncerReloadTool,
  createPgBouncerPauseTool,
  createPgBouncerResumeTool,
  createPgBouncerReconnectTool,
} from "./admin-tools.js";

export { closePgBouncerPool } from "./client.js";

export function getPgBouncerTools(adapter: PostgresAdapter): ToolDefinition[] {
  return [
    createPgBouncerPoolsTool(adapter),
    createPgBouncerStatsTool(adapter),
    createPgBouncerClientsTool(adapter),
    createPgBouncerServersTool(adapter),
    createPgBouncerDatabasesTool(adapter),
    createPgBouncerListsTool(adapter),
    createPgBouncerConfigTool(adapter),
    createPgBouncerReloadTool(adapter),
    createPgBouncerPauseTool(adapter),
    createPgBouncerResumeTool(adapter),
    createPgBouncerReconnectTool(adapter),
  ];
}
