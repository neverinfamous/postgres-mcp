/**
 * postgres-mcp - CLI OAuth 2.1 Configuration Builder
 *
 * Fail-closed OAuth 2.1 option validation, RFC 9728 `resourceUri` checks,
 * and lazy RFC 8414 issuer discovery.
 */

import type { OAuthConfig } from "../types/index.js";
import { ValidationError } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import type { CliConfigOptions } from "./config.js";
import {
  nonEmptyEnv,
  parseStrictCliInt,
  parseStrictEnvBoolean,
  rejectBlankCliOption,
} from "./option-parsers.js";

export function resolveOAuthClockTolerance(
  explicit: number | undefined,
  env: NodeJS.ProcessEnv,
): number {
  if (explicit !== undefined) {
    return parseStrictCliInt(String(explicit), "--oauth-clock-tolerance", {
      min: 0,
      max: 3600,
    });
  }
  const rawTolerance = nonEmptyEnv(env["OAUTH_CLOCK_TOLERANCE"]);
  if (rawTolerance !== undefined) {
    return parseStrictCliInt(rawTolerance, "OAUTH_CLOCK_TOLERANCE", {
      min: 0,
      max: 3600,
    });
  }
  return 60;
}

const MAX_OAUTH_RESOURCE_URI_LENGTH = 2048;

function trimAsciiSpaces(raw: string): string {
  let start = 0;
  while (start < raw.length && raw.charCodeAt(start) === 0x20) {
    start++;
  }
  let end = raw.length;
  while (end > start && raw.charCodeAt(end - 1) === 0x20) {
    end--;
  }
  return start === 0 && end === raw.length ? raw : raw.slice(start, end);
}

function hasForbiddenResourceUriChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (
      code < 0x21 ||
      code > 0x7e ||
      code === 0x22 || // "
      code === 0x5c // \
    ) {
      return true;
    }
  }
  return false;
}

/**
 * [BOUNDARY]: Validates OAuth 2.1 RFC 9728 `resourceUri` before it is echoed
 * into `WWW-Authenticate: Bearer realm="..."` headers. Trims only ASCII spaces
 * (`0x20`) so leading/trailing CTLs or Unicode separators fail closed, enforces
 * a 2048-char cap, allows only printable visible ASCII (`0x21–0x7e`, excluding
 * `"` and `\`), requires `http:`/`https:`, rejects embedded URL credentials
 * and fragments (RFC 9728 §2), and returns the exact trimmed identifier.
 */
