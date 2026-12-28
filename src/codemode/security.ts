/**
 * postgres-mcp - Code Mode Security
 *
 * [BOUNDARY]: AST-backed input validation, bounded per-client rate limiting, result byte
 * capping, and secret-redacted audit logging for Code Mode execution.
 */

import { logger } from "../utils/logger.js";
import {
  sanitizeLogText,
  stripUnsafeControlChars,
} from "../utils/log-sanitizer.js";
import { isRecord } from "../utils/type-guards.js";
import { validateAstOrError } from "./ast-validator.js";
import {
  redactPreviewSecrets,
  sanitizeStringResult,
  serializePreviewBounded,
} from "./security-preview.js";
import {
  DEFAULT_SECURITY_CONFIG,
  type SecurityConfig,
  type ValidationResult,
  type ExecutionRecord,
  type SandboxResult,
} from "./types.js";

const MAX_RATE_LIMIT_ENTRIES = 10_000;
const RATE_LIMIT_SWEEP_COOLDOWN_MS = 1_000;

export class CodeModeSecurityManager {
  private readonly config: SecurityConfig;
  private readonly rateLimitMap = new Map<
    string,
    { count: number; resetTime: number }
  >();

  private cleanupTimer: ReturnType<typeof setInterval> | null;
  private lastRateLimitSweepAt = 0;

  constructor(config?: Partial<SecurityConfig>) {
    this.config = { ...DEFAULT_SECURITY_CONFIG, ...config };
    this.cleanupTimer = setInterval(() => {
      this.cleanupRateLimits();
    }, 60_000);
    this.cleanupTimer.unref();
  }

