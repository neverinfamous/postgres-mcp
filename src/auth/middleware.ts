/**
 * postgres-mcp - OAuth Middleware
 *
 * Authentication and authorization middleware for HTTP transport.
 * Transport-agnostic utilities (AuthenticatedContext, formatOAuthError,
 * createAuthenticatedContext, validateAuth) live in transport-agnostic.ts.
 * This file re-exports the shared type/formatter and provides
 * middleware-specific wrappers with config-object signatures.
 */

import type { TokenValidator } from "./token-validator.js";
import {
  TokenMissingError,
  InsufficientScopeError,
} from "./errors.js";
import { hasScope, hasAnyScope, SCOPES } from "./scopes.js";
import {
  createAuthenticatedContext,
  validateAuth as validateAuthBase,
  type AuthenticatedContext,
} from "./transport-agnostic.js";

export type { AuthenticatedContext } from "./transport-agnostic.js";
export { formatOAuthError } from "./transport-agnostic.js";

// Re-export shared helper for backward compat
export { extractBearerToken } from "./helpers.js";

/**
 * Auth middleware configuration
 */
export interface AuthMiddlewareConfig {
  /** Token validator instance */
  tokenValidator: TokenValidator;

  /** Whether to require authentication (default: true) */
  required?: boolean;

  /** Required scopes (any of these) */
  requiredScopes?: string[];
}

/**
 * Create authentication context from request
 */
export async function createAuthContext(
  authHeader: string | undefined,
  tokenValidator: TokenValidator,
): Promise<AuthenticatedContext> {
  return createAuthenticatedContext(authHeader, tokenValidator);
}

/**
 * Validate authentication and authorization (middleware variant).
 * Uses middleware-style config objects (native Node HTTP, not Express).
 * For transport-agnostic usage, see validateAuth in transport-agnostic.ts.
 */
export async function validateAuth(
  authHeader: string | undefined,
  config: AuthMiddlewareConfig,
): Promise<AuthenticatedContext> {
  return validateAuthBase(authHeader, config.tokenValidator, {
    required: config.required ?? true,
    ...(config.requiredScopes !== undefined
      ? { requiredScopes: config.requiredScopes }
      : {}),
  });
}

/**
 * Check if context has required scope
 */
export function requireScope(
  context: AuthenticatedContext,
  scope: string,
): void {
  if (!context.authenticated) {
    throw new TokenMissingError();
  }

  if (!hasScope(context.scopes, scope)) {
    throw new InsufficientScopeError([scope]);
  }
}

/**
 * Check if context has any of the required scopes
 */
export function requireAnyScope(
  context: AuthenticatedContext,
  scopes: string[],
): void {
  if (!context.authenticated) {
    throw new TokenMissingError();
  }

  if (!hasAnyScope(context.scopes, scopes)) {
    throw new InsufficientScopeError(scopes);
  }
}

/**
 * Check if context has scope for a tool operation
 */
export function requireToolScope(
  context: AuthenticatedContext,
  requiredScopes: string[],
): void {
  if (!context.authenticated) {
    throw new TokenMissingError();
  }

  // Map tool required scopes to actual OAuth scopes
  const mappedScopes = requiredScopes.map((scope) => {
    switch (scope) {
      case "read":
        return SCOPES.READ;
      case "write":
        return SCOPES.WRITE;
      case "admin":
        return SCOPES.ADMIN;
      default:
        return scope;
    }
  });

  if (!hasAnyScope(context.scopes, mappedScopes)) {
    throw new InsufficientScopeError(mappedScopes);
  }
}
