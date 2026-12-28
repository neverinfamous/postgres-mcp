/**
 * postgres-mcp - Authorization Server Discovery
 *
 * [BOUNDARY]: RFC 8414 Authorization Server Metadata discovery with DNS-pinned SSRF protection,
 * 64 KB response cap, redirect blocking, and RFC 8414 §3.3 issuer validation.
 */

import { z } from "zod";
import type {
  AuthServerDiscoveryConfig,
  AuthorizationServerMetadata,
} from "./types.js";
import { AuthServerDiscoveryError } from "./errors.js";
import { logger } from "../utils/logger.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import {
  isLoopbackHost,
  pinnedFetch,
  readBoundedJson,
  validateOutboundUrl,
} from "./outbound-fetch.js";

const MetadataSchema = z
  .object({
    issuer: z.string(),
    authorization_endpoint: z.string().optional(),
    token_endpoint: z.string(),
    jwks_uri: z.string().optional(),
    registration_endpoint: z.string().optional(),
    scopes_supported: z.array(z.string()).optional(),
    response_types_supported: z.array(z.string()).optional(),
    grant_types_supported: z.array(z.string()).optional(),
    token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
    code_challenge_methods_supported: z.array(z.string()).optional(),
  })
  .loose();

function normalizeMetadataRecord(
  parsed: z.infer<typeof MetadataSchema>,
): AuthorizationServerMetadata {
  return {
    issuer: parsed.issuer,
    token_endpoint: parsed.token_endpoint,
    ...(parsed.authorization_endpoint !== undefined
      ? { authorization_endpoint: parsed.authorization_endpoint }
      : {}),
    ...(parsed.jwks_uri !== undefined ? { jwks_uri: parsed.jwks_uri } : {}),
    ...(parsed.registration_endpoint !== undefined
      ? { registration_endpoint: parsed.registration_endpoint }
      : {}),
    ...(parsed.scopes_supported !== undefined
      ? { scopes_supported: parsed.scopes_supported }
      : {}),
    ...(parsed.response_types_supported !== undefined
      ? { response_types_supported: parsed.response_types_supported }
      : {}),
    ...(parsed.grant_types_supported !== undefined
      ? { grant_types_supported: parsed.grant_types_supported }
      : {}),
    ...(parsed.token_endpoint_auth_methods_supported !== undefined
      ? {
          token_endpoint_auth_methods_supported:
            parsed.token_endpoint_auth_methods_supported,
        }
      : {}),
    ...(parsed.code_challenge_methods_supported !== undefined
      ? {
          code_challenge_methods_supported:
            parsed.code_challenge_methods_supported,
        }
      : {}),
  };
}

/**
 * Authorization Server Discovery (RFC 8414)
 */
export class AuthorizationServerDiscovery {
  private readonly config: AuthServerDiscoveryConfig;
  private metadataCache: AuthorizationServerMetadata | null = null;
  private cacheTime = 0;
  // [INVARIANT]: Incremented on invalidateCache() so stale in-flight fetches cannot repopulate cache or clear newer pendingDiscovery.
  private cacheGeneration = 0;
  private pendingDiscovery: Promise<AuthorizationServerMetadata> | null = null;

  constructor(config: AuthServerDiscoveryConfig) {
    this.config = {
      ...config,
      cacheTtl: config.cacheTtl ?? 3600,
      timeout: config.timeout ?? 5000,
    };
  }

  /**
   * Discover authorization server metadata
   */
  async discover(): Promise<AuthorizationServerMetadata> {
    const now = Date.now();
    const cacheTtlMs = (this.config.cacheTtl ?? 3600) * 1000;

    if (this.metadataCache && now - this.cacheTime < cacheTtlMs) {
      return this.metadataCache;
    }

    if (this.pendingDiscovery !== null) {
      return this.pendingDiscovery;
    }

    const generation = this.cacheGeneration;
    this.pendingDiscovery = this.fetchAndValidateMetadata(now, generation).finally(() => {
      if (this.cacheGeneration === generation) {
        this.pendingDiscovery = null;
      }
    });
    return this.pendingDiscovery;
  }