  /**
   * Validate code before execution using strict `acorn` AST parsing and byte caps.
   */
  validateCode(code: string): ValidationResult {
    const errors: string[] = [];

    if (typeof code !== "string" || code.length === 0) {
      errors.push("Code must be a non-empty string");
      return { valid: false, errors };
    }

    const maxCodeLen = this.config.maxCodeLength;
    if (
      code.length > maxCodeLen ||
      (code.length * 3 > maxCodeLen &&
        Buffer.byteLength(code, "utf8") > maxCodeLen)
    ) {
      errors.push(
        `Code exceeds maximum length of ${String(maxCodeLen)} bytes`,
      );
      return { valid: false, errors };
    }

    if (!/\S/.test(code)) {
      errors.push("Code must be a non-empty string");
      return { valid: false, errors };
    }

    const astError = validateAstOrError(code);
    if (astError !== null) {
      const msg = (astError.error ?? "Code validation failed").replace(
        /^Code validation failed:\s*/i,
        "",
      );
      errors.push(msg);
      return { valid: false, errors };
    }

    for (const pattern of this.config.blockedPatterns) {
      if (pattern.global || pattern.sticky) {
        pattern.lastIndex = 0;
      }
      if (pattern.test(code)) {
        errors.push(`Blocked pattern detected: ${pattern.source}`);
      }
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  }

  /**
   * Check rate limit for a client
   * @returns true if within limits, false if rate limited
   */
  checkRateLimit(clientId: string): boolean {
    const now = Date.now();
    const windowMs = this.config.rateLimitWindowMs;

    const existing = this.rateLimitMap.get(clientId);

    if (!existing || now >= existing.resetTime) {
      if (
        this.rateLimitMap.size >= MAX_RATE_LIMIT_ENTRIES &&
        !existing
      ) {
        if (now - this.lastRateLimitSweepAt >= RATE_LIMIT_SWEEP_COOLDOWN_MS) {
          this.lastRateLimitSweepAt = now;
          this.cleanupRateLimits();
        }
        if (this.rateLimitMap.size >= MAX_RATE_LIMIT_ENTRIES) {
          return false;
        }
      }
      this.rateLimitMap.set(clientId, {
        count: 1,
        resetTime: now + windowMs,
      });
      return true;
    }

    if (existing.count >= this.config.maxExecutionsPerMinute) {
      return false;
    }

    existing.count++;
    return true;
  }

  /**
   * Get remaining rate limit for a client
   */
  getRateLimitRemaining(clientId: string): number {
    const existing = this.rateLimitMap.get(clientId);
    if (!existing || Date.now() >= existing.resetTime) {
      return this.config.maxExecutionsPerMinute;
    }
    return Math.max(0, this.config.maxExecutionsPerMinute - existing.count);
  }

  /**
   * Sanitize and truncate result if too large (covers primitive strings, arrays, and objects)
   */
  sanitizeResult(result: unknown, knownBytes?: number): unknown {
    if (typeof result === "string") {
      return sanitizeStringResult(
        result,
        this.config.maxResultSize,
        this.config.resultPreviewLength,
        knownBytes,
      );
    }

    if (result === null || typeof result !== "object") {
      return result;
    }

    try {
      if (Array.isArray(result) && result.length > 500) {
        const previewText = serializePreviewBounded(
          result,
          this.config.resultPreviewLength + 256,
        );
        return {
          truncated: true,
          originalSize: result.length,
          maxSize: 500,
          preview:
            stripUnsafeControlChars(
              redactPreviewSecrets(previewText),
              false,
            ).slice(0, this.config.resultPreviewLength) +
            `... (and ${String(result.length - 500)} more rows)`,
        };
      }

      if (
        isRecord(result) &&
        result["truncated"] === true &&
        typeof result["originalSize"] === "number" &&
        typeof result["maxSize"] === "number" &&
        typeof result["preview"] === "string" &&
        result["preview"].length <= this.config.resultPreviewLength + 256 &&
        Object.keys(result).length === 4 &&
        (knownBytes === undefined || knownBytes <= this.config.maxResultSize)
      ) {
        return {
          truncated: true,
          originalSize: result["originalSize"],
          maxSize: result["maxSize"],
          preview: stripUnsafeControlChars(
            redactPreviewSecrets(result["preview"]),
            false,
          ).slice(0, this.config.resultPreviewLength + 64),
        };
      }

      if (knownBytes !== undefined && knownBytes <= this.config.maxResultSize) {
        return result;
      }

      const serialized = JSON.stringify(result);
      if (serialized.length * 3 <= this.config.maxResultSize) {
        return result;
      }
      const byteSize = Buffer.byteLength(serialized, "utf8");
      if (byteSize > this.config.maxResultSize) {
        return {
          truncated: true,
          originalSize: byteSize,
          maxSize: this.config.maxResultSize,
          preview:
            stripUnsafeControlChars(
              redactPreviewSecrets(
                serialized.substring(0, this.config.resultPreviewLength + 256),
              ),
              false,
            ).substring(0, this.config.resultPreviewLength) + "...",
        };
      }
      return result;
    } catch {
      return {
        _error: "Result could not be serialized",
        _type: typeof result,
      };
    }
  }

  /**
   * Log execution metadata without leaking raw user code or internal host stacks
   */
  auditLog(execution: ExecutionRecord): void {
    const { id, clientId, result, readonly } = execution;

    const logContext = {
      module: "CODEMODE" as const,
      operation: "execute",
      entityId: id,
      clientId: clientId ?? "anonymous",
      readonly,
      success: result.success,
      wallTimeMs: result.metrics.wallTimeMs,
      memoryUsedMb: result.metrics.memoryUsedMb,
    };

    if (result.success) {
      logger.info("Code execution completed", logContext);
    } else {
      const safeErr =
        result.error !== undefined
          ? sanitizeLogText(result.error)
          : undefined;
      logger.warning(
        `Code execution failed: ${safeErr ?? "unknown error"}`,
        {
          ...logContext,
          ...(safeErr !== undefined ? { error: safeErr } : {}),
        },
      );
    }
  }

  /**
   * Create execution record for audit with secret redaction on codePreview
   */
  createExecutionRecord(
    code: string,
    result: SandboxResult,
    readonly: boolean,
    clientId?: string,
  ): ExecutionRecord {
    const redactedCode = sanitizeLogText(
      redactPreviewSecrets(code.slice(0, 512)),
    );
    const codePreview =
      redactedCode.length > 200
        ? redactedCode.substring(0, 200) + "..."
        : redactedCode;
    return {
      id: crypto.randomUUID(),
      clientId,
      timestamp: new Date(),
      codePreview,
      result,
      readonly,
    };
  }

  /**
   * Clean up old rate limit entries
   */
  cleanupRateLimits(): void {
    const now = Date.now();
    for (const [clientId, entry] of this.rateLimitMap) {
      if (now >= entry.resetTime) {
        this.rateLimitMap.delete(clientId);
      }
    }
  }

  /**
   * Dispose background rate-limit cleanup timer
   */
  dispose(): void {
    if (this.cleanupTimer !== null) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.rateLimitMap.clear();
  }
}