export function validateOAuthResourceUri(raw: string, label: string): string {
  const trimmed = trimAsciiSpaces(raw);
  if (trimmed.length > MAX_OAUTH_RESOURCE_URI_LENGTH) {
    throw new ValidationError(
      `Invalid ${label}: exceeds maximum length of ${String(MAX_OAUTH_RESOURCE_URI_LENGTH)} characters.`,
    );
  }
  if (hasForbiddenResourceUriChar(trimmed)) {
    throw new ValidationError(
      `Invalid ${label}: contains forbidden quote, backslash, control, whitespace, or non-ASCII characters.`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError(
      `Invalid ${label}: must be a valid absolute http:// or https:// URI.`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ValidationError(
      `Invalid ${label}: scheme must be http: or https: (got ${sanitizeLogText(parsed.protocol)}).`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ValidationError(
      `Invalid ${label}: embedded URL credentials are not allowed.`,
    );
  }
  if (parsed.hash !== "" || trimmed.includes("#")) {
    throw new ValidationError(
      `Invalid ${label}: URL fragments are not allowed.`,
    );
  }
  return trimmed;
}

function resolveOAuthResourceUri(
  options: CliConfigOptions,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const hasExplicitResourceUri =
    rejectBlankCliOption(options.oauthResourceUri, "--oauth-resource-uri") !==
    undefined;
  const resourceUriSource = hasExplicitResourceUri
    ? "--oauth-resource-uri"
    : "OAUTH_RESOURCE_URI";
  // [INVARIANT]: Discard trimmed returns from rejectBlankCliOption/nonEmptyEnv so leading/trailing CTLs and Unicode separators reach validateOAuthResourceUri untrimmed and fail closed.
  const rawResourceUri = hasExplicitResourceUri
    ? options.oauthResourceUri
    : nonEmptyEnv(env["OAUTH_RESOURCE_URI"]) !== undefined
      ? env["OAUTH_RESOURCE_URI"]
      : undefined;
  return rawResourceUri !== undefined
    ? validateOAuthResourceUri(rawResourceUri, resourceUriSource)
    : undefined;
}

/**
 * Build OAuth 2.1 configuration from CLI options and environment.
 *
 * [BOUNDARY]: Eagerly rejects blank OAuth CLI flags and validates `oauthClockTolerance`
 * (`--oauth-clock-tolerance` / `OAUTH_CLOCK_TOLERANCE`) and `resourceUri`
 * (`--oauth-resource-uri` / `OAUTH_RESOURCE_URI`) before returning `undefined` when disabled.
 * [SIDE-EFFECT]: Performs outbound RFC 8414 discovery via `AuthorizationServerDiscovery` when `jwksUri` is unset.
 * [INVARIANT]: Fails closed whenever `oauthEnabled` is true and `issuer`,
 * `audience`, or `jwksUri` (explicit or RFC 8414 discovered) is missing or unreachable.
 */
export async function buildOAuthConfig(
  options: CliConfigOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<OAuthConfig | undefined> {
  const explicitIssuer = rejectBlankCliOption(
    options.oauthIssuer,
    "--oauth-issuer",
  );
  const explicitAudience = rejectBlankCliOption(
    options.oauthAudience,
    "--oauth-audience",
  );
  const explicitJwksUri = rejectBlankCliOption(
    options.oauthJwksUri,
    "--oauth-jwks-uri",
  );

  const oauthEnabled =
    options.oauthEnabled ??
    (parseStrictEnvBoolean(env["OAUTH_ENABLED"], "OAUTH_ENABLED") ?? false);

  const clockTolerance = resolveOAuthClockTolerance(
    options.oauthClockTolerance,
    env,
  );
  const resourceUri = resolveOAuthResourceUri(options, env);

  if (!oauthEnabled) {
    return undefined;
  }

  const issuer = explicitIssuer ?? nonEmptyEnv(env["OAUTH_ISSUER"]);
  const audience = explicitAudience ?? nonEmptyEnv(env["OAUTH_AUDIENCE"]);
  let jwksUri = explicitJwksUri ?? nonEmptyEnv(env["OAUTH_JWKS_URI"]);

  if (!issuer) {
    throw new ValidationError(
      "OAuth 2.1 is enabled (--oauth-enabled / OAUTH_ENABLED=true) but --oauth-issuer / OAUTH_ISSUER is missing.",
    );
  }
  if (!audience) {
    throw new ValidationError(
      "OAuth 2.1 is enabled (--oauth-enabled / OAUTH_ENABLED=true) but --oauth-audience / OAUTH_AUDIENCE is missing.",
    );
  }

  if (!jwksUri) {
    // [AGENT-HINT]: Keep dynamic import so OAuth discovery/auth graph stays unloaded on non-OAuth or explicit-JWKS starts.
    const { AuthorizationServerDiscovery } = await import(
      "../auth/authorization-server-discovery.js"
    );
    const discovery = new AuthorizationServerDiscovery({
      authServerUrl: issuer,
    });
    jwksUri = await discovery.getJwksUri();
    logger.debug("JWKS URI discovered from issuer", { jwksUri });
  }

  if (!jwksUri) {
    throw new ValidationError(
      "OAuth 2.1 is enabled but JWKS URI could not be resolved. Provide --oauth-jwks-uri / OAUTH_JWKS_URI.",
    );
  }

  return {
    enabled: true,
    authorizationServerUrl: issuer,
    issuer,
    audience,
    jwksUri,
    clockTolerance,
    ...(resourceUri !== undefined ? { resourceUri } : {}),
  };
}
