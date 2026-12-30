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
import { getToolIcons } from "../../../../utils/icons.js";
import { asNumber, asString } from "../../../../utils/type-guards.js";
import { ValidationError } from "../../../../types/index.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  createResponseFenceNonce,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import { fenceMetadataQualifiedIdentifier } from "../../metadata-fencing.js";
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

interface BatchedPartitionMeta {
  exists: boolean;
  partitionCount: number;
  defaultSchema: string | null;
  defaultTable: string | null;
  defaultLiveTuples: number;
}

async function fetchBatchedPartitionMeta(
  adapter: PostgresAdapter,
  parentTables: readonly string[],
): Promise<Map<string, BatchedPartitionMeta>> {
  const map = new Map<string, BatchedPartitionMeta>();
  if (parentTables.length === 0) return map;
  const res = await adapter.executeQuery(
    `SELECT
       p.parent_table,
       (to_regclass(p.parent_table) IS NOT NULL) AS exists,
       COALESCE((
         SELECT COUNT(*)::int FROM pg_inherits
         WHERE inhparent = to_regclass(p.parent_table)
       ), 0) AS partition_count,
       def.default_schema,
       def.default_partition,
       COALESCE(def.default_live_tuples, 0) AS default_live_tuples
     FROM unnest($1::text[]) AS p(parent_table)
     LEFT JOIN LATERAL (
       SELECT sub.default_schema, sub.default_partition, sub.default_live_tuples
       FROM (
         SELECT pn.nspname AS default_schema,
                c.relname AS default_partition,
                pg_stat_get_live_tuples(c.oid) AS default_live_tuples,
                (c.relpartbound IS NOT NULL AND pg_get_expr(c.relpartbound, c.oid) = 'DEFAULT') AS is_default_bound
         FROM pg_inherits i
         JOIN pg_class c ON c.oid = i.inhrelid
         JOIN pg_namespace pn ON pn.oid = c.relnamespace
         WHERE i.inhparent = to_regclass(p.parent_table)
       ) sub
       WHERE sub.is_default_bound OR sub.default_partition LIKE '%\\_default' ESCAPE '\\'
       ORDER BY sub.is_default_bound DESC
       LIMIT 1
     ) def ON TRUE`,
    [parentTables],
  );
  for (const row of res.rows ?? []) {
    const parent = asString(row["parent_table"]);
    map.set(parent, {
      exists: Boolean(row["exists"]),
      partitionCount: Number(row["partition_count"] ?? 0),
      defaultSchema:
        typeof row["default_schema"] === "string"
          ? row["default_schema"]
          : null,
      defaultTable:
        typeof row["default_partition"] === "string"
          ? row["default_partition"]
          : null,
      defaultLiveTuples: Number(row["default_live_tuples"] ?? 0),
    });
  }
  return map;
}

