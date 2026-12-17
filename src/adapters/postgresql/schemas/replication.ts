/**
 * postgres-mcp - Replication Tool Schemas (`replication` group)
 *
 * Dual input/output Zod schemas for physical & logical replication, WAL, and slots.
 */

import { z } from "zod";
import { coerceNumber } from "../../../utils/query-helpers.js";
import { ErrorResponseFields } from "./error-response-fields.js";

// =============================================================================
// Input Schemas
// =============================================================================

export const ReplicationSlotsSchemaBase = z
  .object({
    slotType: z
      .enum(["physical", "logical"])
      .optional()
      .describe("Filter by slot type: physical or logical"),
    activeOnly: z
      .boolean()
      .optional()
      .describe("Return only active replication slots"),
    limit: z
      .number()
      .optional()
      .describe("Maximum number of slots to return (default: 50, max: 200)"),
  })
  .strict();

export const ReplicationSlotsSchema = z.preprocess(
  (val) => val ?? {},
  z
    .object({
      slotType: z.enum(["physical", "logical"]).optional(),
      activeOnly: z.boolean().optional(),
      limit: z.preprocess(coerceNumber, z.number().int().min(1).max(200).optional()),
    })
    .strict(),
);

export const ReplicationLagSchemaBase = z
  .object({
    applicationName: z
      .string()
      .max(63)
      .optional()
      .describe("Filter connected standbys by application_name"),
  })
  .strict();

export const ReplicationLagSchema = z.preprocess(
  (val) => val ?? {},
  ReplicationLagSchemaBase,
);

export const LogicalReplicationSchemaBase = z
  .object({
    includeTables: z
      .boolean()
      .optional()
      .describe("Include publication table mappings (default: true)"),
    limit: z
      .number()
      .optional()
      .describe("Maximum rows per section (default: 50, max: 200)"),
  })
  .strict();

export const LogicalReplicationSchema = z.preprocess(
  (val) => val ?? {},
  z
    .object({
      includeTables: z.boolean().optional(),
      limit: z.preprocess(coerceNumber, z.number().int().min(1).max(200).optional()),
    })
    .strict(),
);

// =============================================================================
// Output Schemas
// =============================================================================

export const ReplicationLagOutputSchema = z
  .object({
    role: z.string().optional().describe("Server role: primary or replica"),
    replicas: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Per-standby byte and duration lag measurements"),
    maxReplayLagBytes: z
      .number()
      .nullable()
      .optional()
      .describe("Maximum replay lag in bytes across standbys"),
    replayLagSeconds: z
      .number()
      .nullable()
      .optional()
      .describe("Replica replay lag in seconds"),
    receiveLsn: z.string().nullable().optional(),
    replayLsn: z.string().nullable().optional(),
  })
  .extend(ErrorResponseFields.shape);

export const ReplicationSlotsOutputSchema = z
  .object({
    slots: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Replication slots from pg_replication_slots"),
    count: z.number().optional(),
    activeCount: z.number().optional(),
    inactiveCount: z.number().optional(),
  })
  .extend(ErrorResponseFields.shape);

export const WalStatusOutputSchema = z
  .object({
    role: z.string().optional(),
    currentLsn: z.string().nullable().optional(),
    currentWalFile: z.string().nullable().optional(),
    walStats: z.record(z.string(), z.unknown()).nullable().optional(),
    archiverStats: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .extend(ErrorResponseFields.shape);

export const WalReceiverOutputSchema = z
  .object({
    inRecovery: z.boolean().optional(),
    configured: z.boolean().optional(),
    receiver: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .extend(ErrorResponseFields.shape);

export const LogicalReplicationOutputSchema = z
  .object({
    publications: z.array(z.record(z.string(), z.unknown())).optional(),
    publicationTables: z.array(z.record(z.string(), z.unknown())).optional(),
    subscriptions: z.array(z.record(z.string(), z.unknown())).optional(),
    subscriptionStats: z.array(z.record(z.string(), z.unknown())).optional(),
  })
  .extend(ErrorResponseFields.shape);
