/**
 * Capabilities Resource
 *
 * Server version, tool categories, extension status, and recommendations.
 */

import type { PostgresAdapter } from "../postgres-adapter.js";
import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";
import { ASSISTANT_FOCUSED } from "../../../utils/resource-annotations.js";
import { asString } from "../../../utils/type-guards.js";
import { VERSION } from "../../../utils/version.js";
import { TOOL_GROUPS } from "../../../filtering/tool-constants.js";
import { createResponseFenceNonce } from "../../../utils/log-sanitizer.js";
import {
  fenceMetadataComment,
  fenceMetadataIdentifier,
} from "../metadata-fencing.js";

interface ExtensionStatus {
  installed: boolean;
  purpose: string;
  whyCritical: string;
  installNote: string;
  requiredFor: string[];
}

interface ToolCategory {
  count: number;
  description: string;
  examples: string[];
}

interface CapabilityRecommendation {
  priority: string;
  extension: string;
  sql: string;
  reason: string;
}

const TOOL_CATEGORIES: Record<string, ToolCategory> = {
  Core: {
    count: TOOL_GROUPS.core.length,
    description: "CRUD, schema, tables, indexes, OCC, health analysis",
    examples: ["pg_read_query", "pg_write_query", "pg_create_table"],
  },
  Transactions: {
    count: TOOL_GROUPS.transactions.length,
    description: "BEGIN, COMMIT, ROLLBACK, savepoints",
    examples: ["pg_transaction_begin", "pg_transaction_commit", "pg_transaction_savepoint"],
  },
  JSONB: {
    count: TOOL_GROUPS.jsonb.length,
    description: "jsonb_set, jsonb_extract, path queries, merge, diff",
    examples: ["pg_jsonb_extract", "pg_jsonb_set", "pg_jsonb_merge"],
  },
  Text: {
    count: TOOL_GROUPS.text.length,
    description: "Full-text search, trigram, fuzzy matching",
    examples: ["pg_text_search", "pg_trigram_similarity", "pg_fuzzy_match"],
  },
  Stats: {
    count: TOOL_GROUPS.stats.length,
    description: "Descriptive stats, percentiles, correlation, regression",
    examples: ["pg_stats_descriptive", "pg_stats_percentiles", "pg_stats_correlation"],
  },
  Performance: {
    count: TOOL_GROUPS.performance.length,
    description: "EXPLAIN ANALYZE, plan compare, baseline",
    examples: ["pg_explain_analyze", "pg_query_plan_compare", "pg_performance_baseline"],
  },
  Admin: {
    count: TOOL_GROUPS.admin.length,
    description: "VACUUM, ANALYZE, REINDEX, configuration",
    examples: ["pg_vacuum", "pg_analyze", "pg_reindex"],
  },
  Monitoring: {
    count: TOOL_GROUPS.monitoring.length,
    description: "Database sizes, connections, settings, health, capacity planning",
    examples: [
      "pg_database_size",
      "pg_connection_stats",
      "pg_system_health",
    ],
  },
  Replication: {
    count: TOOL_GROUPS.replication.length,
    description: "Physical/logical replication status, lag, slots, WAL, receiver",
    examples: [
      "pg_replication_status",
      "pg_replication_lag",
      "pg_replication_slots",
    ],
  },
  PgBouncer: {
    count: TOOL_GROUPS.pgbouncer.length,
    description: "Opt-in PgBouncer connection pooler admin inspection & control",
    examples: ["pg_bouncer_pools", "pg_bouncer_stats", "pg_bouncer_reload"],
  },
  Patroni: {
    count: TOOL_GROUPS.patroni.length,
    description: "Opt-in Patroni HA cluster REST API status, health & failover",
    examples: ["pg_patroni_status", "pg_patroni_cluster", "pg_patroni_health"],
  },
  pgBackRest: {
    count: TOOL_GROUPS.pgbackrest.length,
    description: "Opt-in pgBackRest backup inventory, verify & guarded PITR restore",
    examples: ["pg_backrest_info", "pg_backrest_check", "pg_backrest_restore"],
  },
  Backup: {
    count: TOOL_GROUPS.backup.length,
    description: "pg_dump, COPY, physical backup, restore validation",
    examples: ["pg_dump_schema", "pg_copy_export", "pg_restore_command"],
  },
  Schema: {
    count: TOOL_GROUPS.schema.length,
    description: "Schemas, sequences, views, functions, triggers",
    examples: ["pg_create_schema", "pg_create_view", "pg_list_functions"],
  },
  Vector: {
    count: TOOL_GROUPS.vector.length,
    description: "pgvector - similarity search, clustering",
    examples: [
      "pg_vector_search",
      "pg_vector_add_column",
      "pg_vector_create_index",
    ],
  },
  PostGIS: {
    count: TOOL_GROUPS.postgis.length,
    description: "Geospatial operations, spatial indexes",
    examples: ["pg_distance", "pg_intersection", "pg_spatial_index"],
  },
  Partitioning: {
    count: TOOL_GROUPS.partitioning.length,
    description: "Range/list/hash partitioning management",
    examples: [
      "pg_create_partitioned_table",
      "pg_create_partition",
      "pg_attach_partition",
    ],
  },
  Cron: {
    count: TOOL_GROUPS.cron.length,
    description: "pg_cron scheduled job creation, alteration, and run history",
    examples: ["pg_cron_schedule", "pg_cron_list_jobs", "pg_cron_job_run_details"],
  },
  Partman: {
    count: TOOL_GROUPS.partman.length,
    description: "pg_partman automated partition management and retention",
    examples: ["pg_partman_create_parent", "pg_partman_run_maintenance", "pg_partman_show_partitions"],
  },
  Kcache: {
    count: TOOL_GROUPS.kcache.length,
    description: "pg_stat_kcache OS-level CPU and disk I/O query profiling",
    examples: ["pg_kcache_query_stats", "pg_kcache_top_cpu", "pg_kcache_top_io"],
  },
  Citext: {
    count: TOOL_GROUPS.citext.length,
    description: "Case-insensitive text (citext) extension and column helpers",
    examples: ["pg_citext_create_extension", "pg_citext_convert_column", "pg_citext_list_columns"],
  },
  Ltree: {
    count: TOOL_GROUPS.ltree.length,
    description: "Hierarchical label-tree (ltree) path queries and GiST indexing",
    examples: ["pg_ltree_query", "pg_ltree_subpath", "pg_ltree_lca"],
  },
  Pgcrypto: {
    count: TOOL_GROUPS.pgcrypto.length,
    description: "pgcrypto hashing, HMAC, UUID generation, and encryption",
    examples: ["pg_pgcrypto_hash", "pg_pgcrypto_hmac", "pg_pgcrypto_gen_random_uuid"],
  },
  Roles: {
    count: TOOL_GROUPS.roles.length,
    description: "PostgreSQL roles, memberships, grants, and RLS policies",
    examples: ["pg_role_list", "pg_role_create", "pg_role_grant"],
  },
  Security: {
    count: TOOL_GROUPS.security.length,
    description: "SSL/TLS posture, password encryption audit, and privilege checks",
    examples: ["pg_security_ssl_status", "pg_security_encryption_status", "pg_security_user_privileges"],
  },
  Introspection: {
    count: TOOL_GROUPS.introspection.length,
    description: "Foreign-key dependency graphs, cascade simulation, and risk",
    examples: ["pg_dependency_graph", "pg_topological_sort", "pg_cascade_simulator"],
  },
  Migration: {
    count: TOOL_GROUPS.migration.length,
    description: "Schema migration tracking, recording, and rollback history",
    examples: ["pg_migration_init", "pg_migration_record", "pg_migration_status"],
  },
  Docstore: {
    count: TOOL_GROUPS.docstore.length,
    description: "JSONB document-collection CRUD, indexing, and schema validation",
    examples: ["pg_doc_create_collection", "pg_doc_add", "pg_doc_find"],
  },
  CodeMode: {
    count: TOOL_GROUPS.codemode.length,
    description: "Sandboxed JavaScript execution via isolated-vm V8 isolate",
    examples: ["pg_execute_code"],
  },
};

