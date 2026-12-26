/**
 * Settings Resource
 *
 * Current PostgreSQL configuration settings with production defaults analysis.
 */

import type { PostgresAdapter } from "../postgres-adapter.js";
import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";
import { ASSISTANT_FOCUSED } from "../../../utils/resource-annotations.js";
import { asNullableString, asString } from "../../../utils/type-guards.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactPgSettingValue,
  sanitizeLogText,
} from "../../../utils/log-sanitizer.js";

interface ProductionRecommendation {
  setting: string;
  currentValue: string;
  category: "performance" | "security" | "replication" | "logging";
  priority: "HIGH" | "MEDIUM" | "LOW" | "INFO";
  recommendation: string;
  context?: string;
}

interface SettingEntry {
  value: string;
  unit: string | null;
}

interface MemoryContextEntry {
  setting: string;
  currentMb: number;
  description: string;
}

function addPerformanceRecommendations(
  settingsMap: ReadonlyMap<string, SettingEntry>,
  recommendations: ProductionRecommendation[],
): void {
  const sharedBuffers = settingsMap.get("shared_buffers");
  if (sharedBuffers) {
    const valueMb = (parseInt(sharedBuffers.value, 10) * 8) / 1024;
    if (valueMb < 256) {
      recommendations.push({
        setting: "shared_buffers",
        currentValue: `${String(valueMb)}MB`,
        category: "performance",
        priority: "HIGH",
        recommendation:
          "Consider increasing to 25% of available RAM (minimum 256MB for production)",
        context: "Default is often too low for production workloads",
      });
    }
  }

  const workMem = settingsMap.get("work_mem");
  if (workMem) {
    const valueKb = parseInt(workMem.value, 10);
    if (valueKb < 8192) {
      recommendations.push({
        setting: "work_mem",
        currentValue: `${String(valueKb)}KB`,
        category: "performance",
        priority: "MEDIUM",
        recommendation:
          "Consider increasing to 8-64MB for complex queries (balance with max_connections)",
        context: "Per-operation memory limit affects sorting and hashing",
      });
    }
  }

  const maxConnections = settingsMap.get("max_connections");
  if (maxConnections && parseInt(maxConnections.value, 10) > 200) {
    recommendations.push({
      setting: "max_connections",
      currentValue: maxConnections.value,
      category: "performance",
      priority: "MEDIUM",
      recommendation:
        "High connection count may waste resources. Consider using connection pooling (pgbouncer)",
      context: "Each connection consumes memory; pooling is more efficient",
    });
  }
}

function buildSettingsRecommendations(
  settingsMap: ReadonlyMap<string, SettingEntry>,
): ProductionRecommendation[] {
  const recommendations: ProductionRecommendation[] = [];
  addPerformanceRecommendations(settingsMap, recommendations);

  if (settingsMap.get("wal_level")?.value === "minimal") {
    recommendations.push({
      setting: "wal_level",
      currentValue: "minimal",
      category: "replication",
      priority: "HIGH",
      recommendation:
        'Set to "replica" or "logical" for point-in-time recovery and replication',
      context: "Required for backups, replication, and disaster recovery",
    });
  }

  if (settingsMap.get("ssl")?.value === "off") {
    recommendations.push({
      setting: "ssl",
      currentValue: "off",
      category: "security",
      priority: "HIGH",
      recommendation: "Enable SSL for encrypted connections in production",
      context: "Protects data in transit from eavesdropping",
    });
  }

  if (settingsMap.get("password_encryption")?.value === "md5") {
    recommendations.push({
      setting: "password_encryption",
      currentValue: "md5",
      category: "security",
      priority: "MEDIUM",
      recommendation:
        "Consider using scram-sha-256 for stronger password hashing",
      context: "MD5 is cryptographically weaker than SCRAM-SHA-256",
    });
  }

  if (settingsMap.get("log_statement")?.value === "none") {
    recommendations.push({
      setting: "log_statement",
      currentValue: "none",
      category: "logging",
      priority: "LOW",
      recommendation:
        'For development/debugging: consider "ddl" or "mod". Production systems often keep "none" for performance.',
      context:
        "log_statement=all can significantly impact performance; evaluate based on your environment",
    });
  }

  return recommendations;
}

