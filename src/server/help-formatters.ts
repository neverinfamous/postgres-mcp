/**
 * postgres-mcp - Help Directory & Group Tool Formatters
 */

import { TOOL_GROUPS } from "../filtering/tool-constants.js";
import { getToolGroup } from "../filtering/tool-filter.js";
import { isRecord } from "../utils/type-guards.js";
import type { ToolDefinition } from "../types/index.js";
import {
  extractJsonSchema,
  extractParameterSummary,
  type ParameterSummary,
} from "./schema-extractor.js";
import { toolNameToMethodName } from "../codemode/api/group-api.js";

export { stringifyWithTokenEstimate } from "../utils/tokens.js";

const TOOL_GROUP_SETS = new Map<string, ReadonlySet<string>>(
  Object.entries(TOOL_GROUPS).map(([k, list]) => [k, new Set<string>(list)]),
);

export const GROUP_DESCRIPTIONS: Record<string, string> = {
  core: "Core CRUD, query execution, convenience helpers, and table health analysis",
  transactions: "Explicit transaction lifecycle, savepoints, and isolation control",
  jsonb: "PostgreSQL JSONB path extraction, mutation, indexing, and analytics",
  text: "Full-text search (tsvector/tsquery), trigram similarity, and regex operations",
  performance: "EXPLAIN ANALYZE, pg_stat_statements, index recommendations, and anomaly detection",
  admin: "VACUUM, ANALYZE, REINDEX, and server configuration reload operations",
  monitoring: "Database sizes, table sizes, cache hit ratios, server version, and capacity planning",
  replication: "Physical and logical replication status, lag, slots, and WAL metrics",
  pgbouncer: "Opt-in PgBouncer connection pooler admin inspection and control",
  patroni: "Opt-in Patroni HA cluster REST API status, health, and failover",
  pgbackrest: "Opt-in pgBackRest backup inventory, verification, and guarded PITR restore",
  backup: "DDL/data audit snapshots, COPY import/export, and pg_dump plan generation",
  schema: "Schemas, views, sequences, constraints, functions, and triggers",
  vector: "pgvector embeddings, HNSW/IVFFlat indexes, and hybrid RRF similarity search",
  postgis: "PostGIS spatial columns, GiST indexes, distance queries, and GeoJSON transforms",
  partitioning: "Declarative range/list/hash table partitioning management",
  stats: "Descriptive statistics, percentiles, regression, hypothesis tests, and window analytics",
  cron: "pg_cron scheduled job creation, alteration, and run-history inspection",
  partman: "pg_partman automated partition set configuration and retention maintenance",
  kcache: "pg_stat_kcache OS-level CPU and disk I/O query profiling",
  citext: "Case-insensitive text (citext) extension and column conversion helpers",
  ltree: "Hierarchical label-tree (ltree) path queries and GiST indexing",
  pgcrypto: "pgcrypto hashing, HMAC, UUID generation, and symmetric/PGP encryption",
  introspection: "Foreign-key dependency graphs, topological sort, cascade simulation, and migration risk",
  migration: "Schema migration history initialization, recording, rollback, and status tracking",
  security: "SSL/TLS posture, password encryption audit, and privilege escalation checks",
  roles: "PostgreSQL roles, memberships, table/column grants, and Row-Level Security (RLS) policies",
  docstore: "JSONB document-collection CRUD, indexing, and schema validation",
  codemode: "Sandboxed JavaScript execution via isolated-vm V8 isolate (`pg_execute_code`)",
  gotchas: "Critical gotchas, response structures, and Code Mode API usage patterns",
};

export interface HelpToolSummary {
  name: string;
  annotations?: { readOnlyHint?: boolean } | undefined;
}

export interface CachedHelpDirectory {
  [x: string]: unknown;
  contents: { uri: string; mimeType: string; text: string }[];
  ttlMs: number;
  cacheScope: "public";
}

// [INTENT]: `--tool-filter codemode` enables only `pg_execute_code` on the MCP surface
// as a 1-tool wrapper for all 319 underlying tools; selective filters still restrict help.
function isCodemodeOnlyFilter(enabledTools: ReadonlySet<string>): boolean {
  return enabledTools.size === 1 && enabledTools.has("pg_execute_code");
}

export function collectHelpDirectoryGroups(
  enabledTools: ReadonlySet<string>,
  allTools: readonly HelpToolSummary[],
): {
  includedToolCount: number;
  formattedGroups: {
    name: string;
    description: string;
    toolCount: number;
    readOnly: boolean;
    tools: string[];
    helpUri: string;
  }[];
} {
  const groups = new Map<string, { tools: string[]; allReadOnly: boolean }>();
  const codemodeOnly = isCodemodeOnlyFilter(enabledTools);
  let includedToolCount = 0;

  for (const tool of allTools) {
    if (!codemodeOnly && !enabledTools.has(tool.name)) continue;
    const toolGroup = getToolGroup(tool.name) ?? "core";

    let entry = groups.get(toolGroup);
    if (!entry) {
      entry = { tools: [], allReadOnly: true };
      groups.set(toolGroup, entry);
    }
    entry.tools.push(tool.name);
    includedToolCount++;
    if (tool.annotations?.readOnlyHint !== true) {
      entry.allReadOnly = false;
    }
  }

  groups.set("gotchas", { tools: [], allReadOnly: true });

  const formattedGroups = Array.from(groups.entries()).map(([groupName, groupInfo]) => {
    const toolCount = groupInfo.tools.length;
    const readOnly =
      groupName === "gotchas" || (toolCount > 0 && groupInfo.allReadOnly);
    return {
      name: groupName,
      description:
        GROUP_DESCRIPTIONS[groupName] ?? `Tools related to ${groupName}`,
      toolCount,
      readOnly,
      tools: groupInfo.tools,
      helpUri: `postgres://help/${groupName}`,
    };
  });

  return { includedToolCount, formattedGroups };
}

export function formatGroupToolsForHelp(
  group: string,
  allTools: readonly ToolDefinition[],
  codemodeEnabled: boolean,
  enabledTools: ReadonlySet<string>,
): {
  name: string;
  codeModeMethod?: string;
  title: string;
  description: string;
  parameters: ParameterSummary[];
  annotations: Record<string, unknown>;
  hasOutputSchema: boolean;
}[] {
  const groupToolSet = TOOL_GROUP_SETS.get(group);
  const codemodeOnly = isCodemodeOnlyFilter(enabledTools);
  const toolDefs = groupToolSet
    ? allTools.filter(
        (t) =>
          groupToolSet.has(t.name) && (codemodeOnly || enabledTools.has(t.name)),
      )
    : [];

  return toolDefs.map((tool) => {
    let parameters: ParameterSummary[] = [];
    const hasOutputSchema = Boolean(tool.outputSchema);
    try {
      const jsonSchema = extractJsonSchema(tool.inputSchema);
      if (jsonSchema !== null) {
        parameters = extractParameterSummary(jsonSchema);
      }
    } catch {
      // Fallback to empty summary on custom non-standard schemas
    }

    const codeModeMethod =
      codemodeEnabled && group !== "codemode"
        ? `pg.${group}.${toolNameToMethodName(tool.name, group)}`
        : undefined;

    return {
      name: tool.name,
      ...(codeModeMethod !== undefined ? { codeModeMethod } : {}),
      title: tool.annotations?.title ?? tool.name,
      description: tool.description,
      parameters,
      annotations: isRecord(tool.annotations) ? { ...tool.annotations } : {},
      hasOutputSchema,
    };
  });
}