function buildPartitionHealthFromMeta(
  config: Record<string, unknown>,
  meta: BatchedPartitionMeta | undefined,
  nonce: string,
): PartitionHealthCheck {
  const rawParentTable = asString(config["parent_table"]);
  const parentTable = fenceMetadataQualifiedIdentifier(rawParentTable, nonce);
  if (meta?.exists !== true) {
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

  const issues: string[] = [];
  const warnings: string[] = [];
  const recommendations: string[] = [];
  const premake = asNumber(config["premake"], 4);

  if (meta.partitionCount < premake) {
    warnings.push(
      `Only ${String(meta.partitionCount)} partitions exist, premake is set to ${String(premake)}`,
    );
    recommendations.push(
      "Run pg_partman_run_maintenance to create premake partitions",
    );
  }

  const hasDefaultPartition =
    meta.defaultSchema !== null && meta.defaultTable !== null;
  // [INTENT]: Uses batched pg_stat_get_live_tuples estimate from fetchBatchedPartitionMeta to avoid N+1 per-partition queries (matching resources/partman.ts).
  const hasDataInDefault = hasDefaultPartition && meta.defaultLiveTuples > 0;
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
    partitionCount: meta.partitionCount,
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
}> {
  const effectiveRawLimit = rawLimit ?? DEFAULT_PARTMAN_LIMIT;
  if (
    !Number.isSafeInteger(effectiveRawLimit) ||
    effectiveRawLimit < 1 ||
    effectiveRawLimit > 10_000
  ) {
    throw new ValidationError("limit must be an integer between 1 and 10000");
  }
  const limit = effectiveRawLimit;

  const queryParams: unknown[] = [];
  let configSql = `
    SELECT parent_table, premake, automatic_maintenance,
           COUNT(*) OVER () AS _total_count
    FROM ${partmanSchema}.part_config
  `;
  if (parentTable !== undefined) {
    configSql += " WHERE parent_table = $1";
    queryParams.push(parentTable);
  }
  configSql += ` ORDER BY parent_table LIMIT ${String(limit)}`;

  const configResult = await adapter.executeQuery(configSql, queryParams);
  const rawRows = configResult.rows ?? [];
  const totalCount =
    rawRows.length > 0
      ? Number(rawRows[0]?.["_total_count"] ?? rawRows.length)
      : 0;
  const configs = rawRows.map(({ _total_count, ...rest }) => rest);
  return {
    configs,
    totalCount,
    limit,
  };
}

function evaluatePartitionHealthBatched(
  configs: readonly Record<string, unknown>[],
  metaMap: Map<string, BatchedPartitionMeta>,
  nonce: string,
): PartitionHealthCheck[] {
  return configs.map((config) =>
    buildPartitionHealthFromMeta(
      config,
      metaMap.get(asString(config["parent_table"])),
      nonce,
    ),
  );
}

async function handleAnalyzeHealth(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  const parsed = PartmanAnalyzeHealthSchema.parse(params);
  const partmanSchema = await getPartmanSchema(adapter);
  const { configs, totalCount, limit } = await fetchHealthConfigs(
    adapter,
    partmanSchema,
    parsed.parentTable,
    parsed.limit,
  );

  if (parsed.parentTable !== undefined) {
    if (!(await checkTableExists(adapter, parsed.parentTable))) {
      return {
        success: false,
        error: `Table '${sanitizeLogText(parsed.parentTable)}' does not exist.`,
        code: "TABLE_NOT_FOUND",
        category: "resource",
        suggestion:
          "Check that you specified the correct schema and table name.",
        recoverable: false,
      };
    }
    if (configs.length === 0) {
      return {
        success: false,
        error: `No pg_partman configuration found for table '${sanitizeLogText(parsed.parentTable)}'.`,
        code: "VALIDATION_ERROR",
        category: "validation",
        suggestion:
          "Use pg_partman_show_config to list configured partition sets, or pg_partman_create_parent to configure partitioning for this table.",
        recoverable: false,
      };
    }
  }

  const parentTables = configs.map((c) => asString(c["parent_table"]));
  const metaMap = await fetchBatchedPartitionMeta(adapter, parentTables);
  const nonce = createResponseFenceNonce();
  const healthChecks = evaluatePartitionHealthBatched(configs, metaMap, nonce);
  const totalIssues = healthChecks.reduce((sum, h) => sum + h.issues.length, 0);
  const totalWarnings = healthChecks.reduce(
    (sum, h) => sum + h.warnings.length,
    0,
  );
  const truncated = totalCount > limit;

  return {
    success: true,
    partitionSets: healthChecks,
    truncated,
    totalCount,
    summary: {
      totalPartitionSets: truncated ? totalCount : healthChecks.length,
      analyzedPartitionSets: healthChecks.length,
      totalIssues,
      totalWarnings,
      overallHealth:
        totalIssues === 0
          ? totalWarnings === 0
            ? truncated
              ? "partial"
              : "healthy"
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
Checks for orphaned configurations, missing premake partitions, data in default partitions,
and disabled automatic maintenance.`,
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
