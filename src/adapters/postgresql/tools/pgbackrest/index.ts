/**
 * pgBackRest CLI Tool Group (`pgbackrest`)
 *
 * 10 tools total: 5 read-only + 5 backup lifecycle / guarded PITR restore.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type { ToolDefinition } from "../../../../types/index.js";
import {
  createPgBackRestVersionTool,
  createPgBackRestInfoTool,
  createPgBackRestCheckTool,
  createPgBackRestVerifyTool,
  createPgBackRestArchiveStatusTool,
} from "./read-tools.js";
import {
  createPgBackRestBackupTool,
  createPgBackRestExpireTool,
  createPgBackRestStanzaCreateTool,
  createPgBackRestStanzaUpgradeTool,
  createPgBackRestRestoreTool,
} from "./lifecycle-tools.js";

export function getPgBackRestTools(adapter: PostgresAdapter): ToolDefinition[] {
  return [
    createPgBackRestVersionTool(adapter),
    createPgBackRestInfoTool(adapter),
    createPgBackRestCheckTool(adapter),
    createPgBackRestVerifyTool(adapter),
    createPgBackRestArchiveStatusTool(adapter),
    createPgBackRestBackupTool(adapter),
    createPgBackRestExpireTool(adapter),
    createPgBackRestStanzaCreateTool(adapter),
    createPgBackRestStanzaUpgradeTool(adapter),
    createPgBackRestRestoreTool(adapter),
  ];
}
