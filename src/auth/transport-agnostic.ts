/**
 * postgres-mcp — Transport-Agnostic Auth
 *
 * Authentication utilities that work across any transport layer
 * (Express, Streamable HTTP, or future transports).
 */

import type { TokenClaims } from "./types.js";
import type { TokenValidator } from "./token-validator.js";
import {
  TokenMissingError,
  InvalidTokenError,
  TokenExpiredError,
  InvalidSignatureError,
  InsufficientScopeError,
} from "./errors.js";
import { hasScope as checkScope } from "./scopes.js";
import { extractBearerToken } from "./helpers.js";

// =============================================================================
// Transport-Agnostic Auth Context
// =============================================================================

/**
 * Transport-agnostic authenticated request context.
 * Usable by Express middleware, Streamable HTTP, or any future transport.
 */
export interface AuthenticatedContext {
  /** Whether request is authenticated */
  authenticated: boolean;

  /** Token claims (if authenticated) */
  claims?: TokenClaims;

  /** Token scopes (convenience) */
  scopes: string[];
}

/**
 * Create authentication context from an Authorization header.
 * Does not throw — returns unauthenticated context when token is missing/invalid.
 */
export async function createAuthenticatedContext(
  authHeader: string | undefined,
  tokenValidator: TokenValidator,
): Promise<AuthenticatedContext> {
  const token = extractBearerToken(authHeader);

  if (!token) {
    return { authenticated: false, scopes: [] };
  }

  const result = await tokenValidator.validate(token);

  if (!result.valid || !result.claims) {
    return { authenticated: false, scopes: [] };
  }

  return {
    authenticated: true,
    claims: result.claims,
    scopes: result.claims.scopes,
  };
}

/**
 * Validate authentication and authorization.
 * Throws OAuth errors when token missing, invalid, or insufficient scope.
 */
export async function validateAuth(
  authHeader: string | undefined,
  tokenValidator: TokenValidator,
  options: { required?: boolean; requiredScopes?: string[] } = {},
): Promise<AuthenticatedContext> {
  const { required = true, requiredScopes } = options;
  const token = extractBearerToken(authHeader);

  if (!token) {
    if (required) {
      throw new TokenMissingError();
    }
    return { authenticated: false, scopes: [] };
  }

  const result = await tokenValidator.validate(token);

  if (!result.valid || !result.claims) {
    throw new InvalidTokenError(result.error ?? "Invalid token");
  }

  const context: AuthenticatedContext = {
    authenticated: true,
    claims: result.claims,
    scopes: result.claims.scopes,
  };

  if (requiredScopes && requiredScopes.length > 0) {
    const hasRequired = requiredScopes.some((scope) =>
      checkScope(context.scopes, scope),
    );
    if (!hasRequired) {
      throw new InsufficientScopeError(requiredScopes);
    }
  }

  return context;
}

/**
 * Format an OAuth error for HTTP response.
 * Transport-agnostic — returns status and body without Express dependency.
 */
export function formatOAuthError(error: unknown): {
  status: number;
  body: object;
} {
  if (error instanceof TokenMissingError) {
    return {
      status: 401,
      body: {
        error: "invalid_token",
        error_description: error.message,
      },
    };
  }

  if (
    error instanceof InvalidTokenError ||
    error instanceof TokenExpiredError ||
    error instanceof InvalidSignatureError
  ) {
    return {
      status: 401,
      body: {
        error: "invalid_token",
        error_description: error.message,
      },
    };
  }

  if (error instanceof InsufficientScopeError) {
    return {
      status: 403,
      body: {
        error: "insufficient_scope",
        error_description: error.message,
        scope: error.requiredScopes.join(" "),
      },
    };
  }

  // Generic error
  return {
    status: 500,
    body: {
      error: "server_error",
      error_description: "Internal server error",
    },
  };
}
