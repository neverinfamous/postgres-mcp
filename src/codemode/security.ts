/**
 * postgres-mcp - Code Mode Security
 *
 * [BOUNDARY]: AST-backed input validation, bounded per-client rate limiting, result byte
 * capping, and secret-redacted audit logging for Code Mode execution.
 */

import { logger } from "../utils/logger.js";
import {
  isSensitiveKey,
  redactInlineSecrets,
  sanitizeLogText,
  stripUnsafeControlChars,
} from "../utils/log-sanitizer.js";
import { isRecord } from "../utils/type-guards.js";
import { validateAstOrError } from "./ast-validator.js";
import {
  DEFAULT_SECURITY_CONFIG,
  type SecurityConfig,
  type ValidationResult,
  type ExecutionRecord,
  type SandboxResult,
} from "./types.js";

const JSON_KV_STR_RE = /"([^"\\]{1,128})"\s*:\s*"/g;
const JSON_ESC_KV_STR_RE = /\\"([^"\\]{1,128})\\"\s*:\s*\\"/g;

function scanEscapedQuoteEnd(
  s: string,
  start: number,
): { end: number; closed: boolean } {
  let i = start;
  const len = s.length;
  while (i < len) {
    if (s.charCodeAt(i) === 92) {
      let j = i;
      while (j < len && s.charCodeAt(j) === 92) j++;
      if (j < len && s.charCodeAt(j) === 34) {
        // [INVARIANT]: `& 3 === 1` matches JSON-escaped closing quotes (1, 5, 9... backslashes), matching sandbox-ivm-redact.ts.
        if (((j - i) & 3) === 1) return { end: j + 1, closed: true };
        i = j + 1;
        continue;
      }
      i = j;
      continue;
    }
    i++;
  }
  return { end: len, closed: false };
}

function redactEscapedJsonKvSecrets(text: string): string {
  if (!text.includes('\\"') || !text.includes(":")) return text;
  let out = "";
  let last = 0;
  JSON_ESC_KV_STR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = JSON_ESC_KV_STR_RE.exec(text)) !== null) {
    if (match.index < last) continue;
    const key = match[1] ?? "";
    if (!isSensitiveKey(key)) continue;
    const valStart = match.index + match[0].length;
    const { end, closed } = scanEscapedQuoteEnd(text, valStart);
    out += text.slice(last, valStart) + "[REDACTED]" + (closed ? '\\"' : "");
    last = end;
    JSON_ESC_KV_STR_RE.lastIndex = last;
  }
  return last === 0 ? text : out + text.slice(last);
}

function redactPreviewSecrets(text: string): string {
  const inline = redactInlineSecrets(text);
  if (!inline.includes('"') || !inline.includes(":")) {
    return inline;
  }
  let out = "";
  let last = 0;
  JSON_KV_STR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = JSON_KV_STR_RE.exec(inline)) !== null) {
    if (match.index < last) continue;
    const key = match[1] ?? "";
    if (!isSensitiveKey(key)) continue;
    const valStart = match.index + match[0].length;
    let i = valStart;
    while (i < inline.length) {
      const ch = inline.charCodeAt(i);
      if (ch === 92) {
        i += 2;
        continue;
      }
      if (ch === 34) break;
      i++;
    }
    const closed = i < inline.length && inline.charCodeAt(i) === 34;
    out += inline.slice(last, valStart) + "[REDACTED]" + (closed ? '"' : "");
    last = closed ? i + 1 : inline.length;
    JSON_KV_STR_RE.lastIndex = last;
  }
  const plainRedacted = last === 0 ? inline : out + inline.slice(last);
  return redactEscapedJsonKvSecrets(plainRedacted);
}

const MAX_RATE_LIMIT_ENTRIES = 10_000;
const RATE_LIMIT_SWEEP_COOLDOWN_MS = 1_000;

function sanitizeStringResult(
  result: string,
  maxResSize: number,
  previewLen: number,
  knownBytes?: number,
): unknown {
  const byteSize =
    knownBytes ??
    (result.length * 3 <= maxResSize
      ? result.length * 3
      : Buffer.byteLength(result, "utf8"));
  if (result.length > maxResSize || byteSize > maxResSize) {
    const exactBytes =
      knownBytes ??
      (result.length * 3 <= maxResSize
        ? Buffer.byteLength(result, "utf8")
        : byteSize);
    return {
      truncated: true,
      originalSize: exactBytes,
      maxSize: maxResSize,
      preview:
        redactPreviewSecrets(result.slice(0, previewLen + 256)).slice(
          0,
          previewLen,
        ) + "...",
    };
  }
  return result;
}

function serializePreviewBounded(value: unknown, maxChars: number): string {
  const seen = new WeakSet();
  let out = "";
  const append = (chunk: string): boolean => {
    out += chunk;
    return out.length >= maxChars;
  };
  const visit = (v: unknown, depth: number): boolean => {
    if (out.length >= maxChars) return true;
    if (v === null || v === undefined) return append("null");
    if (typeof v === "string") {
      const remaining = Math.max(0, maxChars - out.length + 2);
      return append(JSON.stringify(v.slice(0, remaining)));
    }
    if (typeof v === "number" || typeof v === "boolean") {
      return append(JSON.stringify(v));
    }
    if (typeof v === "bigint" || typeof v === "symbol") {
      return append(JSON.stringify(v.toString()));
    }
    if (typeof v !== "object") return append("null");
    if (depth > 8 || seen.has(v)) return append('"[...]"');
    seen.add(v);
    try {
      if (Array.isArray(v)) {
        if (append("[")) return true;
        const limit = Math.min(v.length, 500);
        for (let i = 0; i < limit; i++) {
          if (i > 0 && append(",")) return true;
          if (visit(v[i], depth + 1)) return true;
        }
        return append("]");
      }
      if (append("{")) return true;
      let first = true;
      for (const k in v) {
        if (!Object.hasOwn(v, k)) continue;
        if (!first && append(",")) return true;
        first = false;
        if (append(`${JSON.stringify(k)}:`)) return true;
        const val: unknown = Reflect.get(v, k);
        if (visit(val === undefined ? null : val, depth + 1)) return true;
      }
      return append("}");
    } finally {
      seen.delete(v);
    }
  };
  visit(value, 0);
  return out.length > maxChars ? out.slice(0, maxChars) : out;
}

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

    if (
      typeof code !== "string" ||
      code.length === 0 ||
      !/\S/.test(code)
    ) {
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
            redactPreviewSecrets(previewText).slice(
              0,
              this.config.resultPreviewLength,
            ) + `... (and ${String(result.length - 500)} more rows)`,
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
            redactPreviewSecrets(
              serialized.substring(0, this.config.resultPreviewLength + 256),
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