function buildCriticalExtensions(
  installedNames: readonly string[],
): Record<string, ExtensionStatus> {
  return {
    pg_stat_statements: {
      installed: installedNames.includes("pg_stat_statements"),
      purpose: "Query performance tracking",
      whyCritical:
        "Essential for identifying slow queries, optimization opportunities, and workload analysis. Without it, performance tuning is guesswork.",
      installNote:
        "CREATE EXTENSION pg_stat_statements; -- Also add to shared_preload_libraries in postgresql.conf and restart",
      requiredFor: [
        "pg_stat_statements",
        "pg_analyze_workload_indexes",
        "pg_detect_query_anomalies",
      ],
    },
    hypopg: {
      installed: installedNames.includes("hypopg"),
      purpose: "Hypothetical index testing (zero-risk)",
      whyCritical:
        "Allows testing index effectiveness without actually creating them. Prevents creating unused indexes.",
      installNote: "CREATE EXTENSION hypopg; -- No restart required",
      requiredFor: ["pg_explain_analyze with hypothetical indexes"],
    },
    pgvector: {
      installed: installedNames.includes("vector"),
      purpose: "Vector similarity search",
      whyCritical:
        "Required for AI/ML embeddings, semantic search, and recommendation systems.",
      installNote:
        "CREATE EXTENSION vector; -- May need to install from packages first",
      requiredFor: [
        "pg_vector_search",
        "pg_vector_create_index",
        "all pg_vector_* tools",
      ],
    },
    postgis: {
      installed: installedNames.includes("postgis"),
      purpose: "Geospatial operations",
      whyCritical:
        "Required for location-based queries, mapping, and geographic analysis.",
      installNote:
        "CREATE EXTENSION postgis; -- May need to install from packages first",
      requiredFor: ["pg_distance", "pg_intersection", "all pg_geo_* tools"],
    },
  };
}

