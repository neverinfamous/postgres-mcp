/**
 * PostgreSQL Introspection Tools - Migration Risk Assessment
 *
 * Pre-flight DDL statement risk analysis tool.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  type ToolDefinition,
  type RequestContext,
  ValidationError,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { tokenizePgSql } from "../../../../utils/pg-sql-lexer.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { checkSchemaExists } from "./helpers.js";
import {
  MigrationRisksSchemaBase,
  MigrationRisksSchema,
  MigrationRisksOutputSchema,
} from "../../schemas/index.js";

/** Rule definition evaluated via O(N) token-sequence matchers for a single DDL statement. */
interface DdlRiskRule {
  match: (words: readonly string[]) => boolean;
  category: string;
  riskLevel: "low" | "medium" | "high" | "critical";
  description: string;
  mitigation?: string;
  requiresDowntime: boolean;
  lockImpact: string;
}

function findWordSeq(
  words: readonly string[],
  seq: readonly string[],
  start = 0,
): number {
  const limit = words.length - seq.length;
  for (let i = start; i <= limit; i++) {
    let matched = true;
    for (let j = 0; j < seq.length; j++) {
      if (words[i + j] !== seq[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
}

function hasWordSeq(
  words: readonly string[],
  seq: readonly string[],
  notFollowedBy?: readonly string[],
): boolean {
  let pos = 0;
  while (pos <= words.length - seq.length) {
    const idx = findWordSeq(words, seq, pos);
    if (idx === -1) return false;
    if (!notFollowedBy) return true;
    const after = idx + seq.length;
    let excluded = after + notFollowedBy.length <= words.length;
    if (excluded) {
      for (let j = 0; j < notFollowedBy.length; j++) {
        if (words[after + j] !== notFollowedBy[j]) {
          excluded = false;
          break;
        }
      }
    }
    if (!excluded) return true;
    pos = idx + 1;
  }
  return false;
}

function hasOrderedWordSeqs(
  words: readonly string[],
  seqs: readonly (readonly string[])[],
): boolean {
  let pos = 0;
  for (const seq of seqs) {
    const idx = findWordSeq(words, seq, pos);
    if (idx === -1) return false;
    pos = idx + seq.length;
  }
  return true;
}

/** DDL risk rules evaluated via O(N) token-sequence matchers (zero backtracking). */
const DDL_RISK_RULES: DdlRiskRule[] = [
  {
    match: (w) => hasWordSeq(w, ["DROP", "TABLE"]),
    category: "data_loss",
    riskLevel: "critical",
    description: "DROP TABLE permanently deletes the table and all its data",
    mitigation:
      "Back up the table first (pg_dump_table), verify no active references",
    requiresDowntime: false,
    lockImpact: "ACCESS EXCLUSIVE on the table",
  },
  {
    match: (w) => hasWordSeq(w, ["TRUNCATE"]),
    category: "data_loss",
    riskLevel: "critical",
    description: "TRUNCATE removes all rows from the table",
    mitigation: "Verify you intend to delete all data, check CASCADE effects",
    requiresDowntime: false,
    lockImpact: "ACCESS EXCLUSIVE on the table",
  },
  {
    match: (w) => hasWordSeq(w, ["DROP", "COLUMN"]),
    category: "data_loss",
    riskLevel: "high",
    description: "DROP COLUMN permanently removes the column and its data",
    mitigation:
      "Back up the column data first, verify no application dependencies",
    requiresDowntime: false,
    lockImpact: "ACCESS EXCLUSIVE on the table",
  },
  {
    match: (w) =>
      hasOrderedWordSeqs(w, [["ALTER", "TABLE"], ["SET", "NOT", "NULL"]]) ||
      hasOrderedWordSeqs(w, [["ALTER", "COLUMN"], ["SET", "NOT", "NULL"]]),
    category: "constraint",
    riskLevel: "high",
    description:
      "Adding NOT NULL requires a full table scan to verify no NULL values exist",
    mitigation:
      "First check for NULLs: SELECT COUNT(*) FROM table WHERE column IS NULL",
    requiresDowntime: false,
    lockImpact: "ACCESS EXCLUSIVE during verification scan",
  },
  {
    match: (w) =>
      hasOrderedWordSeqs(w, [["ALTER", "TABLE"], ["ADD"], ["FOREIGN", "KEY"]]),
    category: "constraint",
    riskLevel: "medium",
    description: "Adding a foreign key requires validating all existing rows",
    mitigation:
      "Use NOT VALID to skip validation, then VALIDATE CONSTRAINT separately",
    requiresDowntime: false,
    lockImpact: "SHARE ROW EXCLUSIVE on both tables",
  },
  {
    match: (w) => hasWordSeq(w, ["CREATE", "TABLE"], ["IF", "NOT", "EXISTS"]),
    category: "schema_change",
    riskLevel: "low",
    description:
      "CREATE TABLE without IF NOT EXISTS will fail if the table already exists. Unsafe for idempotency.",
    mitigation:
      "Consider using CREATE TABLE IF NOT EXISTS to make the migration idempotent.",
    requiresDowntime: false,
    lockImpact: "ACCESS EXCLUSIVE (brief)",
  },
  {
    match: (w) =>
      hasOrderedWordSeqs(w, [["ALTER", "TABLE"], ["ADD", "COLUMN"]]) &&
      !hasWordSeq(w, ["DEFAULT"]),
    category: "schema_change",
    riskLevel: "low",
    description:
      "Adding a nullable column without a default is a metadata-only change",
    requiresDowntime: false,
    lockImpact: "ACCESS EXCLUSIVE (very brief)",
  },
  {
    match: (w) =>
      hasOrderedWordSeqs(w, [
        ["ALTER", "TABLE"],
        ["ADD", "COLUMN"],
        ["DEFAULT"],
      ]),
    category: "schema_change",
    riskLevel: "medium",
    description:
      "Adding a column with a non-volatile DEFAULT is metadata-only on PG >= 11; a volatile DEFAULT rewrites all rows on all PG versions",
    mitigation:
      "On PG >= 11, non-volatile defaults are fast. For volatile defaults (or PG < 11), add the column nullable, backfill, then set DEFAULT/NOT NULL",
    requiresDowntime: false,
    lockImpact: "ACCESS EXCLUSIVE (metadata-only only for non-volatile defaults on PG >= 11)",
  },
  {
    match: (w) =>
      hasOrderedWordSeqs(w, [
        ["ALTER", "TABLE"],
        ["ALTER", "COLUMN"],
        ["TYPE"],
      ]),
    category: "schema_change",
    riskLevel: "high",
    description: "Changing column type requires rewriting the entire table",
    mitigation:
      "Consider creating a new column, migrating data, then dropping the old one",
    requiresDowntime: true,
    lockImpact: "ACCESS EXCLUSIVE for the entire rewrite",
  },
  {
    match: (w) =>
      hasWordSeq(w, ["CREATE", "INDEX"], ["CONCURRENTLY"]) ||
      hasWordSeq(w, ["CREATE", "UNIQUE", "INDEX"], ["CONCURRENTLY"]),
    category: "locking",
    riskLevel: "high",
    description:
      "CREATE INDEX (non-concurrent) blocks writes to the table for the entire build duration",
    mitigation: "Use CREATE INDEX CONCURRENTLY to avoid blocking writes",
    requiresDowntime: false,
    lockImpact: "SHARE lock on the table (blocks INSERT/UPDATE/DELETE)",
  },
  {
    match: (w) =>
      hasWordSeq(w, ["CREATE", "INDEX", "CONCURRENTLY"]) ||
      hasWordSeq(w, ["CREATE", "UNIQUE", "INDEX", "CONCURRENTLY"]),
    category: "locking",
    riskLevel: "low",
    description:
      "CREATE INDEX CONCURRENTLY allows concurrent writes but takes longer",
    requiresDowntime: false,
    lockImpact: "No blocking locks (uses ShareUpdateExclusiveLock)",
  },
  {
    match: (w) => hasWordSeq(w, ["DROP", "INDEX"], ["CONCURRENTLY"]),
    category: "locking",
    riskLevel: "medium",
    description:
      "DROP INDEX blocks writes briefly. May degrade query performance",
    mitigation:
      "Use DROP INDEX CONCURRENTLY in production, verify no critical queries depend on it",
    requiresDowntime: false,
    lockImpact: "ACCESS EXCLUSIVE (brief)",
  },
  {
    match: (w) =>
      hasWordSeq(w, ["RENAME", "TABLE"]) ||
      hasWordSeq(w, ["RENAME", "COLUMN"]) ||
      hasWordSeq(w, ["RENAME", "TO"]),
    category: "breaking_change",
    riskLevel: "high",
    description:
      "Renaming a table or column will break any application queries referencing the old name",
    mitigation:
      "Create a view with the old name pointing to the new name for backward compatibility",
    requiresDowntime: false,
    lockImpact: "ACCESS EXCLUSIVE (brief)",
  },
  {
    match: (w) => hasOrderedWordSeqs(w, [["DROP", "SCHEMA"], ["CASCADE"]]),
    category: "data_loss",
    riskLevel: "critical",
    description:
      "DROP SCHEMA CASCADE deletes the schema and ALL objects within it",
    mitigation:
      "List all objects in the schema first, verify intent, and back up critical data",
    requiresDowntime: false,
    lockImpact: "ACCESS EXCLUSIVE on all objects in the schema",
  },
];

interface MigrationRisk {
  statement: string;
  statementIndex: number;
  severity: "low" | "medium" | "high" | "critical";
  category: string;
  description: string;
  mitigation?: string | undefined;
}

const RISK_ORDER: Record<"low" | "medium" | "high" | "critical", number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

function tokenizeDdlSubStatements(stmt: string): string[][] {
  const chunks: string[][] = [[]];
  try {
    const tokens = tokenizePgSql(stmt);
    for (const t of tokens) {
      if (t.kind === "semi") {
        chunks.push([]);
      } else if (t.kind === "word") {
        chunks[chunks.length - 1]?.push(t.upper);
      }
    }
    return chunks;
  } catch {
    // [BOUNDARY]: Fall back to regex tokenization on draft DDL; string/comment stripping is bypassed on malformed input.
    const fallbackRe = /[a-zA-Z_][a-zA-Z0-9_]*|;/g;
    let m: RegExpExecArray | null;
    while ((m = fallbackRe.exec(stmt)) !== null) {
      if (m[0] === ";") {
        chunks.push([]);
      } else {
        chunks[chunks.length - 1]?.push(m[0].toUpperCase());
      }
    }
    return chunks;
  }
}

function evaluateStatementRisks(
  stmt: string,
  statementIndex: number,
  lockImpacts: Set<string>,
): {
  risks: MigrationRisk[];
  requiresDowntime: boolean;
  highestRiskLevel: "low" | "medium" | "high" | "critical";
} {
  const risks: MigrationRisk[] = [];
  let requiresDowntime = false;
  let highestRiskLevel: "low" | "medium" | "high" | "critical" = "low";
  const preview = stmt.length > 200 ? stmt.slice(0, 200) + "..." : stmt;
  const subStatements = tokenizeDdlSubStatements(stmt);

  for (const rule of DDL_RISK_RULES) {
    if (!subStatements.some((words) => rule.match(words))) continue;
    risks.push({
      statement: preview,
      statementIndex,
      severity: rule.riskLevel,
      category: rule.category,
      description: rule.description,
      mitigation: rule.mitigation,
    });
    if (rule.requiresDowntime) requiresDowntime = true;
    if (RISK_ORDER[rule.riskLevel] > RISK_ORDER[highestRiskLevel]) {
      highestRiskLevel = rule.riskLevel;
    }
    lockImpacts.add(rule.lockImpact);
  }
  return { risks, requiresDowntime, highestRiskLevel };
}

export function createMigrationRisksTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_migration_risks",
    description:
      "Analyze proposed DDL statements for risks: data loss, lock contention, constraint violations, and breaking changes. Pre-flight check before executing migrations.",
    group: "introspection",
    inputSchema: MigrationRisksSchemaBase,
    outputSchema: MigrationRisksOutputSchema,
    annotations: readOnly("Migration Risks"),
    icons: getToolIcons("introspection", readOnly("Migration Risks")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = MigrationRisksSchema.parse(params);
        if (parsed.statements.length === 0) {
          throw new ValidationError("At least one statement is required");
        }
        if (parsed.schema) {
          await checkSchemaExists(adapter, parsed.schema);
        }

        const risks: MigrationRisk[] = [];
        let requiresDowntime = false;
        let highestRiskLevel: "low" | "medium" | "high" | "critical" = "low";
        const lockImpacts = new Set<string>();

        for (let i = 0; i < parsed.statements.length; i++) {
          const evalResult = evaluateStatementRisks(
            parsed.statements[i] ?? "",
            i,
            lockImpacts,
          );
          risks.push(...evalResult.risks);
          if (evalResult.requiresDowntime) requiresDowntime = true;
          if (
            RISK_ORDER[evalResult.highestRiskLevel] >
            RISK_ORDER[highestRiskLevel]
          ) {
            highestRiskLevel = evalResult.highestRiskLevel;
          }
        }

        return {
          success: true,
          ...(risks.length > 0 ? { risks } : {}),
          summary: {
            totalStatements: parsed.statements.length,
            totalRisks: risks.length,
            highestSeverity: highestRiskLevel,
            requiresDowntime,
            estimatedLockImpact:
              lockImpacts.size > 0 ? [...lockImpacts].join("; ") : "None",
          },
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_migration_risks",
        });
      }
    },
  };
}
