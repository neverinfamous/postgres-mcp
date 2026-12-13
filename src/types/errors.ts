/**
 * postgres-mcp - Error Types
 *
 * Custom error classes for postgres-mcp operations.
 * Follows the harmonized error handling standard with
 * category, suggestion, recoverable flag, auto-refinement, and toResponse().
 */

import { ErrorCategory } from "./error-types.js";
import type { ErrorResponse } from "./error-types.js";
import { findSuggestion } from "../utils/error-suggestions.js";

/**
 * Generic error codes that should be auto-refined when findSuggestion
 * provides a more specific code (e.g., QUERY_ERROR → TABLE_NOT_FOUND).
 */
const REFINABLE_CODES = new Set([
  "QUERY_ERROR",
  "VALIDATION_ERROR",
  "RESOURCE_ERROR",
  "UNKNOWN_ERROR",
]);

/**
 * Base error class for postgres-mcp with enhanced diagnostics
 */
export class PostgresMcpError extends Error {
  /** Error category for classification */
  readonly category: ErrorCategory;
  /** Module-prefixed error code (e.g., CONNECTION_ERROR) */
  readonly code: string;
  /** Actionable suggestion for resolving the error */
  readonly suggestion: string | undefined;
  /** Additional error details */
  readonly details: Record<string, unknown> | undefined;
  /** Whether the error is recoverable (can retry) */
  readonly recoverable: boolean;

  constructor(
    message: string,
    code: string,
    category: ErrorCategory,
    options?: {
      suggestion?: string | undefined;
      details?: Record<string, unknown> | undefined;
      recoverable?: boolean | undefined;
      cause?: Error | undefined;
    },
  ) {
    super(message, { cause: options?.cause });
    this.name = this.constructor.name;
    this.recoverable = options?.recoverable ?? false;
    this.details = options?.details;

    // Auto-detect suggestion and refine generic codes
    const match = findSuggestion(message);
    this.suggestion = options?.suggestion ?? match?.suggestion;

    // Prefer the suggestion's specific code and category over generic ones
    this.code = match?.code && REFINABLE_CODES.has(code) ? match.code : code;
    this.category =
      match?.category !== undefined && REFINABLE_CODES.has(code)
        ? match.category
        : category;

    // Capture stack trace
    Error.captureStackTrace?.(this, this.constructor);
  }

  /**
   * Convert to structured response object
   */
  toResponse(): ErrorResponse {
    return {
      success: false,
      error: this.message,
      code: this.code,
      category: this.category,
      suggestion: this.suggestion,
      recoverable: this.recoverable,
      details: this.details,
    };
  }
}

/**
 * Database connection error
 */
export class ConnectionError extends PostgresMcpError {
  constructor(
    message: string,
    details?: Record<string, unknown>,
    options?: { cause?: Error },
  ) {
    super(message, "CONNECTION_ERROR", ErrorCategory.CONNECTION, {
      suggestion:
        "Verify PostgreSQL is running and connection parameters are correct.",
      details,
      recoverable: true,
      cause: options?.cause,
    });
  }
}

/**
 * Connection pool error
 */
export class PoolError extends PostgresMcpError {
  constructor(
    message: string,
    details?: Record<string, unknown>,
    options?: { cause?: Error },
  ) {
    super(message, "POOL_ERROR", ErrorCategory.CONNECTION, {
      suggestion:
        "Check pool size limits or wait for connections to be released.",
      details,
      recoverable: true,
      cause: options?.cause,
    });
  }
}

/**
 * Query execution error
 */
export class QueryError extends PostgresMcpError {
  constructor(
    message: string,
    details?: Record<string, unknown>,
    options?: { cause?: Error },
  ) {
    super(message, "QUERY_ERROR", ErrorCategory.QUERY, {
      details,
      recoverable: false,
      cause: options?.cause,
    });
  }
}

/**
 * Authentication error
 */
export class AuthenticationError extends PostgresMcpError {
  constructor(
    message: string,
    details?: Record<string, unknown>,
    options?: { cause?: Error },
  ) {
    super(message, "AUTHENTICATION_ERROR", ErrorCategory.AUTHENTICATION, {
      suggestion: "Verify database credentials and authentication method.",
      details,
      recoverable: false,
      cause: options?.cause,
    });
  }
}

/**
 * Authorization error (insufficient permissions)
 */
export class AuthorizationError extends PostgresMcpError {
  constructor(
    message: string,
    details?: Record<string, unknown>,
    options?: { cause?: Error },
  ) {
    super(message, "AUTHORIZATION_ERROR", ErrorCategory.AUTHORIZATION, {
      suggestion: "Check the user's privileges on the target database object.",
      details,
      recoverable: false,
      cause: options?.cause,
    });
  }
}

/**
 * Validation error for input parameters
 */
export class ValidationError extends PostgresMcpError {
  constructor(
    message: string,
    details?: Record<string, unknown>,
    options?: { cause?: Error },
  ) {
    super(message, "VALIDATION_ERROR", ErrorCategory.VALIDATION, {
      details,
      recoverable: false,
      cause: options?.cause,
    });
  }
}

/**
 * Transaction error
 */