function buildCapabilityRecommendations(
  hasPgStat: boolean,
  hasHypopg: boolean,
): CapabilityRecommendation[] {
  const recommendations: CapabilityRecommendation[] = [];

  if (!hasPgStat) {
    recommendations.push({
      priority: "HIGH",
      extension: "pg_stat_statements",
      sql: "CREATE EXTENSION IF NOT EXISTS pg_stat_statements;",
      reason: "Critical for performance monitoring",
    });
  }
  if (!hasHypopg) {
    recommendations.push({
      priority: "MEDIUM",
      extension: "hypopg",
      sql: "CREATE EXTENSION IF NOT EXISTS hypopg;",
      reason: "Enables risk-free index testing",
    });
  }

  return recommendations;
}

export function createCapabilitiesResource(
  adapter: PostgresAdapter,
): ResourceDefinition {
  return {
    uri: "postgres://capabilities",
    name: "Server Capabilities",
    description:
      "PostgreSQL version, installed extensions, tool categories, and recommendations",
    mimeType: "application/json",
    annotations: ASSISTANT_FOCUSED,
    ttlMs: 0,
    cacheScope: "private",
    handler: async (_uri: string, _context: RequestContext) => {
      const [versionResult, extResult] = await Promise.all([
        adapter.executeQuery("SELECT version()"),
        adapter.executeQuery(`
                SELECT extname, extversion
                FROM pg_extension
                ORDER BY extname
            `),
      ]);
      const pgVersion = versionResult.rows?.[0]?.["version"] ?? "Unknown";
      const extensions = extResult.rows ?? [];
      const installedNames = extensions.map((e: Record<string, unknown>) =>
        asString(e["extname"]),
      );

      const criticalExtensions = buildCriticalExtensions(installedNames);
      const recommendations = buildCapabilityRecommendations(
        installedNames.includes("pg_stat_statements"),
        installedNames.includes("hypopg"),
      );

      const eco = adapter.getEcosystemConfig?.();
      const totalTools = Object.values(TOOL_GROUPS).reduce(
        (sum, list) => sum + list.length,
        0,
      );
      // [INVARIANT]: 3 server-level static resources (help, audit, metrics) + 2 templates (help/{group}, table/{name}),
      // matching src/cli/commands.ts.
      const SERVER_RESOURCE_OVERHEAD = 5;
      const nonce = createResponseFenceNonce();

      return {
        serverVersion: VERSION,
        postgresqlVersion:
          typeof pgVersion === "string" && pgVersion !== ""
            ? fenceMetadataComment(pgVersion, nonce)
            : pgVersion,
        totalTools,
        totalResources:
          (typeof adapter.getResourceDefinitions === "function"
            ? adapter.getResourceDefinitions().length
            : 22) + SERVER_RESOURCE_OVERHEAD,
        totalPrompts:
          typeof adapter.getPromptDefinitions === "function"
            ? (adapter.getPromptDefinitions()?.length ?? 25)
            : 25,
        toolCategories: TOOL_CATEGORIES,
        ecosystemConfigured: {
          pgbouncer: Boolean(eco?.pgbouncer),
          patroni: Boolean(eco?.patroni),
          pgbackrest: Boolean(eco?.pgbackrest),
        },
        installedExtensions: extensions.map((row) => {
          const out: Record<string, unknown> = { ...row };
          if (typeof out["extname"] === "string" && out["extname"] !== "") {
            out["extname"] = fenceMetadataIdentifier(out["extname"], nonce);
          }
          if (typeof out["extversion"] === "string" && out["extversion"] !== "") {
            out["extversion"] = fenceMetadataComment(out["extversion"], nonce);
          }
          return out;
        }),
        criticalExtensions,
        recommendations,
      };
    },
  };
}
