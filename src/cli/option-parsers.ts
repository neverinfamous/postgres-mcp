/**
 * postgres-mcp - CLI Option Parsers
 *
 * Fail-closed primitive parsers and enum/boolean/port resolvers shared by
 * CLI configuration builders.
 */

import type { TransportType } from "../types/index.js";
import { ValidationError } from "../types/index.js";
import {
  sanitizeLogText,
  stripUnsafeControlChars,
} from "../utils/log-sanitizer.js";

export type CliLogLevel =
  | "debug"
  | "info"
  | "notice"
  | "warning"
  | "error"
  | "critical"
  | "alert"
  | "emergency";

export const VALID_LOG_LEVELS: ReadonlySet<string> = new Set([
  "debug",
  "info",
  "notice",
  "warning",
  "error",
  "critical",
  "alert",
  "emergency",
]);

export const VALID_TRANSPORTS: ReadonlySet<string> = new Set(["stdio", "http"]);

function isCliLogLevel(val: string): val is CliLogLevel {
  return VALID_LOG_LEVELS.has(val);
}

function isTransportType(val: string): val is TransportType {
  return VALID_TRANSPORTS.has(val);
}

const POSITIVE_INT_RE = /^[1-9]\d*$/;
const NON_NEGATIVE_INT_RE = /^(?:0|[1-9]\d*)$/;

export interface IntBounds {
  min?: number;
  max?: number;
}

export const TRUST_PROXY_HOPS_BOUNDS = {
  min: 1,
  max: 100,
} as const satisfies IntBounds;

/**
 * [INTENT]: Parse a non-negative (or positive when min >= 1) integer string with strict bounds checking.
 * [INVARIANT]: Rejects leading zeros, decimals, scientific notation, signs,
 * whitespace-only inputs, and unsafe integers so CLI/env numbers fail closed.
 */
export function parseStrictCliInt(
  raw: string,
  label = "integer option",
  bounds?: IntBounds,
): number {
  const min = bounds?.min ?? 0;
  const max = bounds?.max;
  const trimmed = raw.trim();
  const intRe = min >= 1 ? POSITIVE_INT_RE : NON_NEGATIVE_INT_RE;
  if (!intRe.test(trimmed)) {
    const kind = min >= 1 ? "positive integer" : "non-negative integer";
    throw new ValidationError(
      `Invalid ${label}: '${sanitizeLogText(raw)}' (expected ${kind})`,
    );
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num)) {
    throw new ValidationError(`Out-of-range ${label}`);
  }
  if (num < min || (max !== undefined && num > max)) {
    const rangeMsg =
      max !== undefined
        ? `expected integer between ${String(min)} and ${String(max)}`
        : `expected integer >= ${String(min)}`;
    throw new ValidationError(
      `Out-of-range ${label}: ${String(num)} (${rangeMsg})`,
    );
  }
  return num;
}

export const MAX_CLI_PATH_LENGTH = 4096;

/**
 * [BOUNDARY]: Validate raw CLI/env file paths before `.trim()` so oversized
 * inputs and C0/DEL/C1/BiDi control characters fail closed consistently.
 */
export function getInvalidRawCliPathReason(raw: string): string | undefined {
  if (raw.length > MAX_CLI_PATH_LENGTH) {
    return `exceeds ${String(MAX_CLI_PATH_LENGTH)} character limit`;
  }
  if (stripUnsafeControlChars(raw) !== raw) {
    return "contains control characters";
  }
  return undefined;
}

/**
 * [BOUNDARY]: Fail-closed wrapper around `getInvalidRawCliPathReason` that
 * throws `ValidationError` before `.trim()` can strip control characters.
 */
export function validateRawCliPath(
  raw: string | undefined,
  label: string,
): void {
  if (raw === undefined) return;
  const reason = getInvalidRawCliPathReason(raw);
  if (reason !== undefined) {
    throw new ValidationError(`Invalid ${label}: ${reason}`);
  }
}

/**
 * [BOUNDARY]: Reject explicit blank/whitespace-only CLI flags fail-closed
 * while leaving omitted (`undefined`) options untouched.
 */