export class TransactionError extends PostgresMcpError {
  constructor(
    message: string,
    details?: Record<string, unknown>,
    options?: { cause?: Error },
  ) {
    super(message, "TRANSACTION_ERROR", ErrorCategory.QUERY, {
      suggestion: message.includes("not found")
        ? "Ensure you have started a transaction with pg_transaction_begin and are using the correct transaction ID."
        : "Use pg_transaction_rollback to end the aborted transaction, or pg_transaction_rollback_to to recover to a savepoint.",
      details,
      recoverable: true,
      cause: options?.cause,
    });
  }
}

/**
 * Extension not available error
 */
export class ExtensionNotAvailableError extends PostgresMcpError {
  constructor(
    extensionName: string,
    details?: Record<string, unknown>,
    options?: { cause?: Error },
  ) {
    super(
      `Extension '${extensionName}' is not installed or enabled`,
      "EXTENSION_MISSING",
      ErrorCategory.CONFIGURATION,
      {
        suggestion: `Install the '${extensionName}' extension with CREATE EXTENSION ${extensionName}.`,
        details: { extension: extensionName, ...details },
        recoverable: false,
        cause: options?.cause,
      },
    );
  }
}

/**
 * Configuration error for invalid CLI/file/env settings
 */
export class ConfigurationError extends PostgresMcpError {
  constructor(
    message: string,
    details?: Record<string, unknown>,
    options?: {
      code?: string;
      suggestion?: string;
      cause?: Error;
    },
  ) {
    super(
      message,
      options?.code ?? "CONFIG_ERROR",
      ErrorCategory.CONFIGURATION,
      {
        suggestion:
          options?.suggestion ??
          "Verify CLI flags, environment variables, and configuration file settings.",
        details,
        recoverable: false,
        cause: options?.cause,
      },
    );
  }
}

/**
 * Resource not found error
 */
export class ResourceNotFoundError extends PostgresMcpError {
  constructor(
    message: string,
    details?: Record<string, unknown>,
    options?: {
      code?: string;
      suggestion?: string;
      resourceType?: string;
      resourceName?: string;
      cause?: Error;
    },
  ) {
    const mergedDetails: Record<string, unknown> = {
      ...details,
      ...(options?.resourceType !== undefined
        ? { resourceType: options.resourceType }
        : {}),
      ...(options?.resourceName !== undefined
        ? { resourceName: options.resourceName }
        : {}),
    };
    super(
      message,
      options?.code ?? "RESOURCE_NOT_FOUND",
      ErrorCategory.RESOURCE,
      {
        suggestion: options?.suggestion,
        details:
          Object.keys(mergedDetails).length > 0 ? mergedDetails : undefined,
        recoverable: false,
        cause: options?.cause,
      },
    );
  }
}

/**
 * Execution timeout error (statement_timeout, lock_timeout, or Code Mode sandbox timeout)
 */
export class TimeoutError extends PostgresMcpError {
  constructor(
    message: string,
    details?: Record<string, unknown>,
    options?: {
      code?: string;
      suggestion?: string;
      timeoutMs?: number;
      cause?: Error;
    },
  ) {
    const mergedDetails: Record<string, unknown> = {
      ...details,
      ...(options?.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : {}),
    };
    super(message, options?.code ?? "TIMEOUT_ERROR", ErrorCategory.TIMEOUT, {
      suggestion:
        options?.suggestion ??
        "Simplify the query or script, add appropriate indexes, or increase the configured timeout.",
      details:
        Object.keys(mergedDetails).length > 0 ? mergedDetails : undefined,
      recoverable: true,
      cause: options?.cause,
    });
  }
}

/**
 * Rate limit enforcement error (HTTP rate limit, Code Mode throttling, or connection saturation)
 */
export class RateLimitError extends PostgresMcpError {
  constructor(
    message: string,
    details?: Record<string, unknown>,
    options?: {
      code?: string;
      suggestion?: string;
      retryAfterMs?: number;
      limit?: number;
      cause?: Error;
    },
  ) {
    const mergedDetails: Record<string, unknown> = {
      ...details,
      ...(options?.retryAfterMs !== undefined
        ? { retryAfterMs: options.retryAfterMs }
        : {}),
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    };
    super(
      message,
      options?.code ?? "RATE_LIMIT_ERROR",
      ErrorCategory.RATE_LIMIT,
      {
        suggestion:
          options?.suggestion ??
          "Wait before retrying and batch operations where possible.",
        details:
          Object.keys(mergedDetails).length > 0 ? mergedDetails : undefined,
        recoverable: true,
        cause: options?.cause,
      },
    );
  }
}

/**
 * Concurrency or optimistic locking conflict error (OCC version mismatch, serialization failure, deadlock)
 */
export class ConflictError extends PostgresMcpError {
  constructor(
    message: string,
    details?: Record<string, unknown>,
    options?: {
      code?: string;
      suggestion?: string;
      conflictType?: string;
      cause?: Error;
    },
  ) {
    const mergedDetails: Record<string, unknown> = {
      ...details,
      ...(options?.conflictType !== undefined
        ? { conflictType: options.conflictType }
        : {}),
    };
    super(message, options?.code ?? "CONFLICT_ERROR", ErrorCategory.CONFLICT, {
      suggestion:
        options?.suggestion ??
        "Re-read the current row or transaction state and retry the operation.",
      details:
        Object.keys(mergedDetails).length > 0 ? mergedDetails : undefined,
      recoverable: true,
      cause: options?.cause,
    });
  }
}
