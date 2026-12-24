/**
 * postgres-mcp — Audit Interceptor
 *
 * Wraps tool execution to produce audit entries for all tool
 * invocations. Write/admin tools are always logged; read-scoped
 * tools are logged only when `--audit-reads` is enabled.
 *
 * Each entry includes a `tokenEstimate` (~3 bytes per token for JSON payloads)
 * computed from the serialized result size.
 *
 * When a BackupManager is provided, captures pre-mutation
 * snapshots of target objects before destructive tool execution.
 *
 * The interceptor is injected into `registerSingleTool()` in `src/adapters/mcp-registry.ts`
 * (invoked via `DatabaseAdapter.registerTools()`) so all registered handlers are audited.
 */

import { performance } from "node:perf_hooks";
import type { AuditLogger } from "./logger.js";
import type { BackupManager, SnapshotQueryAdapter } from "./backup-manager.js";
import type { AuditCategory } from "./types.js";
import { getAuthContext } from "../auth/auth-context.js";
import { getRequiredScope } from "../auth/scope-map.js";
import { isRecord } from "../utils/type-guards.js";
import {
  redactSensitiveValue,
  sanitizeLogText,
} from "../utils/log-sanitizer.js";
import {
  estimateJsonTokens,
  estimatePayloadTokens,
} from "../utils/tokens.js";
import { metrics } from "../observability/index.js";
import {
  estimateToolInputTokens,
  inferToolErrorCategory,
} from "../adapters/mcp-metrics-helpers.js";

/**
 * Audit interceptor interface — used by `registerSingleTool()` in `src/adapters/mcp-registry.ts`.
 */
export interface AuditInterceptor {
  /**
   * Wrap a tool invocation with audit logging.
   * Returns the tool result unchanged; re-throws any errors.
   *
   * @param toolName  MCP tool name
   * @param args      Tool input arguments
   * @param requestId Request ID from RequestContext
   * @param fn        The actual tool handler to execute
   * @param options   Optional configuration: `logAs` records Code Mode provenance in `AuditEntry.caller` without overriding `tool`/metrics, and `skipSnapshot` suppresses pre-mutation snapshot capture
   */
  around<T>(
    toolName: string,
    args: unknown,
    requestId: string,
    fn: () => Promise<T>,
    options?: { logAs?: string; skipSnapshot?: boolean },
  ): Promise<T>;
}

/**
 * Write/admin scopes are always audited.
 * Read scope is audited only when `auditReads` is enabled.
 */
const ALWAYS_AUDITED_SCOPES = new Set(["write", "admin"]);

function scopeToCategory(scope: string): AuditCategory {
  if (scope === "admin") return "admin";
  if (scope === "read") return "read";
  return "write";
}

// Overhead tokens for the `,"_meta":{"tokenEstimate":0}` envelope (~28 bytes / 3 chars-per-token).
const META_ENVELOPE_TOKEN_OVERHEAD = 10;

function computeTokenEstimate(result: unknown): number | undefined {
  if (result === undefined) return undefined;
  try {
    if (isRecord(result)) {
      return estimateJsonTokens(result) + META_ENVELOPE_TOKEN_OVERHEAD;
    }
    return estimatePayloadTokens(result);
  } catch {
    return undefined;
  }
}

function computeErrorTokenEstimate(error: string): number {
  return estimateJsonTokens({
    success: false,
    error,
    code: "INTERNAL_ERROR",
    category: "internal",
    recoverable: false,
    _meta: { tokenEstimate: 0 },
  });
}

interface LogInvocationParams {
  auditLogger: AuditLogger;
  isReadScope: boolean;
  requestId: string;
  toolName: string;
  caller: string | undefined;
  scope: string;
  durationMs: number;
  success: boolean;
  error: string | undefined;
  errorCategory: string | undefined;
  args: unknown;
  backupRef: string | undefined;
  inputTokens: number;
  tokenEstimate: number | undefined;
}

function sanitizeAuditArgs(
  rawArgs: unknown,
  redactAll: boolean,
): Record<string, unknown> | undefined {
  if (redactAll || !isRecord(rawArgs)) {
    return undefined;
  }
  const scrubbed = redactSensitiveValue(rawArgs);
  return isRecord(scrubbed) ? scrubbed : undefined;
}

function writeAuditEntry(p: LogInvocationParams): void {
  const authCtx = getAuthContext();
  const safeError = p.error !== undefined ? sanitizeLogText(p.error) : undefined;
  const subClaim = authCtx?.claims?.sub;
  const clientIdClaim = authCtx?.claims?.client_id;
  const rawUser =
    typeof subClaim === "string" && subClaim.trim() !== ""
      ? subClaim
      : typeof clientIdClaim === "string" && clientIdClaim.trim() !== ""
        ? clientIdClaim
        : null;
  const resolvedUser = rawUser !== null ? sanitizeLogText(rawUser) : null;
  if (p.isReadScope) {
    p.auditLogger.log({
      timestamp: new Date().toISOString(),
      requestId: p.requestId,
      tool: p.toolName,
      ...(p.caller !== undefined ? { caller: p.caller } : {}),
      category: "read",
      scope: p.scope,
      durationMs: p.durationMs,
      success: p.success,
      error: safeError,
      ...(p.errorCategory !== undefined ? { errorCategory: p.errorCategory } : {}),
      ...(p.inputTokens > 0 ? { inputTokens: p.inputTokens } : {}),
      tokenEstimate: p.tokenEstimate,
    });
    return;
  }
  const safeArgs = sanitizeAuditArgs(p.args, p.auditLogger.config.redact);
  p.auditLogger.log({
    timestamp: new Date().toISOString(),
    requestId: p.requestId,
    tool: p.toolName,
    ...(p.caller !== undefined ? { caller: p.caller } : {}),
    category: scopeToCategory(p.scope),
    scope: p.scope,
    user: resolvedUser,
    scopes: authCtx?.scopes ?? [],
    durationMs: p.durationMs,
    success: p.success,
    error: safeError,
    ...(p.errorCategory !== undefined ? { errorCategory: p.errorCategory } : {}),
    args: safeArgs,
    backup: p.backupRef,
    ...(p.inputTokens > 0 ? { inputTokens: p.inputTokens } : {}),
    tokenEstimate: p.tokenEstimate,
  });
}

