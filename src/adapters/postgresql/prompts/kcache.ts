/**
 * pg_stat_kcache Setup Prompt
 *
 * Complete guide for setting up OS-level performance monitoring with pg_stat_kcache.
 */

import type { PromptDefinition, RequestContext } from "../../../types/index.js";

const ALLOWED_FOCUS = new Set(["all", "cpu", "io", "memory"]);

const KCACHE_INTRO = `## pg_stat_kcache Overview

pg_stat_kcache extends pg_stat_statements with OS-level metrics:
- **CPU time** (user + system)
- **I/O statistics** (reads/writes)
- **Memory faults** (minor/major page faults)

This enables identifying whether queries are:
- **CPU-bound** — High CPU time, low I/O
- **I/O-bound** — High I/O, lower CPU time
- **Memory-bound** — High page faults

## Prerequisites

pg_stat_kcache requires **pg_stat_statements** to be installed first.

## Setup Steps

### 1. Configure postgresql.conf

\`\`\`
# Both extensions required in shared_preload_libraries
shared_preload_libraries = 'pg_stat_statements,pg_stat_kcache'

# pg_stat_statements settings
pg_stat_statements.track = all
pg_stat_statements.max = 10000
\`\`\`

**Restart PostgreSQL after configuration!**

### 2. Install Extensions

\`\`\`sql
-- Must install pg_stat_statements first
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
CREATE EXTENSION IF NOT EXISTS pg_stat_kcache;

-- Verify installation
SELECT * FROM pg_extension WHERE extname IN ('pg_stat_statements', 'pg_stat_kcache');
\`\`\`

### 3. Understanding the Metrics

> **Compatibility:** \`pg_stat_kcache >= 2.2\` (PostgreSQL 13+) uses the \`exec_*\` column names below (older \`< 2.2\` versions omitted the \`exec_\` prefix).

| Metric | Description | Unit |
|--------|-------------|------|
| \`exec_user_time\` | CPU time in user mode | seconds |
| \`exec_system_time\` | CPU time in kernel mode | seconds |
| \`exec_reads\` | Bytes read from disk | bytes |
| \`exec_writes\` | Bytes written to disk | bytes |
| \`exec_minflts\` | Minor page faults (soft) | count |
| \`exec_majflts\` | Major page faults (hard) | count |
`;

const KCACHE_CPU_SECTION = `
### 4. CPU Analysis

**Find CPU-intensive queries:**
\`\`\`sql
SELECT 
    substring(query, 1, 80) as query_preview,
    calls,
    round((exec_user_time + exec_system_time)::numeric, 3) as total_cpu_sec,
    round(((exec_user_time + exec_system_time) / NULLIF(calls, 0))::numeric, 6) as cpu_per_call
FROM pg_stat_kcache k
JOIN pg_stat_statements s USING (queryid, dbid, userid)
ORDER BY (exec_user_time + exec_system_time) DESC
LIMIT 10;
\`\`\`

Or use: \`pg_kcache_top_cpu\`

**CPU-bound indicators:**
- High \`exec_user_time + exec_system_time\`
- Low \`exec_reads\`/\`exec_writes\` relative to CPU
- Common causes: complex calculations, string operations, JSON processing
`;

const KCACHE_IO_SECTION = `
### 5. I/O Analysis

**Find I/O-intensive queries:**
\`\`\`sql
SELECT 
    substring(query, 1, 80) as query_preview,
    calls,
    pg_size_pretty(exec_reads::bigint) as total_reads,
    pg_size_pretty(exec_writes::bigint) as total_writes,
    pg_size_pretty((exec_reads / NULLIF(calls, 0))::bigint) as reads_per_call
FROM pg_stat_kcache k
JOIN pg_stat_statements s USING (queryid, dbid, userid)
ORDER BY exec_reads DESC
LIMIT 10;
\`\`\`

Or use: \`pg_kcache_top_io\`

**I/O-bound indicators:**
- High \`exec_reads\`/\`exec_writes\`
- Lower CPU time relative to I/O
- Common causes: sequential scans, missing indexes, large result sets
`;

