/**
 * postgres-mcp - SSoT Verifier Code Mode Wrapper Constants
 *
 * [INTENT]: Leaf constants module shared by `verify-ssot-checks.ts`,
 * `verify-ssot-io.ts`, and `verify-ssot.ts` without introducing circular
 * runtime imports.
 * [BOUNDARY]: Native-Node TypeScript type-stripping compatible (no enums/param props).
 */

// [INVARIANT]: Intentional cross-group delegation wrappers exposed on `PgApi` in `src/codemode/api/index.ts`.
export const CROSS_GROUP_WRAPPERS: Readonly<Record<string, readonly { group: string; method: string }[]>> = {
  pg_replication_status: [{ group: "monitoring", method: "replicationStatus" }],
  pg_recovery_status: [{ group: "monitoring", method: "recoveryStatus" }],
};

// [INVARIANT]: Intentional hand-wired helper methods exposed on `PgApi` groups in `src/codemode/api/group-api.ts` (`text`) and `src/codemode/api/performance-wrappers.ts` (`performance`).
export const HAND_WIRED_GROUP_METHODS: Readonly<Record<string, readonly string[]>> = {
  text: ["soundex", "metaphone"],
  performance: ["blockingQueries", "longRunningQueries", "runningQueries", "analyzeTable"],
};
