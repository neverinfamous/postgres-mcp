/**
 * Patroni HA REST API Tool Group (`patroni`)
 *
 * 10 tools total: 5 read-only + 5 HA control.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type { ToolDefinition } from "../../../../types/index.js";
import {
  createPatroniStatusTool,
  createPatroniClusterTool,
  createPatroniHealthTool,
  createPatroniConfigTool,
  createPatroniHistoryTool,
} from "./read-tools.js";
import {
  createPatroniSwitchoverTool,
  createPatroniFailoverTool,
  createPatroniReinitializeTool,
  createPatroniPauseTool,
  createPatroniResumeTool,
} from "./control-tools.js";

export function getPatroniTools(adapter: PostgresAdapter): ToolDefinition[] {
  return [
    createPatroniStatusTool(adapter),
    createPatroniClusterTool(adapter),
    createPatroniHealthTool(adapter),
    createPatroniConfigTool(adapter),
    createPatroniHistoryTool(adapter),
    createPatroniSwitchoverTool(adapter),
    createPatroniFailoverTool(adapter),
    createPatroniReinitializeTool(adapter),
    createPatroniPauseTool(adapter),
    createPatroniResumeTool(adapter),
  ];
}
