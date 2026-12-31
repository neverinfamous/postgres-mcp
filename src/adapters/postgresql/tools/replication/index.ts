/**
 * PostgreSQL Replication Tools (`replication` group)
 *
 * Physical & logical replication status, lag, slots, WAL, and receiver diagnostics.
 * 7 tools total (all read-only).
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type { ToolDefinition } from "../../../../types/index.js";
import {
  createReplicationStatusTool,
  createRecoveryStatusTool,
  createReplicationLagTool,
} from "./status.js";
import {
  createReplicationSlotsTool,
  createWalStatusTool,
  createWalReceiverTool,
} from "./slots-and-wal.js";
import { createLogicalReplicationTool } from "./logical.js";

export function getReplicationTools(adapter: PostgresAdapter): ToolDefinition[] {
  return [
    createReplicationStatusTool(adapter),
    createRecoveryStatusTool(adapter),
    createReplicationLagTool(adapter),
    createReplicationSlotsTool(adapter),
    createWalStatusTool(adapter),
    createWalReceiverTool(adapter),
    createLogicalReplicationTool(adapter),
  ];
}

export {
  createReplicationStatusTool,
  createRecoveryStatusTool,
  createReplicationLagTool,
  createReplicationSlotsTool,
  createWalStatusTool,
  createWalReceiverTool,
  createLogicalReplicationTool,
};