export function rejectBlankCliOption(
  value: string | undefined,
  flagName: string,
): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === "") {
    throw new ValidationError(
      `Invalid ${flagName}: must be a non-empty value`,
    );
  }
  return trimmed;
}

/** Treat undefined or whitespace-only optional env var values as unset. */
export function nonEmptyEnv(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed !== "" ? trimmed : undefined;
}

/**
 * Resolve and validate log level from CLI flag or `LOG_LEVEL` env var (fail-closed).
 */
export function resolveLogLevelOption(
  raw: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): CliLogLevel | undefined {
  const candidate = raw ?? env["LOG_LEVEL"];
  if (candidate === undefined) return undefined;
  const normalized = candidate.trim().toLowerCase();
  if (normalized === "" && raw === undefined) return undefined;
  if (!isCliLogLevel(normalized)) {
    const label = raw !== undefined ? "--log-level" : "LOG_LEVEL";
    throw new ValidationError(
      `Invalid ${label}: '${sanitizeLogText(candidate)}' (expected one of: ${[...VALID_LOG_LEVELS].join(", ")})`,
    );
  }
  return normalized;
}

/**
 * Resolve and validate transport type from CLI flag or `MCP_TRANSPORT` env var (fail-closed).
 */
export function resolveTransportOption(
  raw: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): TransportType {
  const candidate = raw ?? env["MCP_TRANSPORT"];
  if (candidate === undefined) return "stdio";
  const normalized = candidate.trim().toLowerCase();
  if (normalized === "" && raw === undefined) return "stdio";
  if (!isTransportType(normalized)) {
    const label = raw !== undefined ? "--transport" : "MCP_TRANSPORT";
    throw new ValidationError(
      `Invalid ${label}: '${sanitizeLogText(candidate)}' (expected 'stdio' or 'http')`,
    );
  }
  return normalized;
}

/**
 * Resolve and validate `--metrics-export` / `MCP_METRICS_EXPORT` (fail-closed).
 */
export function resolveMetricsExportOption(
  raw: boolean | string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): "prometheus" | undefined {
  if (typeof raw === "string" && raw.trim() === "") {
    throw new ValidationError(
      "Invalid --metrics-export: must be 'prometheus', 'true', 'false', '1', or '0'",
    );
  }
  const candidate = raw ?? env["MCP_METRICS_EXPORT"];
  if (candidate === undefined || candidate === false) return undefined;
  if (candidate === true) return "prometheus";
  const normalized = candidate.trim().toLowerCase();
  if (normalized === "" || normalized === "false" || normalized === "0") {
    return undefined;
  }
  if (
    normalized === "prometheus" ||
    normalized === "true" ||
    normalized === "1"
  ) {
    return "prometheus";
  }
  const label = raw !== undefined ? "--metrics-export" : "MCP_METRICS_EXPORT";
  throw new ValidationError(
    `Invalid ${label}: '${sanitizeLogText(candidate)}' (expected 'prometheus', 'true', 'false', '1', or '0')`,
  );
}

/**
 * Fail-closed boolean environment variable parser.
 * Accepts "true"/"1" -> true, "false"/"0" -> false, "" -> undefined; rejects invalid values.
 */
export function parseStrictEnvBoolean(
  raw: string | undefined,
  envVarName: string,
): boolean | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "") {
    return undefined;
  }
  if (normalized === "false" || normalized === "0") {
    return false;
  }
  if (normalized === "true" || normalized === "1") {
    return true;
  }
  throw new ValidationError(
    `Invalid boolean value for ${envVarName}: '${sanitizeLogText(raw)}' (expected 'true', 'false', '1', or '0')`,
  );
}

/**
 * Parse a TCP port string within `[1, 65535]`, returning `fallback` when unset/blank.
 */
export function parsePortOrDefault(
  raw: string | undefined,
  fallback: number,
  label = "port",
): number {
  if (!raw || raw.trim() === "") return fallback;
  return parseStrictCliInt(raw, label, { min: 1, max: 65535 });
}
