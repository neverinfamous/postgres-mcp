/**
 * postgres-mcp - Token Validator
 *
 * JWT token validation with DNS-pinned JWKS SSRF guard, algorithm pinning,
 * `typ` header allowlist, required `exp` claim, and extracted `sub`/`client_id`/`azp` claims.
 */

import * as jose from "jose";
import type {
  TokenValidatorConfig,
  TokenValidationResult,
  TokenClaims,
} from "./types.js";
import { JwksFetchError } from "./errors.js";
import { parseScopes } from "./scopes.js";
import { logger } from "../utils/logger.js";
import { asOptionalString } from "../utils/type-guards.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import {
  ALLOWED_JWT_TYPS,
  createGuardedFetch,
  isLoopbackHost,
  validateOutboundUrlSyntax,
} from "./outbound-fetch.js";

function sanitizeJwksUri(uri: string): string {
  try {
    const parsed = new URL(uri);
    parsed.username = "";
    parsed.password = "";
    return sanitizeLogText(parsed.toString());
  } catch {
    return sanitizeLogText(uri);
  }
}

/**
 * JWT Token Validator with JWKS support
 */
export class TokenValidator {
  private readonly config: TokenValidatorConfig;
  private jwksCache: jose.JWTVerifyGetKey | null = null;
  private jwksCacheTime = 0;

  constructor(config: TokenValidatorConfig) {
    this.config = {
      ...config,
      clockTolerance: config.clockTolerance ?? 60,
      jwksCacheTtl: config.jwksCacheTtl ?? 3600,
      algorithms: config.algorithms ?? [
        "RS256",
        "RS384",
        "RS512",
        "ES256",
        "ES384",
        "ES512",
      ],
    };
  }

  async validate(token: string): Promise<TokenValidationResult> {
    try {
      const jwks = this.getJWKS();

      const verifyOptions: jose.JWTVerifyOptions = {
        issuer: this.config.issuer,
        audience: this.config.audience,
        requiredClaims: ["exp"],
        ...(this.config.algorithms !== undefined
          ? { algorithms: this.config.algorithms }
          : {}),
        ...(this.config.clockTolerance !== undefined
          ? { clockTolerance: this.config.clockTolerance }
          : {}),
      };

      const { payload, protectedHeader } = await jose.jwtVerify(
        token,
        jwks,
        verifyOptions,
      );

      const headerTyp = protectedHeader.typ;
      if (
        headerTyp !== undefined &&
        (typeof headerTyp !== "string" ||
          !ALLOWED_JWT_TYPS.has(headerTyp.toLowerCase()))
      ) {
        return {
          valid: false,
          error: `Unsupported JWT typ header: ${typeof headerTyp === "string" ? sanitizeLogText(headerTyp).slice(0, 64) : typeof headerTyp}`,
          errorCode: "INVALID_CLAIMS",
        };
      }

      const rawSub = typeof payload.sub === "string" ? payload.sub.trim() : "";
      const trimmedClientId = asOptionalString(payload["client_id"])?.trim() ?? "";
      const trimmedAzp = asOptionalString(payload["azp"])?.trim() ?? "";
      const rawClientId = trimmedClientId !== "" ? trimmedClientId : trimmedAzp;

      if (rawSub === "" && rawClientId === "") {
        return {
          valid: false,
          error: "Token missing required principal claim (sub or client_id)",
          errorCode: "INVALID_CLAIMS",
        };
      }

      const claims: TokenClaims = {
        sub: rawSub,
        scopes: parseScopes(asOptionalString(payload["scope"])),
        exp: payload.exp ?? 0,
        iat: payload.iat ?? 0,
        iss: payload.iss,
        aud: payload.aud,
        nbf: payload.nbf,
        jti: payload.jti,
        ...(rawClientId !== "" ? { client_id: rawClientId } : {}),
      };

      logger.debug("Token validated successfully", { sub: claims.sub });

      return { valid: true, claims };
    } catch (error: unknown) {
      return this.handleValidationError(error);
    }
  }

  /**
   * Get or refresh JWKS cache
   */
  private getJWKS(): jose.JWTVerifyGetKey {
    const now = Date.now();
    const cacheTtlMs = (this.config.jwksCacheTtl ?? 3600) * 1000;

    if (this.jwksCache && now - this.jwksCacheTime < cacheTtlMs) {
      return this.jwksCache;
    }

    try {
      const parsedJwksUrl = new URL(this.config.jwksUri);
      const allowLoopback = isLoopbackHost(parsedJwksUrl.hostname);
      validateOutboundUrlSyntax(this.config.jwksUri, allowLoopback);

      const jwksOpts: jose.RemoteJWKSetOptions = {
        cacheMaxAge: cacheTtlMs,
        timeoutDuration: 5000,
      };
      let customFetchSym: typeof jose.customFetch | undefined;
      try {
        customFetchSym = jose.customFetch;
      } catch {
        customFetchSym = undefined;
      }
      // [INVARIANT]: Fail closed when jose.customFetch is unavailable so unguarded fetch cannot bypass DNS-pinned JWKS SSRF checks.
      if (typeof customFetchSym !== "symbol") {
        throw new JwksFetchError(
          "jose.customFetch symbol is unavailable; refusing unguarded JWKS fetch",
        );
      }
      jwksOpts[customFetchSym] = createGuardedFetch({ allowLoopback });
      this.jwksCache = jose.createRemoteJWKSet(parsedJwksUrl, jwksOpts);
      this.jwksCacheTime = now;

      logger.debug("JWKS cache refreshed", { uri: sanitizeJwksUri(this.config.jwksUri) });

      return this.jwksCache;
    } catch (error: unknown) {
      const safeUri = sanitizeJwksUri(this.config.jwksUri);
      logger.error("Failed to fetch JWKS", {
        uri: safeUri,
        error: sanitizeLogText(String(error)),
      });
      throw new JwksFetchError(`Failed to fetch JWKS from ${safeUri}`);
    }
  }

  private handleValidationError(error: unknown): TokenValidationResult {
    if (error instanceof jose.errors.JWTExpired) {
      return {
        valid: false,
        error: "Token has expired",
        errorCode: "TOKEN_EXPIRED",
      };
    }

    if (error instanceof jose.errors.JWSSignatureVerificationFailed) {
      return {
        valid: false,
        error: "Invalid token signature",
        errorCode: "INVALID_SIGNATURE",
      };
    }

    if (error instanceof jose.errors.JWTClaimValidationFailed) {
      return {
        valid: false,
        error: `Claim validation failed: ${sanitizeLogText(error.message).slice(0, 256)}`,
        errorCode: "INVALID_CLAIMS",
      };
    }

    return {
      valid: false,
      error:
        error instanceof Error
          ? sanitizeLogText(error.message).slice(0, 256)
          : "Token validation failed",
      errorCode: "INVALID_TOKEN",
    };
  }

  /**
   * Invalidate JWKS cache (for testing or forced refresh)
   */
  invalidateCache(): void {
    this.jwksCache = null;
    this.jwksCacheTime = 0;
  }
}

export function createTokenValidator(
  config: TokenValidatorConfig,
): TokenValidator {
  return new TokenValidator(config);
}