function buildMemoryContext(
  settingsMap: ReadonlyMap<string, SettingEntry>,
): MemoryContextEntry[] {
  const memoryContext: MemoryContextEntry[] = [];

  const sharedBuffers = settingsMap.get("shared_buffers");
  if (sharedBuffers) {
    memoryContext.push({
      setting: "shared_buffers",
      currentMb: Math.round((parseInt(sharedBuffers.value, 10) * 8) / 1024),
      description:
        "PostgreSQL buffer cache. Typical recommendation: 25% of system RAM.",
    });
  }

  const workMem = settingsMap.get("work_mem");
  if (workMem) {
    memoryContext.push({
      setting: "work_mem",
      currentMb: Math.round(parseInt(workMem.value, 10) / 1024),
      description:
        "Per-operation memory for sorts/hashes. Used per-sort-step, so effective usage = work_mem × concurrent operations.",
    });
  }

  const maintenanceWorkMem = settingsMap.get("maintenance_work_mem");
  if (maintenanceWorkMem) {
    memoryContext.push({
      setting: "maintenance_work_mem",
      currentMb: Math.round(parseInt(maintenanceWorkMem.value, 10) / 1024),
      description:
        "Memory for VACUUM, CREATE INDEX, ALTER TABLE. Higher values speed up these operations.",
    });
  }

  const effectiveCacheSize = settingsMap.get("effective_cache_size");
  if (effectiveCacheSize) {
    const valueKb = parseInt(effectiveCacheSize.value, 10) * 8;
    const valueGb = Math.round((valueKb / 1024 / 1024) * 10) / 10;
    memoryContext.push({
      setting: "effective_cache_size",
      currentMb: Math.round(valueKb / 1024),
      description: `Planner estimate of OS cache (~${String(valueGb)}GB). Affects index usage decisions.`,
    });
  }

  return memoryContext;
}

export function createSettingsResource(
  adapter: PostgresAdapter,
): ResourceDefinition {
  return {
    uri: "postgres://settings",
    name: "Server Settings",
    description:
      "Current PostgreSQL configuration settings with production defaults analysis",
    mimeType: "application/json",
    annotations: ASSISTANT_FOCUSED,
    ttlMs: 0,
    cacheScope: "private",
    handler: async (_uri: string, _context: RequestContext) => {
      const result = await adapter.executeQuery(`
                SELECT name, LEFT(setting, 8193) AS setting, unit,
                       LEFT(category, 8193) AS category,
                       LEFT(short_desc, 8193) AS short_desc,
                       LEFT(boot_val, 8193) AS boot_val,
                       LEFT(reset_val, 8193) AS reset_val
                FROM pg_settings
                WHERE category NOT LIKE '%Developer%'
                ORDER BY category, name
            `);

      const nonce = createResponseFenceNonce();
      // [INVARIANT]: Redact secrets before building `settingsMap`; fence metadata only after recommendation/memory checks read raw values.
      const rawSanitizedRows = (result.rows ?? []).map((row) => {
        const name = asString(row["name"]);
        const next: Record<string, unknown> = { ...row };
        for (const field of ["setting", "boot_val", "reset_val"] as const) {
          const val = asNullableString(row[field]);
          if (val !== null) {
            const bounded = val.length > 8192 ? val.slice(0, 8192) : val;
            next[field] = redactPgSettingValue(name, bounded);
          }
        }
        return next;
      });

      const settingsMap = new Map<string, SettingEntry>();
      for (const row of rawSanitizedRows) {
        settingsMap.set(asString(row["name"]), {
          value: asString(row["setting"]),
          unit: asNullableString(row["unit"]),
        });
      }

      const fencedRows = rawSanitizedRows.map((row) => {
        const next: Record<string, unknown> = { ...row };
        for (const field of [
          "name",
          "setting",
          "boot_val",
          "reset_val",
          "short_desc",
          "category",
        ] as const) {
          const val = asNullableString(next[field]);
          if (val !== null) {
            const bounded = val.length > 8192 ? val.slice(0, 8192) : val;
            const clean =
              field === "setting" || field === "boot_val" || field === "reset_val"
                ? bounded
                : sanitizeLogText(bounded);
            next[field] = fenceUntrustedContent(clean, 4096, nonce);
          }
        }
        return next;
      });

      return {
        settings: fencedRows,
        settingsCount: fencedRows.length,
        productionRecommendations: buildSettingsRecommendations(settingsMap),
        memoryContext: buildMemoryContext(settingsMap),
        analysisNote:
          'Recommendations are general guidance based on common best practices. RAM percentages (e.g., "25% of RAM") are theoretical - PostgreSQL cannot detect actual server memory. Review your specific server specs to calculate actual values. Development databases have different optimal settings than production.',
      };
    },
  };
}
