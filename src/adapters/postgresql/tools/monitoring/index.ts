/**
 * PostgreSQL Monitoring Tools
 *
 * Database health, sizes, connections, settings, and capacity planning.
 * 9 tools total (replication tools moved to `replication` group).
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type { ToolDefinition } from "../../../../types/index.js";

// Basic monitoring tools
import {
  createDatabaseSizeTool,
  createTableSizesTool,
  createConnectionStatsTool,
  createServerVersionTool,
  createShowSettingsTool,
  createUptimeTool,
} from "./basic.js";

// Advanced analysis tools
import { createCapacityPlanningTool } from "./capacity-planning.js";
import { createSystemHealthTool } from "./resource-usage.js";
import { createAlertThresholdSetTool } from "./alert-thresholds.js";

/**
 * Get all monitoring tools
 */
export function getMonitoringTools(adapter: PostgresAdapter): ToolDefinition[] {
  return [
    createDatabaseSizeTool(adapter),
    createTableSizesTool(adapter),
    createConnectionStatsTool(adapter),
    createServerVersionTool(adapter),
    createShowSettingsTool(adapter),
    createUptimeTool(adapter),
    createCapacityPlanningTool(adapter),
    createSystemHealthTool(adapter),
    createAlertThresholdSetTool(adapter),
  ];
}

// Re-export individual tool creators for direct imports
export {
  createDatabaseSizeTool,
  createTableSizesTool,
  createConnectionStatsTool,
  createServerVersionTool,
  createShowSettingsTool,
  createUptimeTool,
  createCapacityPlanningTool,
  createSystemHealthTool,
  createAlertThresholdSetTool,
};
