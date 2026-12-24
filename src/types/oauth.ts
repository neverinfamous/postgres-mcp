/**
 * postgres-mcp - OAuth 2.1 Types
 *
 * OAuth 2.1 authentication and authorization types.
 */

/**
 * OAuth 2.1 configuration
 */
export interface OAuthConfig {
  /** Enable OAuth authentication */
  enabled: boolean;

  /** Authorization server URL */
  authorizationServerUrl?: string;

  /** Token validation endpoint */
  tokenEndpoint?: string;

  /** JWKS URI for token verification */
  jwksUri?: string;

  /** Expected audience in tokens */
  audience?: string;

  /** Expected issuer in tokens */
  issuer?: string;

  /** Clock tolerance for token validation (seconds) */
  clockTolerance?: number;

  /** JWKS cache TTL (seconds) */
  jwksCacheTtl?: number;

  /** Paths that bypass authentication */
  publicPaths?: string[];

  /** Explicit public RFC 9728 resource identifier URI (recommended behind TLS reverse proxies) */
  resourceUri?: string;
}

/**
 * OAuth scopes for access control
 */
export type OAuthScope =
  | "read" // Read-only access to all databases
  | "write" // Read and write access
  | "admin" // Full administrative access
  | "full" // Full access across all databases
  | `db:${string}` // Access to specific database
  | `schema:${string}` // Access to specific schema
  | `table:${string}:${string}`; // Access to specific table

/**
 * Validated OAuth token claims
 */
export interface TokenClaims {
  /** Subject (user ID) */
  sub: string;

  /** Granted scopes */
  scopes: OAuthScope[];

  /** Token expiration time */
  exp: number;

  /** Token issued at time */
  iat: number;

  /** Token issuer */
  iss?: string;

  /** Token audience */
  aud?: string | string[];

  /** Additional claims */
  [key: string]: unknown;
}

/**
 * Request context with authentication info
 */
export interface RequestContext {
  /** Validated token claims (if authenticated) */
  auth?: TokenClaims;

  /** Raw access token */
  accessToken?: string;

  /** Request timestamp */
  timestamp: Date;

  /** Request ID for tracing */
  requestId: string;

  /** MCP Server instance for sending notifications */
  server?: unknown;

  /** Request-scoped notification sender (binds relatedRequestId on Streamable HTTP) */
  sendNotification?: (notification: {
    method: "notifications/progress";
    params: {
      progressToken: string | number;
      progress: number;
      total?: number;
      message?: string;
    };
  }) => Promise<void>;

  /** Progress token from client request _meta */
  progressToken?: string | number;

  /** Abort signal for request cancellation */
  signal?: AbortSignal;

  /** True when invoked inside pg_execute_code sandbox */
  isCodeMode?: boolean;
}
