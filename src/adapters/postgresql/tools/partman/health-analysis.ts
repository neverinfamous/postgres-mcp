/**
 * PostgreSQL pg_partman Extension Tools - Health Analysis
 *
 * Analyzes partition health and provides recommendations.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { runSequential } from "../../../../utils/async-helpers.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { asNumber, asString } from "../../../../utils/type-guards.js";
import { ValidationError } from "../../../../types/index.js";
import { quoteCatalogIdentifier } from "../../../../utils/identifiers.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  PartmanAnalyzeHealthOutputSchema,
  PartmanAnalyzeHealthSchemaBase,
  PartmanAnalyzeHealthSchema,
} from "../../schemas/index.js";
import {
  getPartmanSchema,
  DEFAULT_PARTMAN_LIMIT,
  checkTableExists,
} from "./helpers.js";

interface PartitionHealthCheck {
  parentTable: string;
  issues: string[];
  warnings: string[];
  recommendations: string[];
  partitionCount: number;
  hasDefaultPartition: boolean;
  hasDataInDefault: boolean;
}

async function checkDefaultPartitionData(
  adapter: PostgresAdapter,
  parentTable: string,
): Promise<{ hasDefaultPartition: boolean; hasDataInDefault: boolean }> {
  const defaultCheckResult = await adapter.executeQuery(
    `
      SELECT c.relname as default_partition, pn.nspname as default_schema
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      JOIN pg_class p ON p.oid = i.inhparent
      JOIN pg_namespace pn ON pn.oid = p.relnamespace
      WHERE (pn.nspname || '.' || p.relname) = $1
        AND c.relname LIKE '%_default'
    `,
    [parentTable],
  );

  const hasDefaultPartition = (defaultCheckResult.rows?.length ?? 0) > 0;
  let hasDataInDefault = false;

  if (hasDefaultPartition) {
    const defSchema = asString(
      defaultCheckResult.rows?.[0]?.["default_schema"],
    );
    const defTable = asString(
      defaultCheckResult.rows?.[0]?.["default_partition"],
    );
    try {
      const countResult = await adapter.executeQuery(
        `SELECT COUNT(*) as count FROM (SELECT 1 FROM ${quoteCatalogIdentifier(defSchema)}.${quoteCatalogIdentifier(defTable)} LIMIT 1) t`,
      );
      hasDataInDefault = Number(countResult.rows?.[0]?.["count"] ?? 0) > 0;
    } catch {
      // Default partition might not be accessible
    }
  }

  return { hasDefaultPartition, hasDataInDefault };
}

async function analyzeSinglePartitionSet(
  adapter: PostgresAdapter,
  partmanSchema: string,
  config: Record<string, unknown>,
): Promise<PartitionHealthCheck> {
  const parentTable = asString(config["parent_table"]);
  if (!(await checkTableExists(adapter, parentTable))) {
    return {
      parentTable,
      issues: ["Orphaned configuration - parent table no longer exists"],
      warnings: [],
      recommendations: [
        "Remove orphaned config from part_config table or recreate the table",
      ],
      partitionCount: 0,
      hasDefaultPartition: false,
      hasDataInDefault: false,
    };
  }

  let partitionCount: number;
  try {
    const partCountResult = await adapter.executeQuery(
      `SELECT COUNT(*) as count FROM ${partmanSchema}.show_partitions(p_parent_table := $1)`,
      [parentTable],
    );
    partitionCount = Number(partCountResult.rows?.[0]?.["count"] ?? 0);
  } catch (e: unknown) {
    const errorMsg = e instanceof Error ? e.message : "Unknown error";
    return {
      parentTable,
      issues: [`Failed to query partitions: ${errorMsg}`],
      warnings: [],
      recommendations: [
        "Check that the table exists and is partitioned",
        "Verify pg_partman configuration with pg_partman_show_config",
        "If table was dropped, remove orphaned config from part_config",
      ],
      partitionCount: 0,
      hasDefaultPartition: false,
      hasDataInDefault: false,
    };
  }

  const issues: string[] = [];
  const warnings: string[] = [];
  const recommendations: string[] = [];
  const premake = asNumber(config["premake"], 4);

  if (partitionCount < premake) {
    warnings.push(
      `Only ${String(partitionCount)} partitions exist, premake is set to ${String(premake)}`,
    );
    recommendations.push(
      "Run pg_partman_run_maintenance to create premake partitions",
    );
  }

  const { hasDefaultPartition, hasDataInDefault } =
    await checkDefaultPartitionData(adapter, parentTable);
  if (hasDataInDefault) {
    issues.push("Data found in default partition");
    recommendations.push(
      "Run pg_partman_partition_data to move data to child partitions",
    );
  }

  if (asString(config["automatic_maintenance"]) !== "on") {
    warnings.push("Automatic maintenance is not enabled");
    recommendations.push(
      "Schedule regular maintenance with pg_cron or enable automatic_maintenance",
    );
  }

  return {
    parentTable,
    issues,
    warnings,
    recommendations,
    partitionCount,
    hasDefaultPartition,
    hasDataInDefault,
  };
}

async function fetchHealthConfigs(
  adapter: PostgresAdapter,
  partmanSchema: string,
  parentTable: string | undefined,
  rawLimit: number | undefined,
): Promise<{
  configs: Record<string, unknown>[];
  totalCount: number;
  limit: number;
  applyLimit: boolean;
}> {
  const countParams: unknown[] = [];
  let countSql = `SELECT COUNT(*) as total FROM ${partmanSchema}.part_config`;
  if (parentTable !== undefined) {
    countSql += " WHERE parent_table = $1";
    countParams.push(parentTable);
  }
  const countResult = await adapter.executeQuery(countSql, countParams);
  const totalCount = Number(countResult.rows?.[0]?.["total"] ?? 0);

  const effectiveRawLimit = rawLimit ?? DEFAULT_PARTMAN_LIMIT;
  if (!Number.isInteger(effectiveRawLimit) || effectiveRawLimit < 0) {
    throw new ValidationError("limit must be a non-negative integer");
  }
  const limit = effectiveRawLimit;
  const applyLimit = limit > 0;

  const queryParams: unknown[] = [];
  let configSql = `
    SELECT parent_table, control, partition_interval, premake,
           retention, retention_keep_table, automatic_maintenance, template_table
    FROM ${partmanSchema}.part_config
  `;
  if (parentTable !== undefined) {
    configSql += " WHERE parent_table = $1";
    queryParams.push(parentTable);
  }
  configSql += " ORDER BY parent_table";
  if (applyLimit) {
    configSql += ` LIMIT ${String(limit)}`;
  }

  const configResult = await adapter.executeQuery(configSql, queryParams);
  return {
    configs: configResult.rows ?? [],
    totalCount,
    limit,
    applyLimit,
  };
}

async function handleAnalyzeHealth(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  const parsed = PartmanAnalyzeHealthSchema.parse(params);
  const partmanSchema = await getPartmanSchema(adapter);
  const { configs, totalCount, limit, applyLimit } = await fetchHealthConfigs(
    adapter,
    partmanSchema,
    parsed.parentTable,
    parsed.limit,
  );

  if (parsed.parentTable !== undefined) {
    if (!(await checkTableExists(adapter, parsed.parentTable))) {
      return {
        success: false,
        error: `Table '${parsed.parentTable}' does not exist.`,
        code: "TABLE_NOT_FOUND",
        category: "validation",
        suggestion:
          "Check that you specified the correct schema and table name.",
      };
    }
    if (configs.length === 0) {
      return {
        success: false,
        error: `No pg_partman configuration found for table '${parsed.parentTable}'.`,
        code: "VALIDATION_ERROR",
        category: "validation",
        suggestion:
          "Use pg_partman_show_config to list configured partition sets, or pg_partman_create_parent to configure partitioning for this table.",
      };
    }
  }

  const healthChecks = await runSequential(configs, (config) =>
    analyzeSinglePartitionSet(adapter, partmanSchema, config),
  );
  const totalIssues = healthChecks.reduce((sum, h) => sum + h.issues.length, 0);
  const totalWarnings = healthChecks.reduce(
    (sum, h) => sum + h.warnings.length,
    0,
  );
  const truncated = applyLimit && totalCount > limit;

  return {
    success: true,
    partitionSets: healthChecks,
    truncated,
    totalCount,
    summary: {
      totalPartitionSets: truncated ? totalCount : healthChecks.length,
      totalIssues,
      totalWarnings,
      overallHealth:
        totalIssues === 0
          ? totalWarnings === 0
            ? "healthy"
            : "warnings"
          : "issues_found",
    },
  };
}

/**
 * Analyze partition health and provide recommendations
 */
export function createPartmanAnalyzeHealthTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_partman_analyze_partition_health",
    description: `Analyze the health of partition sets managed by pg_partman.
Checks for issues like data in default partitions, missing premake partitions,
stale maintenance, and retention configuration.`,
    group: "partman",
    inputSchema: PartmanAnalyzeHealthSchemaBase,
    outputSchema: PartmanAnalyzeHealthOutputSchema,
    annotations: readOnly("Analyze Partition Health"),
    icons: getToolIcons("partman", readOnly("Analyze Partition Health")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleAnalyzeHealth(adapter, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_partman_analyze_partition_health",
        });
      }
    },
  };
}
