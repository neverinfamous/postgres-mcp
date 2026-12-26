/**
 * postgres-mcp — Shared Tool/Resource Telemetry & Cardinality Helpers
 *
 * [INTENT]: Single source of truth shared across `mcp-registry.ts`,
 * `codemode/api/group-api.ts`, `audit/interceptor.ts`, and server bootstrap
 * for eager catalog pre-registration, zero-arg prompt-token guards,
 * URI cardinality normalization, and un-audited Code Mode/direct tool metrics.
 */

import { performance } from "node:perf_hooks";
import type { DatabaseAdapter } from "./database-adapter.js";
import type {
  PoolStats,
  RequestContext,
  ToolDefinition,
} from "../types/index.js";
import { PostgresMcpError } from "../types/errors.js";
import { ErrorCategory } from "../types/error-types.js";
import { InsufficientScopeError, isOAuthError } from "../auth/errors.js";
import { findSuggestion } from "../utils/error-suggestions.js";
import { isRecord } from "../utils/type-guards.js";
import {
  estimateJsonTokens,
  estimateToolErrorTokens,
  estimateToolResultTokens,
} from "../utils/tokens.js";
import { metrics } from "../observability/index.js";

const BUILT_IN_SERVER_RESOURCE_URIS = [
  "postgres://metrics",
  "postgres://help",
  "postgres://audit",
] as const;

/**
 * Strip `?query` and `#fragment` suffixes from resource URIs before recording
 * Prometheus label series so dynamic parameters never explode cardinality.
 */
export function normalizeResourceMetricUri(uri: string): string {
  const qIdx = uri.indexOf("?");
  const hIdx = uri.indexOf("#");
  let end = uri.length;
  if (qIdx !== -1 && qIdx < end) end = qIdx;
  if (hIdx !== -1 && hIdx < end) end = hIdx;
  return end === uri.length ? uri : uri.slice(0, end);
}

/**
 * Estimate prompt/input tokens for a tool invocation, returning `0` for
 * `undefined`, `null`, or empty `{}` SDK envelopes on zero-argument tools.
 */
export function estimateToolInputTokens(args: unknown): number {
  if (args === undefined || args === null) return 0;
  if (isRecord(args)) {
    for (const k in args) {
      if (Object.hasOwn(args, k)) return estimateJsonTokens(args);
    }
    return 0;
  }
  return estimateJsonTokens(args);
}

/**
 * Infer canonical `MetricErrorCategory` from a thrown error or `{ success: false }` payload.
 * [INVARIANT]: Checks `InsufficientScopeError` (`AUTHORIZATION`) ahead of generic
 * `OAuthError` (`AUTHENTICATION`) and base `PostgresMcpError`.
 */
export function inferToolErrorCategory(errOrResult: unknown): string | undefined {
  if (errOrResult instanceof InsufficientScopeError) {
    return ErrorCategory.AUTHORIZATION;
  }
  if (isOAuthError(errOrResult)) {
    return ErrorCategory.AUTHENTICATION;
  }
  if (errOrResult instanceof PostgresMcpError) {
    return errOrResult.category;
  }
  if (isRecord(errOrResult) && typeof errOrResult["category"] === "string") {
    return errOrResult["category"];
  }
  if (errOrResult instanceof Error) {
    return findSuggestion(errOrResult.message)?.category;
  }
  return undefined;
}

function hasGetPool(
  adapter: DatabaseAdapter,
): adapter is DatabaseAdapter & {
  getPool: () => { getStats: () => PoolStats } | null;
} {
  return "getPool" in adapter && typeof adapter.getPool === "function";
}

/**
 * Pre-register all adapter tools (derived dynamically from `getToolDefinitions()`),
 * all static adapter & built-in server resources, and the live `pg.Pool` provider.
 * [INVARIANT]: Called eagerly at server startup (before the first HTTP `/mcp`
 * session connects) so `/metrics` never renders empty on cold start and filtered
 * Code Mode inner tools always initialize at `0` for Datadog `monotonic_diff`.
 */
export function preRegisterAdapterCatalog(adapter: DatabaseAdapter): void {
  if (typeof adapter.getToolDefinitions === "function") {
    const toolNames = adapter.getToolDefinitions().map((t) => t.name);
    metrics.preRegisterTools(toolNames);
  }

  const adapterResources =
    typeof adapter.getResourceDefinitions === "function"
      ? adapter
          .getResourceDefinitions()
          .map((r) => normalizeResourceMetricUri(r.uri))
      : [];
  metrics.preRegisterResources([
    ...adapterResources,
    ...BUILT_IN_SERVER_RESOURCE_URIS,
  ]);

  if (hasGetPool(adapter)) {
    metrics.setPoolStatsProvider(() => adapter.getPool()?.getStats() ?? null);
  }
}

/**
 * Execute a tool handler and record direct/inner-tool metrics when `AuditInterceptor`
 * is not enabled (`--audit-log` omitted).
 */
export async function executeWithToolMetrics(
  toolName: string,
  args: unknown,
  fn: () => Promise<unknown>,
): Promise<unknown> {
  const start = performance.now();
  const inputTokens = estimateToolInputTokens(args);
  try {
    const result = await fn();
    const failed = isRecord(result) && result["success"] === false;
    const errCat = failed ? inferToolErrorCategory(result) : undefined;
    metrics.recordToolCall(
      toolName,
      Math.round(performance.now() - start),
      !failed,
      inputTokens,
      estimateToolResultTokens(result) ?? 0,
      errCat,
    );
    return result;
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    metrics.recordToolCall(
      toolName,
      Math.round(performance.now() - start),
      false,
      inputTokens,
      estimateToolErrorTokens(errMsg),
      inferToolErrorCategory(err),
    );
    throw err;
  }
}

/**
 * Convenience wrapper for executing a `ToolDefinition` with fallback metrics.
 */
export async function executeToolDefinitionWithMetrics(
  tool: ToolDefinition,
  args: unknown,
  context: RequestContext,
): Promise<unknown> {
  return executeWithToolMetrics(tool.name, args, () =>
    tool.handler(args, context),
  );
}
