/**
 * pg_partman Status Resource
 *
 * Provides pg_partman partition set status, configuration, and health.
 */

import type { PostgresAdapter } from "../postgres-adapter.js";
import type { ResourceDefinition } from "../../../types/index.js";
import { LOW_PRIORITY } from "../../../utils/resource-annotations.js";
import { stringifyWithTokenEstimate } from "../../../utils/tokens.js";
import { toStr } from "../../../utils/query-helpers.js";
import { quoteCatalogIdentifier } from "../../../utils/identifiers.js";
import {
  MAX_ERROR_SCAN_CHARS,
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactPgSqlLiterals,
  sanitizeLogText,
} from "../../../utils/log-sanitizer.js";
import { logger } from "../../../utils/logger.js";
import { getPgSqlState } from "../tools/core/error-helpers.js";
import {
  fenceMetadataComment,
  fenceMetadataIdentifier,
  fenceMetadataQualifiedIdentifier,
} from "../metadata-fencing.js";

interface PartitionConfig {
  parent_table: string;
  control: string;
  partition_interval: string;
  retention: string | null;
  premake: number;
  datetime_string: string | null;
}

interface PartitionInfo {
  parent_table: string;
  partition_count: number;
  total_size: string;
  has_default: boolean;
  default_rows: number;
}

interface PartmanResourceData {
  extensionInstalled: boolean;
  extensionVersion: string | null;
  partitionSets: PartitionConfig[];
  partitionSetCount: number;
  partitionInfo: PartitionInfo[];
  healthIssues: {
    table: string;
    issue: string;
    severity: "warning" | "critical";
  }[];
  maintenanceScheduled: boolean;
  maintenanceJobCount: number;
  maintenanceMethod?: "pg_cron" | "external_or_none" | "unknown";
  truncated: boolean;
  recommendations: string[];
  error?: string;
}

function createEmptyPartmanData(): PartmanResourceData {
  return {
    extensionInstalled: false,
    extensionVersion: null,
    partitionSets: [],
    partitionSetCount: 0,
    partitionInfo: [],
    healthIssues: [],
    maintenanceScheduled: false,
    maintenanceJobCount: 0,
    truncated: false,
    recommendations: [],
  };
}

async function fetchPartitionConfigs(
  adapter: PostgresAdapter,
  partmanSchema: string,
): Promise<{ partitionSets: PartitionConfig[]; truncated: boolean }> {
  const quotedSchema = quoteCatalogIdentifier(partmanSchema);
  const configResult = await adapter.executeQuery(
    `SELECT parent_table, control, partition_interval::text,
            retention::text, premake, datetime_string
     FROM ${quotedSchema}.part_config
     ORDER BY parent_table
     LIMIT 201`,
  );
  const rawRows = configResult.rows ?? [];
  const truncated = rawRows.length > 200;
  const partitionSets = rawRows.slice(0, 200).map((row) => ({
    parent_table: toStr(row["parent_table"]),
    control: toStr(row["control"]),
    partition_interval: toStr(row["partition_interval"]),
    retention: typeof row["retention"] === "string" ? row["retention"] : null,
    premake: Number(row["premake"] ?? 0),
    datetime_string:
      typeof row["datetime_string"] === "string"
        ? row["datetime_string"]
        : null,
  }));
  return { partitionSets, truncated };
}

