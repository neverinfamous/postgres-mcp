/**
 * postgres-mcp - Patroni HA REST API Schemas (`patroni` group)
 *
 * Dual input/output Zod schemas for Patroni status, health, and cluster control.
 */

import { z } from "zod";
import { ErrorResponseFields } from "./error-response-fields.js";

const MEMBER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

// =============================================================================
// Input Schemas
// =============================================================================

export const PatroniNodeSelectSchemaBase = z.object({
  memberIndex: z
    .number()
    .optional()
    .describe("Optional zero-based index into operator-configured PATRONI_URLS (default: 0)"),
});

export const PatroniNodeSelectSchema = z.preprocess(
  (val) => val ?? {},
  z
    .object({
      memberIndex: z.number().int().min(0).max(63).optional(),
    })
    .strict(),
);

export const PatroniHealthSchemaBase = z.object({
  check: z
    .string()
    .optional()
    .describe("Patroni health endpoint to query: health, primary, replica, readiness, or liveness (default: health)"),
  memberIndex: z
    .number()
    .optional()
    .describe("Optional zero-based index into operator-configured PATRONI_URLS (default: 0)"),
});

export const PatroniHealthSchema = z.preprocess(
  (val) => val ?? {},
  z
    .object({
      check: z
        .enum(["health", "primary", "replica", "readiness", "liveness"])
        .optional(),
      memberIndex: z.number().int().min(0).max(63).optional(),
    })
    .strict(),
);

export const PatroniSwitchoverSchemaBase = z.object({
  leader: z.string().optional().describe("Current cluster leader member name"),
  candidate: z
    .string()
    .optional()
    .describe("Optional target replica member name to promote"),
  scheduledAt: z
    .string()
    .optional()
    .describe("Optional ISO-8601 timestamp to schedule switchover"),
  memberIndex: z.number().optional(),
});

export const PatroniSwitchoverSchema = z
  .object({
    leader: z.string().regex(MEMBER_NAME_RE, "Invalid leader member name"),
    candidate: z
      .string()
      .regex(MEMBER_NAME_RE, "Invalid candidate member name")
      .optional(),
    scheduledAt: z
      .string()
      .regex(ISO_TIMESTAMP_RE, "scheduledAt must be an ISO-8601 timestamp with timezone")
      .optional(),
    memberIndex: z.number().int().min(0).max(63).optional(),
  })
  .strict();

export const PatroniFailoverSchemaBase = z.object({
  candidate: z
    .string()
    .optional()
    .describe("Target replica member name for emergency failover"),
  confirm: z
    .boolean()
    .optional()
    .describe("Must be set to true to confirm emergency failover"),
  memberIndex: z.number().optional(),
});

export const PatroniFailoverSchema = z
  .object({
    candidate: z.string().regex(MEMBER_NAME_RE, "Invalid candidate member name"),
    confirm: z.boolean(),
    memberIndex: z.number().int().min(0).max(63).optional(),
  })
  .strict()
  .refine((data) => data.confirm, {
    error: "Emergency failover requires confirm: true",
    path: ["confirm"],
  });

export const PatroniReinitializeSchemaBase = z.object({
  force: z
    .boolean()
    .optional()
    .describe("Force reinitialization even if node is running (default: false)"),
  confirm: z
    .boolean()
    .optional()
    .describe("Must be set to true to confirm destructive replica reinitialization"),
  memberIndex: z.number().optional(),
});

export const PatroniReinitializeSchema = z
  .object({
    force: z.boolean().optional(),
    confirm: z.boolean(),
    memberIndex: z.number().int().min(0).max(63).optional(),
  })
  .strict()
  .refine((data) => data.confirm, {
    error: "Replica reinitialization requires confirm: true",
    path: ["confirm"],
  });

// =============================================================================
// Output Schemas
// =============================================================================

export const PatroniStatusOutputSchema = z
  .object({
    statusCode: z.number().optional(),
    node: z.record(z.string(), z.unknown()).optional(),
  })
  .extend(ErrorResponseFields.shape);

export const PatroniClusterOutputSchema = z
  .object({
    members: z.array(z.record(z.string(), z.unknown())).optional(),
    count: z.number().optional(),
    leader: z.string().nullable().optional(),
    scope: z.string().nullable().optional(),
  })
  .extend(ErrorResponseFields.shape);

export const PatroniHealthOutputSchema = z
  .object({
    check: z.string().optional(),
    healthy: z.boolean().optional(),
    statusCode: z.number().optional(),
    details: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .extend(ErrorResponseFields.shape);

export const PatroniConfigOutputSchema = z
  .object({
    config: z.record(z.string(), z.unknown()).optional(),
  })
  .extend(ErrorResponseFields.shape);

export const PatroniHistoryOutputSchema = z
  .object({
    history: z.array(z.unknown()).optional(),
    count: z.number().optional(),
  })
  .extend(ErrorResponseFields.shape);

export const PatroniActionOutputSchema = z
  .object({
    action: z.string().optional(),
    statusCode: z.number().optional(),
    message: z.string().optional(),
    result: z.unknown().optional(),
  })
  .extend(ErrorResponseFields.shape);
