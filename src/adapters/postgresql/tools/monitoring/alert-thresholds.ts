/**
 * PostgreSQL Monitoring — Alert Thresholds
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  type ToolDefinition,
  type RequestContext,
  ValidationError,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";

import { getToolIcons } from "../../../../utils/icons.js";
import {
  AlertThresholdSetSchemaBase,
  AlertThresholdSetSchema,
  AlertThresholdOutputSchema,
} from "../../schemas/index.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";

interface AlertThresholdDef {
  warning: string;
  critical: string;
  description: string;
}

const DEFAULT_THRESHOLDS: Record<string, AlertThresholdDef> = {
  connection_usage: {
    warning: "70%",
    critical: "90%",
    description: "Percentage of max_connections in use",
  },
  cache_hit_ratio: {
    warning: "< 95%",
    critical: "< 80%",
    description: "Buffer cache hit ratio - lower is worse",
  },
  replication_lag: {
    warning: "> 1 minute",
    critical: "> 5 minutes",
    description: "Replication lag from primary to replica",
  },
  dead_tuples: {
    warning: "> 10% of live tuples",
    critical: "> 25% of live tuples",
    description: "Dead tuples indicating need for VACUUM",
  },
  long_running_queries: {
    warning: "> 5 minutes",
    critical: "> 30 minutes",
    description: "Queries running longer than threshold",
  },
  lock_wait_time: {
    warning: "> 30 seconds",
    critical: "> 5 minutes",
    description: "Time spent waiting for locks",
  },
};

const THRESHOLD_PERCENT_RE = /^\s*(?:[<>]=?\s*)?(\d+(?:\.\d+)?)\s*%\s*$/;

function validateThresholdPercent(val: string | undefined): void {
  if (val?.trim() === "") {
    throw new ValidationError(`Threshold percentage cannot be empty`);
  }
  if (val?.includes("%")) {
    const match = THRESHOLD_PERCENT_RE.exec(val);
    if (!match?.[1]) {
      throw new ValidationError(
        `Invalid threshold percentage format, got ${val}`,
      );
    }
    const num = Number(match[1]);
    if (!Number.isFinite(num) || num < 0 || num > 100) {
      throw new ValidationError(
        `Threshold percentage must be between 0% and 100%, got ${val}`,
      );
    }
  }
}

function handleAlertThresholdSet(params: unknown): Record<string, unknown> {
  const parsed = AlertThresholdSetSchema.parse(params ?? {});
  const validMetrics = Object.keys(DEFAULT_THRESHOLDS);

  if (parsed.metric && !validMetrics.includes(parsed.metric)) {
    throw new ValidationError(
      `Invalid metric "${parsed.metric}". Valid metrics: ${validMetrics.join(", ")}`,
    );
  }

  validateThresholdPercent(parsed.warningThreshold);
  validateThresholdPercent(parsed.criticalThreshold);

  if (parsed.warningThreshold || parsed.criticalThreshold) {
    return {
      success: true,
      metric: parsed.metric,
      threshold: {
        warning: parsed.warningThreshold ?? "default",
        critical: parsed.criticalThreshold ?? "default",
        description: `Custom threshold configured for ${parsed.metric ?? "all metrics"}`,
      },
    };
  }

  if (parsed.metric && DEFAULT_THRESHOLDS[parsed.metric]) {
    return {
      success: true,
      metric: parsed.metric,
      threshold: DEFAULT_THRESHOLDS[parsed.metric],
    };
  }

  return {
    success: true,
    thresholds: DEFAULT_THRESHOLDS,
    note: "These are recommended starting thresholds. Adjust based on your specific workload and requirements.",
  };
}

export function createAlertThresholdSetTool(
  _adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_alert_threshold_set",
    description:
      "Get recommended alert thresholds for monitoring key database metrics. Note: This is informational only - returns suggested warning/critical thresholds for external monitoring tools. Does not configure alerts in PostgreSQL itself.",
    group: "monitoring",
    inputSchema: AlertThresholdSetSchemaBase,
    outputSchema: AlertThresholdOutputSchema,
    annotations: readOnly("Get Alert Thresholds"),
    icons: getToolIcons("monitoring", readOnly("Get Alert Thresholds")),
    handler: (params: unknown, _context: RequestContext) => {
      try {
        return Promise.resolve(handleAlertThresholdSet(params));
      } catch (error: unknown) {
        return Promise.resolve(
          formatHandlerErrorResponse(error, { tool: "pg_alert_threshold_set" }),
        );
      }
    },
  };
}
