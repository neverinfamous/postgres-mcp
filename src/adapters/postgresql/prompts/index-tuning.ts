/**
 * Index Tuning Prompt
 *
 * Comprehensive index analysis and optimization workflow.
 */

import type { PromptDefinition, RequestContext } from "../../../types/index.js";

function buildIndexTuningFooter(nextStep: number): string {
  return `
### ${String(nextStep)}. Action Plan

**High Priority:**
- Drop unused indexes (immediate space savings)
- Add missing indexes for top slow queries

**Medium Priority:**
- Replace redundant indexes
- Rebuild bloated indexes

### ${String(nextStep + 1)}. Safe Implementation

\`\`\`sql
-- Safe index creation (doesn't block table)
CREATE INDEX CONCURRENTLY idx_name ON table(column);

-- Safe index removal (validate in staging or with HypoPG first; never wrap DROP INDEX in a transaction on production)
DROP INDEX CONCURRENTLY IF EXISTS idx_old_unused;
\`\`\`

**Pro Tip:** Use CONCURRENTLY when creating indexes on production databases!`;
}

function buildIndexTuningFocusSections(
  schema: string,
  focus: string,
): { content: string; nextStep: number } {
  const parts: string[] = [];
  let step = 2;

  if (focus === "unused" || focus === "all") {
    parts.push(`
### ${String(step++)}. Unused Indexes

\`\`\`sql
SELECT indexrelname as indexname, pg_size_pretty(pg_relation_size(indexrelid)) as size
FROM pg_stat_user_indexes
WHERE idx_scan = 0 AND schemaname = '${schema}';
\`\`\`

**Before dropping:**
- Consider grace period (index might be for monthly reports)
- Check with application team
- Calculate storage savings
`);
  }

  if (focus === "missing" || focus === "all") {
    parts.push(`
### ${String(step++)}. Missing Indexes

Use \`pg_analyze_workload_indexes\` to find:
- Queries with sequential scans on large tables
- Joins without appropriate indexes
- WHERE clauses on unindexed columns

Test recommendations with \`pg_explain_analyze\` and hypothetical indexes.
`);
  }

  if (focus === "duplicate" || focus === "all") {
    parts.push(`
### ${String(step++)}. Duplicate/Redundant Indexes

Use \`pg_duplicate_indexes\` or run:

\`\`\`sql
SELECT
    t.relname as tablename,
    array_agg(i.relname ORDER BY i.relname) as index_names,
    pg_get_expr(ix.indpred, ix.indrelid) as predicate
FROM pg_index ix
JOIN pg_class t ON t.oid = ix.indrelid
JOIN pg_class i ON i.oid = ix.indexrelid
JOIN pg_namespace n ON n.oid = t.relnamespace
WHERE n.nspname = '${schema}'
GROUP BY t.relname, ix.indrelid, ix.indkey, ix.indclass, pg_get_expr(ix.indexprs, ix.indrelid), pg_get_expr(ix.indpred, ix.indrelid)
HAVING COUNT(*) > 1;
\`\`\`

**Redundant patterns:**
- Index on (a, b) makes index on (a) redundant
- Multiple indexes with same columns in different order
`);
  }

  return { content: parts.join(""), nextStep: step };
}

export function createIndexTuningPrompt(): PromptDefinition {
  return {
    name: "pg_index_tuning",
    description:
      "Comprehensive index analysis covering unused, missing, and duplicate indexes.",
    arguments: [
      {
        name: "schema",
        description: "Schema name to analyze (default: public)",
        required: false,
      },
      {
        name: "focus",
        description: "Focus area: all, unused, missing, duplicate",
        required: false,
      },
    ],
    handler: (
      args: Record<string, string>,
      _context: RequestContext,
    ): Promise<string> => {
      // [BOUNDARY]: Allowlist/regex-validate schema and focus (fallback "public"/"all") before SQL/Markdown interpolation.
      const rawSchema = args["schema"] ?? "public";
      const schema = /^[a-zA-Z_][a-zA-Z0-9_$]{0,62}$/.test(rawSchema)
        ? rawSchema
        : "public";
      const rawFocus = args["focus"] ?? "all";
      const focus = ["all", "unused", "missing", "duplicate"].includes(rawFocus)
        ? rawFocus
        : "all";
      const title = focus.charAt(0).toUpperCase() + focus.slice(1);
      const { content: focusSections, nextStep } =
        buildIndexTuningFocusSections(schema, focus);

      return Promise.resolve(`# Index Tuning Workflow - Schema: ${schema}

Focus Area: **${title}**

## Analysis Steps

### 1. Current Index Usage

\`\`\`sql
SELECT
    schemaname,
    relname as tablename,
    indexrelname as indexname,
    idx_scan as index_scans,
    pg_size_pretty(pg_relation_size(indexrelid)) as index_size
FROM pg_stat_user_indexes
WHERE schemaname = '${schema}'
ORDER BY idx_scan ASC;
\`\`\`

Use \`pg_index_stats\` for detailed analysis.

**What to look for:**
- idx_scan = 0 → Never used (candidates for removal)
- Large indexes with low scan counts → Expensive but rarely useful
${focusSections}${buildIndexTuningFooter(nextStep)}`);
    },
  };
}
