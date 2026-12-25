/**
 * postgres-mcp - pgcrypto CPU Work-Factor & PGP Options Bounds
 *
 * [INTENT]: Keeps read-scoped pgcrypto tools (`pg_pgcrypto_crypt`, `pg_pgcrypto_encrypt`)
 * bounded so callers cannot pin PostgreSQL backend CPU cores via extreme salt/S2K costs.
 */

// [BOUNDARY]: Cap bcrypt/xdes/sha-crypt/S2K work factors so read-scoped callers cannot pin a backend CPU core.
export const MAX_BF_ITERATIONS = 16;
export const MAX_XDES_ITERATIONS = 100_000;
export const MAX_SHA_CRYPT_ROUNDS = 100_000;
export const MAX_PGP_S2K_COUNT = 65_536;

const BCRYPT_SALT_RE = /^\$2[abxy]\$(\d{2})\$/;
const SHA_CRYPT_ROUNDS_RE = /^\$[56]\$rounds=(\d+)\$/;
const CRYPT_BASE64_CHARS =
  "./0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const STRICT_NON_NEG_INT_RE = /^\d+$/;

const SAFE_PGP_ENCRYPT_OPTIONS = new Set([
  "cipher-algo",
  "compress-algo",
  "compress-level",
  "convert-crlf",
  "disable-mdc",
  "sess-key",
  "s2k-mode",
  "s2k-digest-algo",
  "s2k-cipher-algo",
  "s2k-count",
  "unicode-mode",
]);

function hasUnsafeControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Reject bcrypt (`$2a$`/`$2b$`/`$2x$`/`$2y$`), xdes, and PG 18 SHA-crypt (`$5$`/`$6$` `rounds=`)
 * salts whose encoded work factor exceeds safe CPU bounds.
 */
export function assertBoundedCryptSaltCost(salt: string): string | null {
  const bfMatch = BCRYPT_SALT_RE.exec(salt);
  if (bfMatch?.[1] !== undefined) {
    const cost = Number.parseInt(bfMatch[1], 10);
    if (cost < 4 || cost > MAX_BF_ITERATIONS) {
      return `Blowfish (bf) salt cost must be between 4 and ${String(MAX_BF_ITERATIONS)}`;
    }
    return null;
  }
  if (salt.startsWith("$5$rounds=") || salt.startsWith("$6$rounds=")) {
    const shaMatch = SHA_CRYPT_ROUNDS_RE.exec(salt);
    if (shaMatch?.[1] === undefined) {
      return "Invalid SHA-crypt rounds parameter format";
    }
    const rounds = Number(shaMatch[1]);
    if (
      !Number.isSafeInteger(rounds) ||
      rounds < 1000 ||
      rounds > MAX_SHA_CRYPT_ROUNDS
    ) {
      return `SHA-crypt rounds must be a safe integer between 1000 and ${String(MAX_SHA_CRYPT_ROUNDS)}`;
    }
    return null;
  }
  if (salt.startsWith("_") && salt.length >= 5) {
    let count = 0;
    for (let i = 0; i < 4; i++) {
      const idx = CRYPT_BASE64_CHARS.indexOf(salt[i + 1] ?? "");
      if (idx === -1) {
        return "Invalid Extended DES (xdes) salt iteration encoding";
      }
      count |= idx << (i * 6);
    }
    if (count > MAX_XDES_ITERATIONS) {
      return `Extended DES (xdes) salt iterations must not exceed ${String(MAX_XDES_ITERATIONS)}`;
    }
  }
  return null;
}

/**
 * Validate `pgp_sym_encrypt` comma-separated `key=value` options against an allowlist
 * and cap `s2k-count` to prevent backend CPU exhaustion.
 */
export function assertSafePgpEncryptOptions(options: string): string | null {
  if (hasUnsafeControlChar(options)) {
    return "PGP options must not contain control characters";
  }
  const trimmed = options.trim();
  if (trimmed === "") {
    return "PGP options must not be empty";
  }
  const segments = trimmed.split(",");
  for (const segment of segments) {
    const part = segment.trim();
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0 || eqIdx === part.length - 1) {
      return `Invalid PGP option segment: "${part}" (expected key=value)`;
    }
    const key = part.slice(0, eqIdx).trim().toLowerCase();
    const value = part.slice(eqIdx + 1).trim();
    if (!SAFE_PGP_ENCRYPT_OPTIONS.has(key)) {
      return `Unsupported PGP option: "${key}"`;
    }
    if (value === "" || value.includes("=")) {
      return `Invalid value for PGP option "${key}"`;
    }
    if (key === "s2k-count") {
      if (!STRICT_NON_NEG_INT_RE.test(value)) {
        return `PGP option "s2k-count" must be an integer between 1024 and ${String(MAX_PGP_S2K_COUNT)}`;
      }
      const count = Number(value);
      if (
        !Number.isSafeInteger(count) ||
        count < 1024 ||
        count > MAX_PGP_S2K_COUNT
      ) {
        return `PGP option "s2k-count" must be a safe integer between 1024 and ${String(MAX_PGP_S2K_COUNT)}`;
      }
    }
  }
  return null;
}