async function collectAllPartitionSetInfo(
  adapter: PostgresAdapter,
  partitionSets: readonly PartitionConfig[],
  result: PartmanResourceData,
): Promise<void> {
  if (partitionSets.length === 0) return;
  const parentTables = partitionSets.map((c) => c.parent_table);
  try {
    const infoResult = await adapter.executeQuery(
      `SELECT
         p.parent_table,
         COALESCE(inh.partition_count, 0) as partition_count,
         inh.total_size,
         (pt.partdefid IS NOT NULL AND pt.partdefid != 0) as has_default,
         COALESCE((
           SELECT n_live_tup FROM pg_stat_user_tables
           WHERE relid = pt.partdefid AND pt.partdefid != 0
         ), 0) as default_rows
       FROM (
         SELECT parent_table, to_regclass(parent_table) as parent_oid
         FROM unnest($1::text[]) AS t(parent_table)
       ) p
       LEFT JOIN pg_partitioned_table pt ON pt.partrelid = p.parent_oid
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int as partition_count,
                pg_size_pretty(SUM(pg_total_relation_size(inhrelid))) as total_size
         FROM pg_inherits
         WHERE inhparent = p.parent_oid
       ) inh ON TRUE`,
      [parentTables],
    );
    const infoByParent = new Map<string, Record<string, unknown>>();
    for (const row of infoResult.rows ?? []) {
      infoByParent.set(toStr(row["parent_table"]), row);
    }
    for (const config of partitionSets) {
      const row = infoByParent.get(config.parent_table);
      if (!row) continue;
      const partitionCount = Number(row["partition_count"] ?? 0);
      const totalSizeVal = row["total_size"];
      const totalSize =
        typeof totalSizeVal === "string" ? totalSizeVal : "0 bytes";
      const hasDefault = Boolean(row["has_default"]);
      const defaultRows = Number(row["default_rows"] ?? 0);
      result.partitionInfo.push({
        parent_table: config.parent_table,
        partition_count: partitionCount,
        total_size: totalSize,
        has_default: hasDefault,
        default_rows: defaultRows,
      });
      if (defaultRows > 0) {
        result.healthIssues.push({
          table: config.parent_table,
          issue: `Default partition contains ${String(defaultRows)} rows. Use pg_partman_partition_data to move to child partitions.`,
          severity: defaultRows > 10000 ? "critical" : "warning",
        });
      }
      if (config.retention === null && partitionCount > 12) {
        result.recommendations.push(
          `${config.parent_table}: No retention policy configured (${String(partitionCount)} partitions). Consider pg_partman_set_retention for cleanup, or ignore if unlimited retention is intended.`,
        );
      }
    }
  } catch (error: unknown) {
    const rawError = (error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_SCAN_CHARS);
    logger.warn("Failed to collect pg_partman partition set details", {
      module: "RESOURCES" as const,
      error: sanitizeLogText(redactPgSqlLiterals(rawError)).slice(0, 1024),
    });
    result.recommendations.push(
      "Unable to collect per-table partition sizes and default-partition row counts; verify pg_stat_user_tables and relation privileges.",
    );
  }
}

async function checkMaintenanceScheduling(
  adapter: PostgresAdapter,
  result: PartmanResourceData,
): Promise<void> {
  try {
    const cronCheck = await adapter.executeQuery(
      `SELECT COUNT(*)::int as count FROM cron.job
       WHERE database = current_database()
         AND (command ILIKE '%partman%'
           OR command ILIKE '%run_maintenance%'
           OR command ILIKE '%partition%maintenance%')`,
    );

    const cronCount = Number(cronCheck.rows?.[0]?.["count"] ?? 0);
    result.maintenanceScheduled = cronCount > 0;
    result.maintenanceJobCount = cronCount;
    result.maintenanceMethod = cronCount > 0 ? "pg_cron" : "unknown";

    if (cronCount === 0 && result.partitionSetCount > 0) {
      result.recommendations.push(
        "No pg_cron job found for partition maintenance. Setup options:",
        "Option 1 - pg_cron (recommended): SELECT cron.schedule('partman-maintenance', '*/30 * * * *', $$CALL partman.run_maintenance_proc()$$);",
        'Option 2 - External: Add to system cron: */30 * * * * psql -c "CALL partman.run_maintenance_proc()"',
        "Run frequency: Every 30 minutes is typical. Adjust based on partition interval (faster intervals need more frequent runs).",
      );
    }
  } catch (err: unknown) {
    const state = getPgSqlState(err);
    // [INVARIANT]: 42P01/3F000 indicate pg_cron is absent (external_or_none); other SQLSTATEs (e.g., 42501) fail closed to "unknown".
    if (state !== "42P01" && state !== "3F000") {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn("pg_partman cron.job lookup failed", {
        error: sanitizeLogText(redactPgSqlLiterals(msg.slice(0, MAX_ERROR_SCAN_CHARS))).slice(0, 1024),
      });
      result.maintenanceMethod = "unknown";
      if (result.partitionSetCount > 0) {
        result.recommendations.push(
          "Unable to verify pg_cron maintenance jobs due to a lookup error; check privileges on cron.job.",
        );
      }
      return;
    }
    result.maintenanceMethod = "external_or_none";
    if (result.partitionSetCount > 0) {
      result.recommendations.push(
        "pg_cron not detected. Use external scheduling for maintenance:",
        'System cron example: */30 * * * * psql -d your_database -c "CALL partman.run_maintenance_proc()"',
        "Windows Task Scheduler: Run psql command every 30 minutes",
        "Alternatively, install pg_cron: shared_preload_libraries = 'pg_cron' in postgresql.conf then restart",
      );
    }
  }
}