  private async fetchAndValidateMetadata(
    startedAt: number,
    generation: number,
  ): Promise<AuthorizationServerMetadata> {
    try {
      const parsedIssuer = new URL(this.config.authServerUrl);
      const allowLoopback = isLoopbackHost(parsedIssuer.hostname);
      const baseUrl = this.config.authServerUrl.replace(/\/+$/, "");
      const wellKnownUrl = `${baseUrl}/.well-known/oauth-authorization-server`;

      const controller = new AbortController();
      const timeoutId = setTimeout(() => {
        controller.abort();
      }, this.config.timeout);
      timeoutId.unref();

      let response: Response;
      try {
        response = await pinnedFetch(
          wellKnownUrl,
          {
            method: "GET",
            headers: { Accept: "application/json" },
            signal: controller.signal,
          },
          { allowLoopback },
        );
      } finally {
        clearTimeout(timeoutId);
      }

      if (!response.ok) {
        await response.body?.cancel();
        const safeStatusText = sanitizeLogText(response.statusText.slice(0, 456)).slice(0, 200);
        throw new Error(
          `HTTP ${response.status.toString()}: ${safeStatusText}`,
        );
      }

      const rawData = await readBoundedJson(response);
      const metadata = normalizeMetadataRecord(MetadataSchema.parse(rawData));

      const endpointsToValidate = [metadata.token_endpoint];
      if (metadata.jwks_uri) endpointsToValidate.push(metadata.jwks_uri);
      if (metadata.authorization_endpoint) {
        endpointsToValidate.push(metadata.authorization_endpoint);
      }
      if (metadata.registration_endpoint) {
        endpointsToValidate.push(metadata.registration_endpoint);
      }
      await Promise.all(
        endpointsToValidate.map((url) =>
          validateOutboundUrl(url, { allowLoopback }),
        ),
      );

      // RFC 8414 §3.3: metadata.issuer MUST match the expected issuer identifier
      const normalizedExpectedIssuer = this.config.authServerUrl.replace(
        /\/+$/,
        "",
      );
      const normalizedActualIssuer = metadata.issuer.replace(/\/+$/, "");
      if (normalizedActualIssuer !== normalizedExpectedIssuer) {
        const safeActual = sanitizeLogText(normalizedActualIssuer.slice(0, 456)).slice(0, 200);
        throw new Error(
          `Issuer mismatch: expected ${normalizedExpectedIssuer}, got ${safeActual}`,
        );
      }

      if (generation === this.cacheGeneration) {
        this.metadataCache = metadata;
        this.cacheTime = startedAt;
      }

      logger.debug("Auth server metadata discovered", {
        issuer: metadata.issuer,
      });

      return metadata;
    } catch (error: unknown) {
      logger.error("Auth server discovery failed", {
        url: sanitizeLogText(this.config.authServerUrl).slice(0, 200),
        error: sanitizeLogText(String(error)).slice(0, 200),
      });
      throw new AuthServerDiscoveryError(
        `Failed to discover auth server at ${sanitizeLogText(this.config.authServerUrl).slice(0, 200)}: ${sanitizeLogText(String(error)).slice(0, 200)}`,
      );
    }
  }

  /**
   * Get JWKS URI from discovered metadata
   */
  async getJwksUri(): Promise<string> {
    const metadata = await this.discover();
    if (!metadata.jwks_uri) {
      throw new AuthServerDiscoveryError(
        "Auth server metadata does not include jwks_uri",
      );
    }
    return metadata.jwks_uri;
  }

  /**
   * Get token endpoint from discovered metadata
   */
  async getTokenEndpoint(): Promise<string> {
    const metadata = await this.discover();
    return metadata.token_endpoint;
  }

  /**
   * Get registration endpoint (if available)
   */
  async getRegistrationEndpoint(): Promise<string | undefined> {
    const metadata = await this.discover();
    return metadata.registration_endpoint;
  }

  /**
   * Check if auth server supports a specific grant type
   */
  async supportsGrantType(grantType: string): Promise<boolean> {
    const metadata = await this.discover();
    return metadata.grant_types_supported?.includes(grantType) ?? false;
  }

  /**
   * Invalidate cache
   */
  invalidateCache(): void {
    this.cacheGeneration += 1;
    this.metadataCache = null;
    this.cacheTime = 0;
    this.pendingDiscovery = null;
  }
}

/**
 * Create an authorization server discovery instance
 */
export function createAuthServerDiscovery(
  config: AuthServerDiscoveryConfig,
): AuthorizationServerDiscovery {
  return new AuthorizationServerDiscovery(config);
}
