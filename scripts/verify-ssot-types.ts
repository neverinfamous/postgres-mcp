/**
 * postgres-mcp - SSoT Verifier Shared Types
 *
 * [INTENT]: Native-Node TypeScript type-stripping compatible module housing shared
 * type/interface contracts for `scripts/verify-ssot*.ts`.
 * [BOUNDARY]: Type-only exports (zero runtime code, enums, or parameter properties).
 */

export type ParsedVerifyArgs =
  | { ok: true; json: boolean; outputPath: string | undefined }
  | { ok: false; error: string };

export interface ExpectedSsotCounts {
  totalTools?: number;
  groups?: number;
  metaGroups?: number;
  prompts?: number;
  resources?: number;
  baselineTables?: number;
  checklists?: number;
}

export interface StaleCountHit {
  file: string;
  line: number;
  match: string;
}

export interface SuiteParityReport {
  fileCount: number;
  missingTools: string[];
  unresolvedCalls: string[];
  staleCounts: StaleCountHit[];
  strictDirectProbes: StaleCountHit[];
  relaxedCodeModeProbes: StaleCountHit[];
  unresolvedRefs: StaleCountHit[];
  tempObjectPrefixDrift: StaleCountHit[];
}

export interface DocParityReport {
  missingFile: boolean;
  missingTools: string[];
  unknownTools: string[];
  staleCounts: StaleCountHit[];
}

export interface VerifySsotReport {
  ok: boolean;
  totalTools: number;
  groups: number;
  metaGroups: number;
  prompts: number;
  resources: number;
  promptNames: string[];
  resourceUris: string[];
  duplicateTools: string[];
  brokenAliases: string[];
  brokenExamples: string[];
  suiteFileCountMismatch: boolean;
  missingSourcePaths: string[];
  suites: Record<string, SuiteParityReport>;
  docs: Record<string, DocParityReport>;
}
