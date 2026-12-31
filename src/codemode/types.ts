/**
 * postgres-mcp - Code Mode Types
 *
 * Type definitions for the sandboxed code execution environment.
 */

/**
 * Options for sandbox execution
 */
export interface SandboxOptions {
  /** Memory limit in MB (default: 128) */
  memoryLimitMb?: number;
  /** Execution timeout in milliseconds (default: 30000) */
  timeoutMs?: number;
  /** CPU time limit in milliseconds (default: 10000) */
  cpuLimitMs?: number;
}

/**
 * Options for the sandbox pool
 */
export interface PoolOptions {
  /** Minimum instances to keep warm (default: 2) */
  minInstances?: number;
  /** Maximum instances in pool (default: 10) */
  maxInstances?: number;
  /** Cleanup interval in ms for pruning unhealthy and excess (> minInstances) pool instances (default: 60000ms) */
  idleTimeoutMs?: number;
}

/**
 * Default sandbox configuration
 */
export const DEFAULT_SANDBOX_OPTIONS: Required<SandboxOptions> = {
  memoryLimitMb: 128,
  timeoutMs: 30000,
  cpuLimitMs: 10000,
};

/**
 * Default pool configuration
 */
export const DEFAULT_POOL_OPTIONS: Required<PoolOptions> = {
  minInstances: 2,
  maxInstances: 10,
  idleTimeoutMs: 60000,
};

/**
 * Metrics collected during sandbox execution
 */
export interface ExecutionMetrics {
  /** Wall clock time in milliseconds */
  wallTimeMs: number;
  /** CPU time consumed in milliseconds */
  cpuTimeMs: number;
  /** Used V8 isolate heap memory in MB */
  memoryUsedMb: number;
}

/**
 * Result of sandbox code execution
 */
export interface SandboxResult {
  /** Whether execution completed successfully */
  success: boolean;
  /** Return value from the code (if successful) */
  result?: unknown;
  /** Serialized UTF-8 byte length from the isolate envelope (if available) */
  resultBytes?: number | undefined;
  /** Error message (if failed) */
  error?: string | undefined;
  /** Stack trace (if failed) */
  stack?: string | undefined;
  /** Execution metrics */
  metrics: ExecutionMetrics;
}

/**
 * Security configuration for code validation
 */
export interface SecurityConfig {
  /** Maximum code length in bytes (default: 50KB) */
  maxCodeLength: number;
  /** Maximum executions per minute per client (default: 60) */
  maxExecutionsPerMinute: number;
  /** Rate limit window in milliseconds (default: 60000 = 1 minute) */
  rateLimitWindowMs: number;
  /** Maximum result size in bytes (default: 100KB) */
  maxResultSize: number;
  /** Maximum characters to include in a truncated result preview */
  resultPreviewLength: number;
  /** Patterns to block in code */
  blockedPatterns: RegExp[];
}

/**
 * Default security configuration
 */
export const DEFAULT_SECURITY_CONFIG: SecurityConfig = {
  maxCodeLength: 50 * 1024, // 50KB
  maxExecutionsPerMinute: 60,
  rateLimitWindowMs: 60000, // 1 minute
  maxResultSize: 100 * 1024, // 100KB (approx 25k tokens)
  resultPreviewLength: 1000,
  blockedPatterns: [],
};

/**
 * Validation result from security checks
 */
export interface ValidationResult {
  /** Whether the code passed validation */
  valid: boolean;
  /** Validation errors (if any) */
  errors: string[];
}

/**
 * Execution record for audit logging
 */
export interface ExecutionRecord {
  /** Unique execution ID */
  id: string;
  /** Client identifier (for rate limiting) */
  clientId?: string | undefined;
  /** Timestamp when the execution record was created */
  timestamp: Date;
  /** Code that was executed (truncated for logging) */
  codePreview: string;
  /** Execution result */
  result: SandboxResult;
  /** Whether code was in readonly mode */
  readonly: boolean;
}