async function capturePreMutationSnapshotIfNeeded(
  shouldAudit: boolean,
  backupManager: BackupManager | undefined,
  queryAdapter: SnapshotQueryAdapter | undefined,
  toolName: string,
  args: unknown,
  requestId: string,
  logAs: string | undefined,
): Promise<string | undefined> {
  if (
    !shouldAudit ||
    !backupManager ||
    !queryAdapter ||
    !backupManager.shouldSnapshot(toolName)
  ) {
    return undefined;
  }
  try {
    return await backupManager.createSnapshot(
      toolName,
      isRecord(args) ? args : {},
      requestId,
      queryAdapter,
      logAs,
    );
  } catch (err) {
    // Snapshot failure must not block tool execution
    const msg = sanitizeLogText(err instanceof Error ? err.message : String(err));
    process.stderr.write(
      `[audit-interceptor] failed to capture pre-mutation snapshot for ${sanitizeLogText(toolName)}: ${msg}\n`,
    );
    return undefined;
  }
}

function recordOutcomeAndAudit(params: {
  auditLogger: AuditLogger;
  shouldAudit: boolean;
  scope: string;
  requestId: string;
  toolName: string;
  logAs: string | undefined;
  durationMs: number;
  success: boolean;
  error: string | undefined;
  errorCategory: string | undefined;
  args: unknown;
  backupRef: string | undefined;
  inputTokens: number;
  tokenEstimate: number | undefined;
}): void {
  // [INVARIANT]: Always attribute metrics to canonical `params.toolName`;
  // `params.logAs` records Code Mode provenance in `AuditEntry.caller` only.
  metrics.recordToolCall(
    params.toolName,
    params.durationMs,
    params.success,
    params.inputTokens,
    params.tokenEstimate ?? 0,
    params.errorCategory,
  );
  if (!params.shouldAudit) return;
  metrics.trackLocalRequestId(params.requestId, params.toolName);
  const caller =
    params.logAs !== undefined && params.logAs !== params.toolName
      ? params.logAs
      : undefined;
  writeAuditEntry({
    auditLogger: params.auditLogger,
    isReadScope: params.scope === "read",
    requestId: params.requestId,
    toolName: params.toolName,
    caller,
    scope: params.scope,
    durationMs: params.durationMs,
    success: params.success,
    error: params.error,
    errorCategory: params.errorCategory,
    args: params.args,
    backupRef: params.backupRef,
    inputTokens: params.inputTokens,
    tokenEstimate: params.tokenEstimate,
  });
}

/**
 * Create an audit interceptor bound to the given logger.
 *
 * @param auditLogger  The JSONL audit logger
 * @param backupManager Optional backup manager for pre-mutation snapshots
 * @param queryAdapter  Optional query adapter for snapshot DDL capture
 */
export function createAuditInterceptor(
  auditLogger: AuditLogger,
  backupManager?: BackupManager,
  queryAdapter?: SnapshotQueryAdapter,
): AuditInterceptor {
  const auditReads = auditLogger.config.auditReads;

  return {
    async around<T>(
      toolName: string,
      args: unknown,
      requestId: string,
      fn: () => Promise<T>,
      options?: { logAs?: string; skipSnapshot?: boolean },
    ): Promise<T> {
      const scope = getRequiredScope(toolName);
      const shouldAudit = ALWAYS_AUDITED_SCOPES.has(scope) || auditReads;
      const start = performance.now();
      let success = true;
      let error: string | undefined;
      let errorCategory: string | undefined;
      let tokenEstimate: number | undefined;
      const inputTokens = estimateToolInputTokens(args);

      const backupRef =
        options?.skipSnapshot === true
          ? undefined
          : await capturePreMutationSnapshotIfNeeded(
              shouldAudit,
              backupManager,
              queryAdapter,
              toolName,
              args,
              requestId,
              options?.logAs,
            );

      try {
        const result = await fn();
        if (isRecord(result) && result["success"] === false) {
          success = false;
          if (typeof result["error"] === "string") error = result["error"];
          errorCategory = inferToolErrorCategory(result);
        }
        tokenEstimate = computeTokenEstimate(result);
        return result;
      } catch (err) {
        success = false;
        error = err instanceof Error ? err.message : String(err);
        errorCategory = inferToolErrorCategory(err);
        tokenEstimate = computeErrorTokenEstimate(error);
        throw err;
      } finally {
        try {
          recordOutcomeAndAudit({
            auditLogger,
            shouldAudit,
            scope,
            requestId,
            toolName,
            logAs: options?.logAs,
            durationMs: Math.round(performance.now() - start),
            success,
            error,
            errorCategory,
            args,
            backupRef,
            inputTokens,
            tokenEstimate,
          });
        } catch (auditErr) {
          const msg = sanitizeLogText(auditErr instanceof Error ? auditErr.message : String(auditErr));
          process.stderr.write(
            `[audit-interceptor] failed to record audit outcome for ${sanitizeLogText(toolName)}: ${msg}\n`,
          );
        }
      }
    },
  };
}
