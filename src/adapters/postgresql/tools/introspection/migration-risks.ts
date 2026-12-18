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

/** DDL patterns and their associated risks */
const DDL_RISK_PATTERNS: {
  pattern: RegExp;
  category: string;
  riskLevel: "low" | "medium" | "high" | "critical";
  description: string;
  mitigation?: string;
  requiresDowntime: boolean;
  lockImpact: string;
}[] = [
  {
    pattern: /\bDROP\s+TABLE\b/i,
    category: "data_loss",
    riskLevel: "critical",
    description: "DROP TABLE permanently deletes the table and all its data",
    mitigation:
      "Back up the table first (pg_dump_table), verify no active references",
    requiresDowntime: false,
    lockImpact: "ACCESS EXCLUSIVE on the table",
  },
  {
    pattern: /\bTRUNCATE\b/i,
    category: "data_loss",
    riskLevel: "critical",
    description: "TRUNCATE removes all rows from the table",
    mitigation: "Verify you intend to delete all data, check CASCADE effects",
    requiresDowntime: false,
    lockImpact: "ACCESS EXCLUSIVE on the table",
  },
  {
    pattern: /\bDROP\s+COLUMN\b/i,
    category: "data_loss",
    riskLevel: "high",
    description: "DROP COLUMN permanently removes the column and its data",
    mitigation:
      "Back up the column data first, verify no application dependencies",
    requiresDowntime: false,
    lockImpact: "ACCESS EXCLUSIVE on the table",
  },
  {
    pattern: /\bALTER\s+(?:TABLE|COLUMN)\b.*\bSET\s+NOT\s+NULL\b/i,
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
    pattern: /\bALTER\s+TABLE\b[^;]{0,2000}\bADD\s+(?:CONSTRAINT\b[^;]{0,500}\b)?FOREIGN\s+KEY\b/i,
    category: "constraint",
    riskLevel: "medium",
    description: "Adding a foreign key requires validating all existing rows",
    mitigation:
      "Use NOT VALID to skip validation, then VALIDATE CONSTRAINT separately",
    requiresDowntime: false,
    lockImpact: "SHARE ROW EXCLUSIVE on both tables",
  },
  {
    pattern: /\bCREATE\s+TABLE\b(?!\s+IF\s+NOT\s+EXISTS)/i,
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
    pattern: /\bALTER\s+TABLE\b[^;]{0,2000}\bADD\s+COLUMN\b/i,
    category: "schema_change",
    riskLevel: "low",
    description:
      "Adding a nullable column without a default is a metadata-only change",
    requiresDowntime: false,
    lockImpact: "ACCESS EXCLUSIVE (very brief)",
  },
  {
    pattern: /\bALTER\s+TABLE\b[^;]{0,2000}\bADD\s+COLUMN\b[^;]{0,1000}\bDEFAULT\b/i,
    category: "schema_change",
    riskLevel: "medium",
    description:
      "Adding a column with a volatile DEFAULT may require rewriting all rows (PG < 11) or is metadata-only (PG >= 11)",
    mitigation:
      "On PG >= 11, this is usually fast. On older versions, consider adding without default then updating",
    requiresDowntime: false,
    lockImpact: "ACCESS EXCLUSIVE (metadata-only on PG >= 11)",
  },
  {
    pattern: /\bALTER\s+TABLE\b[^;]{0,2000}\bALTER\s+COLUMN\b[^;]{0,1000}\bTYPE\b/i,
    category: "schema_change",
    riskLevel: "high",
    description: "Changing column type requires rewriting the entire table",
    mitigation:
      "Consider creating a new column, migrating data, then dropping the old one",
    requiresDowntime: true,
    lockImpact: "ACCESS EXCLUSIVE for the entire rewrite",
  },
  {
    pattern: /\bCREATE\s+INDEX\b(?!\s+CONCURRENTLY)/i,
    category: "locking",
    riskLevel: "high",
    description:
      "CREATE INDEX (non-concurrent) blocks writes to the table for the entire build duration",
    mitigation: "Use CREATE INDEX CONCURRENTLY to avoid blocking writes",
    requiresDowntime: false,
    lockImpact: "SHARE lock on the table (blocks INSERT/UPDATE/DELETE)",
  },
  {
    pattern: /\bCREATE\s+INDEX\s+CONCURRENTLY\b/i,
    category: "locking",
    riskLevel: "low",
    description:
      "CREATE INDEX CONCURRENTLY allows concurrent writes but takes longer",
    requiresDowntime: false,
    lockImpact: "No blocking locks (uses ShareUpdateExclusiveLock)",
  },
  {
    pattern: /\bDROP\s+INDEX\b(?!\s+CONCURRENTLY)/i,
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
    pattern: /\bRENAME\s+(?:TABLE|COLUMN|TO)\b/i,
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
    pattern: /\bDROP\s+SCHEMA\b.*\bCASCADE\b/i,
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

function normalizeDdlForRiskScan(stmt: string): string {
  try {
    const tokens = tokenizePgSql(stmt);
    return tokens.map((t) => (t.kind === "string" ? "_" : t.raw)).join(" ");
  } catch {
    return stmt;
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
  const normalized = normalizeDdlForRiskScan(stmt);

  for (const pattern of DDL_RISK_PATTERNS) {
    if (!pattern.pattern.test(normalized)) continue;
    risks.push({
      statement: preview,
      statementIndex,
      severity: pattern.riskLevel,
      category: pattern.category,
      description: pattern.description,
      mitigation: pattern.mitigation,
    });
    if (pattern.requiresDowntime) requiresDowntime = true;
    if (RISK_ORDER[pattern.riskLevel] > RISK_ORDER[highestRiskLevel]) {
      highestRiskLevel = pattern.riskLevel;
    }
    lockImpacts.add(pattern.lockImpact);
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