const KCACHE_MEMORY_SECTION = `
### 6. Memory Analysis

**Find queries with memory pressure:**
\`\`\`sql
SELECT 
    substring(query, 1, 80) as query_preview,
    calls,
    exec_minflts as minor_page_faults,
    exec_majflts as major_page_faults,
    exec_minflts / NULLIF(calls, 0) as minflts_per_call
FROM pg_stat_kcache k
JOIN pg_stat_statements s USING (queryid, dbid, userid)
ORDER BY exec_majflts DESC
LIMIT 10;
\`\`\`

**Memory-bound indicators:**
- High major page faults (disk access for memory)
- High minor faults relative to data size
- Common causes: insufficient shared_buffers, work_mem too low
`;

const KCACHE_FOOTER = `
### 7. Resource Classification

Use \`pg_kcache_resource_analysis\` to automatically classify queries:

\`\`\`sql
-- Classify as CPU-bound vs I/O-bound
WITH metrics AS (
    SELECT 
        queryid,
        (exec_user_time + exec_system_time) as cpu_time,
        exec_reads + exec_writes as io_bytes
    FROM pg_stat_kcache
)
SELECT 
    CASE 
        WHEN cpu_time > io_bytes / 1000000.0 THEN 'CPU-bound'
        ELSE 'I/O-bound'
    END as classification,
    COUNT(*) as query_count
FROM metrics
GROUP BY 1;
\`\`\`

## Available Tools

| Tool | Purpose |
|------|---------|
| \`pg_kcache_create_extension\` | Enable pg_stat_kcache |
| \`pg_kcache_query_stats\` | Query stats with CPU/IO |
| \`pg_kcache_top_cpu\` | Top CPU consumers |
| \`pg_kcache_top_io\` | Top I/O consumers |
| \`pg_kcache_database_stats\` | Database-level aggregates |
| \`pg_kcache_resource_analysis\` | CPU vs I/O classification |
| \`pg_kcache_reset\` | Reset statistics |

## Optimization Strategies

### CPU-Bound Queries
1. Simplify complex expressions
2. Move computation to application layer
3. Consider materialized views for expensive calculations
4. Check for inefficient functions

### I/O-Bound Queries
1. Add missing indexes
2. Reduce result set size with better filtering
3. Use covering indexes to avoid heap fetches
4. Consider partitioning for large tables

### Memory-Bound Queries
1. Increase \`shared_buffers\`
2. Increase \`work_mem\` for sorts/hashes
3. Use \`LIMIT\` to reduce memory pressure
4. Consider query restructuring

## Best Practices

1. **Reset stats periodically** — Analyze recent workload
2. **Correlate with pg_stat_statements** — Full picture
3. **Monitor during peak hours** — Realistic workload
4. **Track over time** — Identify regressions
5. **Use with EXPLAIN ANALYZE** — Validate findings

## Common Pitfalls

- ❌ Forgetting pg_stat_statements prerequisite
- ❌ Not restarting after shared_preload_libraries change
- ❌ Analyzing stale statistics
- ❌ Ignoring the difference between user and system CPU

**Pro Tip:** Combine pg_stat_kcache with EXPLAIN (ANALYZE, BUFFERS) for complete query diagnostics!

Inspect live CPU/I/O metrics with \`postgres://kcache\`.`;

export function createSetupKcachePrompt(): PromptDefinition {
  return {
    name: "pg_setup_kcache",
    description:
      "Complete guide for setting up OS-level CPU and I/O performance monitoring with pg_stat_kcache.",
    arguments: [
      {
        name: "focus",
        description: "Analysis focus: cpu, io, memory, all",
        required: false,
      },
    ],
    handler: (
      args: Record<string, string>,
      _context: RequestContext,
    ): Promise<string> => {
      const rawFocus = args["focus"] ?? "all";
      const focus = ALLOWED_FOCUS.has(rawFocus) ? rawFocus : "all";
      const cpu = focus === "cpu" || focus === "all" ? KCACHE_CPU_SECTION : "";
      const io = focus === "io" || focus === "all" ? KCACHE_IO_SECTION : "";
      const memory =
        focus === "memory" || focus === "all" ? KCACHE_MEMORY_SECTION : "";
      const sections = [KCACHE_INTRO, cpu, io, memory, KCACHE_FOOTER]
        .map((s) => s.trim())
        .filter(Boolean);

      return Promise.resolve(
        `# pg_stat_kcache Setup Guide - ${focus.toUpperCase()} Analysis\n\n${sections.join("\n\n")}`,
      );
    },
  };
}