function fencePartmanResult(
  result: PartmanResourceData,
  nonce: string,
): PartmanResourceData {
  return {
    ...result,
    extensionVersion:
      result.extensionVersion !== null
        ? fenceMetadataComment(result.extensionVersion, nonce)
        : null,
    partitionSets: result.partitionSets.map((ps) => ({
      ...ps,
      parent_table: fenceMetadataQualifiedIdentifier(ps.parent_table, nonce),
      control: fenceMetadataIdentifier(ps.control, nonce),
      partition_interval: fenceMetadataComment(ps.partition_interval, nonce),
      retention:
        ps.retention !== null ? fenceMetadataComment(ps.retention, nonce) : null,
      datetime_string:
        ps.datetime_string !== null
          ? fenceMetadataComment(ps.datetime_string, nonce)
          : null,
    })),
    partitionInfo: result.partitionInfo.map((pi) => ({
      ...pi,
      parent_table: fenceMetadataQualifiedIdentifier(pi.parent_table, nonce),
    })),
    healthIssues: result.healthIssues.map((h) => ({
      ...h,
      table: fenceMetadataQualifiedIdentifier(h.table, nonce),
      issue: fenceMetadataComment(h.issue, nonce),
    })),
    recommendations: result.recommendations.map((r) =>
      fenceMetadataComment(r, nonce),
    ),
    ...(result.error !== undefined
      ? { error: fenceUntrustedContent(result.error, 4096, nonce) }
      : {}),
  };
}

// [INVARIANT]: Mutates `result` in place, enforces the 200-partition-set truncation boundary, and captures errors into sanitized `result.error` + `recommendations` without throwing.
async function populatePartmanData(
  adapter: PostgresAdapter,
  partmanSchema: string,
  result: PartmanResourceData,
): Promise<void> {
  try {
    const fetchedConfigs = await fetchPartitionConfigs(adapter, partmanSchema);
    result.partitionSets = fetchedConfigs.partitionSets;
    result.partitionSetCount = result.partitionSets.length;
    result.truncated = fetchedConfigs.truncated;
    if (fetchedConfigs.truncated) {
      result.recommendations.push(
        "Partition set analysis stopped at 200 partition sets (additional partition sets were not inspected).",
      );
    }
    const settled = await Promise.allSettled([
      collectAllPartitionSetInfo(adapter, result.partitionSets, result),
      checkMaintenanceScheduling(adapter, result),
    ]);
    for (const outcome of settled) {
      if (outcome.status === "rejected") {
        const reason = (
          outcome.reason instanceof Error
            ? outcome.reason.message
            : String(outcome.reason)
        ).slice(0, MAX_ERROR_SCAN_CHARS);
        logger.warn("pg_partman resource sub-task rejected unexpectedly", {
          error: sanitizeLogText(redactPgSqlLiterals(reason)).slice(0, 1024),
        });
      }
    }

    if (result.partitionSetCount === 0) {
      result.recommendations.push(
        "No partition sets configured. Use pg_partman_create_parent to create managed partitions.",
      );
    }
  } catch (err: unknown) {
    const message = (err instanceof Error ? err.message : String(err)).slice(
      0,
      MAX_ERROR_SCAN_CHARS,
    );
    const sanitized = sanitizeLogText(redactPgSqlLiterals(message));
    logger.warn("pg_partman resource query failed", {
      error: sanitized.slice(0, 1024),
    });
    result.error = sanitized;
    result.recommendations.push(
      "Error querying pg_partman data. Check permissions on partman schema tables.",
    );
  }
}

export function createPartmanResource(
  adapter: PostgresAdapter,
): ResourceDefinition {
  return {
    uri: "postgres://partman",
    name: "pg_partman Status",
    description:
      "pg_partman partition set configuration, partition counts, and health status",
    mimeType: "application/json",
    annotations: LOW_PRIORITY,
    ttlMs: 0,
    cacheScope: "private",
    handler: async (): Promise<string> => {
      const nonce = createResponseFenceNonce();
      const result = createEmptyPartmanData();
      const extCheck = await adapter.executeQuery(
        `SELECT e.extversion, n.nspname as schema_name
         FROM pg_extension e
         JOIN pg_namespace n ON e.extnamespace = n.oid
         WHERE e.extname = 'pg_partman'`,
      );

      if (!extCheck.rows || extCheck.rows.length === 0) {
        result.recommendations.push(
          "pg_partman extension is not installed. Use pg_partman_create_extension to enable automated partition management.",
        );
        return stringifyWithTokenEstimate(
          fencePartmanResult(result, nonce),
        );
      }

      result.extensionInstalled = true;
      const extVersion = extCheck.rows[0]?.["extversion"];
      result.extensionVersion =
        typeof extVersion === "string" ? extVersion : null;

      const partmanSchemaRaw = extCheck.rows[0]?.["schema_name"];
      const partmanSchema =
        typeof partmanSchemaRaw === "string" ? partmanSchemaRaw : "partman";

      await populatePartmanData(adapter, partmanSchema, result);

      return stringifyWithTokenEstimate(
        fencePartmanResult(result, nonce),
      );
    },
  };
}
