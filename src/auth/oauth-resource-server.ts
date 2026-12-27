/**
 * postgres-mcp - OAuth Resource Server
 *
 * RFC 9728 Protected Resource Metadata implementation.
 */

import type {
  ResourceServerConfig,
  ProtectedResourceMetadata,
} from "./types.js";
import { SCOPE_PATTERNS } from "./scopes.js";

// [INVARIANT]: Printable US-ASCII minus quotes/backslashes per RFC 6750 §3 (prevents CWE-113 & Node ERR_INVALID_CHAR)
const STRIP_HEADER_VALUE_RE = /[^\x20-\x7e]+|["\\]+/g;

/**
 * OAuth 2.1 Resource Server (RFC 9728)
 */
export class OAuthResourceServer {
  private readonly config: ResourceServerConfig;
  private readonly bearerRealmPart: string;

  constructor(config: ResourceServerConfig) {
    this.config = {
      ...config,
      bearerMethodsSupported: config.bearerMethodsSupported ?? ["header"],
    };
    const safeResource = this.config.resource.replace(STRIP_HEADER_VALUE_RE, "");
    this.bearerRealmPart = `Bearer realm="${safeResource}"`;
  }

  /**
   * Get protected resource metadata (RFC 9728)
   */
  getMetadata(): ProtectedResourceMetadata {
    const metadata: ProtectedResourceMetadata = {
      resource: this.config.resource,
      authorization_servers: this.config.authorizationServers,
      scopes_supported: this.config.scopesSupported,
      resource_documentation: `${this.config.resource}/docs`,
      resource_signing_alg_values_supported: ["RS256", "ES256"],
    };
    if (this.config.bearerMethodsSupported) {
      metadata.bearer_methods_supported = this.config.bearerMethodsSupported;
    }
    return metadata;
  }

  /**
   * Get the well-known endpoint path for protected resource metadata
   */
  getWellKnownPath(): string {
    return "/.well-known/oauth-protected-resource";
  }

  /**
   * Verify that a scope is supported by this resource
   */
  isScopeSupported(scope: string): boolean {
    if (this.config.scopesSupported.includes(scope)) {
      return true;
    }

    if (
      SCOPE_PATTERNS.DATABASE.test(scope) ||
      SCOPE_PATTERNS.SCHEMA.test(scope) ||
      SCOPE_PATTERNS.TABLE.test(scope)
    ) {
      return true;
    }

    return false;
  }

  /**
   * Get the resource identifier
   */
  getResourceId(): string {
    return this.config.resource;
  }

  /**
   * Get all supported scopes
   */
  getSupportedScopes(): string[] {
    return [...this.config.scopesSupported];
  }

  /**
   * Get authorization servers
   */
  getAuthorizationServers(): string[] {
    return [...this.config.authorizationServers];
  }

  /**
   * Generate WWW-Authenticate header for 401 responses
   *
   * @param error - Error type for the header
   * @param errorDescription - Human-readable error description
   * @returns WWW-Authenticate header value
   */
  getWWWAuthenticateHeader(error?: string, errorDescription?: string): string {
    const parts = [this.bearerRealmPart];

    if (error) {
      const safeError = error.replace(STRIP_HEADER_VALUE_RE, "");
      if (safeError.length > 0) {
        parts.push(`error="${safeError}"`);
      }
    }

    if (errorDescription) {
      const safeDescription = errorDescription
        .replace(STRIP_HEADER_VALUE_RE, "")
        .substring(0, 200);
      if (safeDescription.length > 0) {
        parts.push(`error_description="${safeDescription}"`);
      }
    }

    return parts.join(", ");
  }
}

/**
 * Create an OAuth resource server instance
 */
export function createOAuthResourceServer(
  config: ResourceServerConfig,
): OAuthResourceServer {
  return new OAuthResourceServer(config);
}
