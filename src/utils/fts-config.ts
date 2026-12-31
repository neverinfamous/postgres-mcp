/**
 * postgres-mcp - FTS Configuration Validation
 * Validates PostgreSQL full-text search configuration names against SQL injection.
 */

export class InvalidFtsConfigError extends Error {
  constructor(config: string) {
    super(`Invalid FTS configuration name: "${config}"`);
    this.name = "InvalidFtsConfigError";
  }
}

const VALID_CONFIG_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_$]*$/;
const MAX_CONFIG_LENGTH = 63;

/**
 * Validates a PostgreSQL full-text search configuration name (`<= 63` chars, unquoted identifier).
 * @param config - The configuration name to validate
 * @throws InvalidFtsConfigError if the config name is invalid
 */
export function validateFtsConfig(config: string): void {
  if (!config || typeof config !== "string") {
    throw new InvalidFtsConfigError(typeof config === "string" ? config : typeof config);
  }

  if (config.length > MAX_CONFIG_LENGTH) {
    throw new InvalidFtsConfigError(config);
  }

  if (!VALID_CONFIG_PATTERN.test(config)) {
    throw new InvalidFtsConfigError(config);
  }
}

/** @returns The validated config name (unchanged if valid). @throws InvalidFtsConfigError */
export function sanitizeFtsConfig(config: string): string {
  validateFtsConfig(config);
  return config;
}
