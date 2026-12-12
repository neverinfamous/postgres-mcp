/**
 * postgres-mcp - Code Mode Security
 *
 * Input validation, rate limiting, and audit logging for code execution.
 */

import { logger } from "../utils/logger.js";
import {
  DEFAULT_SECURITY_CONFIG,
  type SecurityConfig,
  type ValidationResult,
  type ExecutionRecord,
  type SandboxResult,
} from "./types.js";

function scanQuotedString(
  source: string,
  start: number,
  quote: string,
): { text: string; nextIndex: number } {
  const len = source.length;
  let text = quote;
  let i = start + 1;
  while (i < len) {
    const c = source[i] ?? "";
    text += c;
    i++;
    if (c === "\\" && i < len) {
      text += source[i] ?? "";
      i++;
      continue;
    }
    if (c === quote) break;
  }
  return { text, nextIndex: i };
}

function scanTemplateSegment(
  source: string,
  start: number,
  templateExprBraceDepth: number[],
): { text: string; nextIndex: number } {
  const len = source.length;
  let text = "";
  let i = start;
  while (i < len) {
    const ch = source[i] ?? "";
    if (ch === "\\") {
      text += ch;
      i++;
      if (i < len) {
        text += source[i] ?? "";
        i++;
      }
      continue;
    }
    if (ch === "`") {
      return { text: text + ch, nextIndex: i + 1 };
    }
    if (ch === "$" && source[i + 1] === "{") {
      templateExprBraceDepth.push(1);
      return { text: text + "${", nextIndex: i + 2 };
    }
    text += ch;
    i++;
  }
  return { text, nextIndex: i };
}

function stepTemplateBrace(
  ch: string,
  templateExprBraceDepth: number[],
): "none" | "consumed" | "closed" {
  const topIdx = templateExprBraceDepth.length - 1;
  const depth = templateExprBraceDepth[topIdx] ?? 1;
  if (ch === "{") {
    templateExprBraceDepth[topIdx] = depth + 1;
    return "consumed";
  }
  if (ch === "}") {
    if (depth === 1) {
      templateExprBraceDepth.pop();
      return "closed";
    }
    templateExprBraceDepth[topIdx] = depth - 1;
    return "consumed";
  }
  return "none";
}

/**
 * Strip JavaScript block and line comments via a single-pass lexical scanner
 * that preserves single-quoted, double-quoted, and template string literals
 * (including `${...}` template expressions) so `"https://..."` never erases
 * trailing code on the same line while `([])./*x* /constructor` is caught.
 */
function stripJsCommentsPreserveStrings(source: string): string {
  let out = "";
  const len = source.length;
  let i = 0;
  const templateExprBraceDepth: number[] = [];

  while (i < len) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";

    if (templateExprBraceDepth.length > 0) {
      const brace = stepTemplateBrace(ch, templateExprBraceDepth);
      if (brace === "consumed") {
        out += ch;
        i++;
        continue;
      }
      if (brace === "closed") {
        const seg = scanTemplateSegment(source, i + 1, templateExprBraceDepth);
        out += ch + seg.text;
        i = seg.nextIndex;
        continue;
      }
    }

    if (ch === "'" || ch === '"') {
      const str = scanQuotedString(source, i, ch);
      out += str.text;
      i = str.nextIndex;
      continue;
    }

    if (ch === "`") {
      const seg = scanTemplateSegment(source, i + 1, templateExprBraceDepth);
      out += ch + seg.text;
      i = seg.nextIndex;
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      out += " ";
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i++;
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

/**
 * Security manager for Code Mode executions
 */
export class CodeModeSecurityManager {
  private readonly config: SecurityConfig;
  private readonly rateLimitMap = new Map<
    string,
    { count: number; resetTime: number }
  >();

  private readonly cleanupTimer: ReturnType<typeof setInterval>;

  constructor(config?: Partial<SecurityConfig>) {
    this.config = { ...DEFAULT_SECURITY_CONFIG, ...config };
    // Periodically purge expired rate-limit entries to prevent unbounded map growth
    // in long-running deployments with many unique client IDs.
    this.cleanupTimer = setInterval(() => {
      this.cleanupRateLimits();
    }, 60_000);
    this.cleanupTimer.unref();
  }

  /**
   * Validate code before execution
   */
  validateCode(code: string): ValidationResult {
    const errors: string[] = [];

    // Check code length
    if (!code || typeof code !== "string") {
      errors.push("Code must be a non-empty string");
      return { valid: false, errors };
    }

    if (code.length > this.config.maxCodeLength) {
      errors.push(
        `Code exceeds maximum length of ${String(this.config.maxCodeLength)} bytes`,
      );
      return { valid: false, errors };
    }

    if (/\\u[0-9a-fA-F]{4}|\\u\{[0-9a-fA-F]+\}|\\x[0-9a-fA-F]{2}/.test(code)) {
      errors.push("Unicode/hex escape sequences are not allowed in sandbox code");
      return { valid: false, errors };
    }

    const strippedCode = stripJsCommentsPreserveStrings(code.normalize("NFKC"));

    // Check for blocked patterns
    for (const pattern of this.config.blockedPatterns) {
      if (pattern.test(strippedCode)) {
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
      // Start new window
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
   * Sanitize and truncate result if too large
   */
  sanitizeResult(result: unknown): unknown {
    if (result === null || typeof result !== "object") {
      return result;
    }

    try {
      // Fast path heuristic for large arrays: slice before stringify to save CPU
      if (Array.isArray(result) && result.length > 500) {
        const sample = result.slice(0, 500);
        const serialized = JSON.stringify(sample);
        return {
          truncated: true,
          originalSize: result.length,
          maxSize: 500,
          preview:
            serialized.substring(0, this.config.resultPreviewLength) +
            `... (and ${String(result.length - 500)} more rows)`,
        };
      }

      const serialized = JSON.stringify(result);
      if (serialized.length > this.config.maxResultSize) {
        return {
          truncated: true,
          originalSize: serialized.length,
          maxSize: this.config.maxResultSize,
          preview:
            serialized.substring(0, this.config.resultPreviewLength) + "...",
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
   * Log execution for audit purposes
   */
  auditLog(execution: ExecutionRecord): void {
    const { id, clientId, codePreview, result, readonly } = execution;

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
      logger.info(
        `Code execution completed: ${codePreview.substring(0, 50)}...`,
        logContext,
      );
    } else {
      const errorContext = {
        ...logContext,
        ...(result.error !== undefined ? { error: result.error } : {}),
        ...(result.stack !== undefined ? { stack: result.stack } : {}),
      };
      logger.warning(
        `Code execution failed: ${result.error ?? "unknown error"}`,
        errorContext,
      );
    }
  }

  /**
   * Create execution record for audit
   */
  createExecutionRecord(
    code: string,
    result: SandboxResult,
    readonly: boolean,
    clientId?: string,
  ): ExecutionRecord {
    return {
      id: crypto.randomUUID(),
      clientId,
      timestamp: new Date(),
      codePreview: code.length > 200 ? code.substring(0, 200) + "..." : code,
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
}
