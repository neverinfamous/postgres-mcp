/**
 * Database Health Check Prompt
 *
 * Comprehensive health assessment workflow for PostgreSQL databases.
 */

import type { PromptDefinition, RequestContext } from "../../../types/index.js";

const HEALTH_AREA_SECTIONS: readonly (readonly [string, string])[] = [
  [
    "indexes",
    `
**Index Health:**
- Invalid indexes (need rebuilding)
- Duplicate indexes (waste space)
- Bloated indexes (need REINDEX)
- Unused indexes (candidates for removal)
`,
  ],
  [
    "connections",
    `
**Connection Health:**
- Current connection count vs. max_connections
- Connection pool utilization
- Idle connections consuming resources
- Long-running transactions blocking others
`,
  ],
  [
    "vacuum",
    `
**Vacuum Health:**
- Transaction ID wraparound risk (CRITICAL)
- Autovacuum effectiveness
- Table bloat estimates
- Dead tuple accumulation
`,
  ],
  [
    "replication",
    `
**Replication Health:**
- Replication lag in milliseconds
- Replication slot status
- WAL sender/receiver status
`,
  ],
  [
    "buffer",
    `
**Buffer Cache Health:**
- Cache hit ratio for tables (should be > 99%)
- Cache hit ratio for indexes (should be > 99%)
- Shared buffers effectiveness
`,
  ],
];

const HEALTH_FOOTER = `
### 3. Performance Metrics

Check query performance using \`pg_stat_statements\`:
- Queries with mean_exec_time > 1000ms
- High variation in execution times
- Queries dominating total database time

### 4. Capacity Planning

Use \`pg_capacity_planning\` to analyze growth:
- Database size growth rate
- Estimated time to disk full
- Table growth patterns

### 5. Alert Thresholds

Use \`pg_alert_threshold_set\` for:
- Connection limits (warning: 80%, critical: 95%)
- Cache hit ratio (warning: 95%, critical: 90%)
- Replication lag (warning: 5s, critical: 30s)

## Health Report

After running checks, I'll provide:
- **Health Score:** Overall status (Good/Warning/Critical)
- **Critical Issues:** Fix immediately
- **Warnings:** Plan to fix
- **Recommendations:** Maintenance schedule

**Pro Tip:** Run health checks during low-traffic periods for accurate baselines!`;

const ALLOWED_HEALTH_FOCUSES = new Set([
  "all",
  "indexes",
  "connections",
  "vacuum",
  "replication",
  "buffer",
]);

export function createDatabaseHealthCheckPrompt(): PromptDefinition {
  return {
    name: "pg_database_health_check",
    description:
      "Comprehensive database health assessment covering indexes, connections, vacuum, replication, and buffer cache.",
    arguments: [
      {
        name: "focus",
        description:
          "Health area to focus on: all, indexes, connections, vacuum, replication, buffer",
        required: false,
      },
    ],
    handler: (
      args: Record<string, string>,
      _context: RequestContext,
    ): Promise<string> => {
      const rawFocus = args["focus"] ?? "all";
      const focus = ALLOWED_HEALTH_FOCUSES.has(rawFocus) ? rawFocus : "all";
      const title = focus.charAt(0).toUpperCase() + focus.slice(1);
      const areaDetails = HEALTH_AREA_SECTIONS.filter(
        ([key]) => focus === key || focus === "all",
      )
        .map(([, text]) => text)
        .join("");

      return Promise.resolve(`# Database Health Check - Focus: ${title}

## Health Check Categories

### 1. Extension Availability

First, verify critical extensions are installed:

\`\`\`sql
SELECT extname, extversion FROM pg_extension WHERE extname IN ('pg_stat_statements', 'hypopg', 'vector', 'postgis');
\`\`\`

Use \`pg_list_extensions\` to see all installed extensions.

### 2. Database Health Analysis

Use \`pg_analyze_db_health\` with \`{ includeIndexes: true, includeVacuum: true, includeConnections: true }\` (focus: "${focus}")

This runs comprehensive checks on:
${areaDetails}${HEALTH_FOOTER}`);
    },
  };
}
