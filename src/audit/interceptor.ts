/**
 * postgres-mcp — Audit Interceptor
 *
 * Wraps tool execution to produce audit entries for all tool
 * invocations. Write/admin tools are always logged; read-scoped
 * tools are logged only when `--audit-reads` is enabled.
 *
 * Each entry includes a `tokenEstimate` (~4 bytes per token)
 * computed from the serialized result size.
 *
 * When a BackupManager is provided, captures pre-mutation
 * snapshots of target objects before destructive tool execution.
 *
 * The interceptor is injected into `DatabaseAdapter.registerTool()`
 * so that all 248 tool handlers are audited without per-handler changes.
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

/**
 * Audit interceptor interface — used by `DatabaseAdapter.registerTool()`.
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
   * @param options   Optional configuration, such as overriding the recorded tool name
   */
  around<T>(
    toolName: string,
    args: unknown,
    requestId: string,
    fn: () => Promise<T>,
    options?: { logAs?: string },
  ): Promise<T>;
}

/**
 * Write/admin scopes are always audited.
 * Read scope is audited only when `auditReads` is enabled.
 */
const ALWAYS_AUDITED_SCOPES = new Set(["write", "admin"]);

/**
 * Map a scope string to an AuditCategory.
 */
function scopeToCategory(scope: string): AuditCategory {
  if (scope === "admin") return "admin";
  if (scope === "read") return "read";
  return "write";
}

function computeTokenEstimate(result: unknown): number | undefined {
  if (typeof result === "object" && result !== null) {
    try {
      const json = JSON.stringify({ ...result, _meta: { tokenEstimate: 0 } });
      return Math.ceil(Buffer.byteLength(json, "utf8") / 4);
    } catch {
      return undefined;
    }
  }
  if (typeof result === "string") {
    return Math.ceil(Buffer.byteLength(result, "utf8") / 4);
  }
  return undefined;
}

function computeErrorTokenEstimate(error: string): number {
  const enriched = JSON.stringify({
    success: false,
    error,
    code: "INTERNAL_ERROR",
    category: "internal",
    recoverable: false,
    _meta: { tokenEstimate: 0 },
  });
  return Math.ceil(Buffer.byteLength(enriched, "utf8") / 4);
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
  args: unknown;
  backupRef: string | undefined;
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
    user: authCtx?.claims?.sub ?? null,
    scopes: authCtx?.scopes ?? [],
    durationMs: p.durationMs,
    success: p.success,
    error: safeError,
    args: safeArgs,
    backup: p.backupRef,
    tokenEstimate: p.tokenEstimate,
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
      options?: { logAs?: string },
    ): Promise<T> {
      const scope = getRequiredScope(toolName);
      if (!ALWAYS_AUDITED_SCOPES.has(scope) && !auditReads) {
        return fn();
      }

      const start = performance.now();
      let success = true;
      let error: string | undefined;
      let backupRef: string | undefined;
      let tokenEstimate: number | undefined;

      if (
        backupManager &&
        queryAdapter &&
        backupManager.shouldSnapshot(toolName)
      ) {
        try {
          backupRef = await backupManager.createSnapshot(
            toolName,
            isRecord(args) ? args : {},
            requestId,
            queryAdapter,
            options?.logAs,
          );
        } catch {
          // Snapshot failure must not block tool execution
        }
      }

      try {
        const result = await fn();
        if (isRecord(result) && result["success"] === false) {
          success = false;
          if (typeof result["error"] === "string") {
            error = result["error"];
          }
        }
        tokenEstimate = computeTokenEstimate(result);
        return result;
      } catch (err) {
        success = false;
        error = err instanceof Error ? err.message : String(err);
        tokenEstimate = computeErrorTokenEstimate(error);
        throw err;
      } finally {
        const caller =
          options?.logAs !== undefined && options.logAs !== toolName
            ? options.logAs
            : undefined;
        writeAuditEntry({
          auditLogger,
          isReadScope: scope === "read",
          requestId,
          toolName,
          caller,
          scope,
          durationMs: Math.round(performance.now() - start),
          success,
          error,
          args,
          backupRef,
          tokenEstimate,
        });
      }
    },
  };
}
