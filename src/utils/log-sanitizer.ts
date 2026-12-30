/**
 * postgres-mcp - Secret Redaction, Log Sanitization & Prompt-Injection Nonce Fencing
 *
 * [INTENT]: Single source of truth for inline DSN/secret redaction, C0/C1/Unicode/BiDi
 * control-character stripping, recursive sensitive-key scrubbing (including arrays),
 * and per-response 128-bit `<untrusted_remote_content_<32-hex>>` nonce fencing.
 */

import { randomBytes } from "node:crypto";
import { isUint8Array } from "node:util/types";
import { isRecord } from "./type-guards.js";
import { redactPgSqlLiterals } from "./pg-sql-redactor.js";

export { redactPgSqlLiterals } from "./pg-sql-redactor.js";

/**
 * [BOUNDARY]: Shared pre-redaction scan window (`8192 + 512` lookahead) so SQL
 * literal redaction completes before clamping output to 8192/4096 characters.
 */
export const MAX_ERROR_SCAN_CHARS = 8704;

const SQL_FIELD_KEY_RE =
  /^(?:sql|query|statement|where|ddl|command|filter|expression|definition|migration_?sql|rollback_?sql|condition|having|for_?values|(?:sql|query)[12ab])$/i;
const SQL_ARRAY_FIELD_KEY_RE = /^statements$/i;

const SAFE_TOKEN_KEYS_RE =
  /^(?:token_?estimate|tokens|tokenizer|primary_?key|partition_?key|subpartition_?key|foreign_?key|foreign_?keys|target_?key|schema_?key|conflict_?key|group_?key)$/i;

const SENSITIVE_KEY_RE =
  /password|passwd|pwd|(?:^|[_-])pass(?:$|[_-])|secret|token|authorization|^key$|[_-]key$|apikey|api[_-]key|accesstoken|access[_-]?token|access[_-]?key|accesskey|refreshtoken|refresh[_-]?token|credential|credentials|issuer|audience|jwksuri|jwks_uri|authorization_?server_?url|bearer_?format|oauth_?config|^oauth$|scopes_?supported|client_secret|clientsecret|private[_-]key|privatekey|signing[_-]key|signingkey|master[_-]key|masterkey|secret[_-]?key|dsn|connectionstring|connection_string|ssl[_-]key|sslkey|passphrase/i;

const CRED_URI_RE =
  /(\b(?:postgresql|postgres|mysql|mysqlx|redis|rediss|mongodb|amqp|https?|ftp):\/\/[^:\s/@"']{0,64}:)([^\s/"'@]{1,256})(@[^\s/"'@]{1,256}|\.\.\.$|$)/gi;

const CRED_PORT_RE = /^\d{1,5}$/;

const AUTH_HEADER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;

const KV_SECRET_RE =
  /\b([a-z0-9_-]{0,32}(?:password|passwd|pwd|passphrase|secrets?|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|auth[_-]?token))\s*([=:])\s*(?:"(?:[^"\\]|\\[\s\S])*(?:"|$)|'(?:[^'\\]|\\[\s\S])*(?:'|$)|`(?:[^`\\]|\\[\s\S])*(?:`|$)|[^\s,;)"'`]+)/gi;

const CLI_FLAG_SECRET_RE =
  /(^|[\s(,;])(--?[a-z0-9_-]{0,32}(?:password|passwd|pwd|passphrase|secrets?|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|auth[_-]?token|token))(\s+)(?:"(?:[^"\\]|\\[\s\S])*(?:"|$)|'(?:[^'\\]|\\[\s\S])*(?:'|$)|`(?:[^`\\]|\\[\s\S])*(?:`|$)|(?![=:](?:[\s,;)"'`]|$))(?!-{1,2}[a-z0-9])(?:[^\s"'`]*[^\s,;)"'`]|[^\s,;)"'`]))/gi;

/**
 * Check whether an object property key holds sensitive credentials or auth config.
 */
export function isSensitiveKey(key: string): boolean {
  if (SAFE_TOKEN_KEYS_RE.test(key)) {
    return false;
  }
  return SENSITIVE_KEY_RE.test(key);
}

/**
 * Strip C0 (`0x00-0x1F` except optionally preserved `\t\n\r`), `0x7F`, C1 (`0x80-0x9F`),
 * Unicode line/paragraph separators (`\u2028`, `\u2029`), and BiDi override code points
 * in a single linear O(N) pass without control-character regexes.
 */
export function stripUnsafeControlChars(
  input: string,
  preserveWhitespace = false,
): string {
  let out = "";
  let lastClean = 0;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code <= 0x1f) {
      if (
        preserveWhitespace &&
        (code === 0x09 || code === 0x0a || code === 0x0d)
      ) {
        continue;
      }
      out += input.slice(lastClean, i) + " ";
      lastClean = i + 1;
      continue;
    }
    if (
      code === 0x7f ||
      (code >= 0x80 && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      out += input.slice(lastClean, i) + " ";
      lastClean = i + 1;
    }
  }
  if (lastClean === 0) return input;
  return out + input.slice(lastClean);
}

/**
 * Redact inline connection URIs (`postgres://user:pass@host`), Bearer/Basic headers,
 * `password=...`/`passphrase=...` key-value pairs, and space-delimited CLI flag secrets
 * (`--password <value>`, `-token <value>`, etc.) in free-form text or error strings.
 */
export function redactInlineSecrets(text: string): string {
  if (text === "") return text;
  const step1 = text.includes("://")
    ? text.replace(
        CRED_URI_RE,
        (full: string, prefix: string, cred: string, suffix: string) => {
          if (suffix.startsWith("@")) {
            return `${prefix}[REDACTED]${suffix}`;
          }
          // [INTENT]: Preserve numeric host:port URLs when no '@' follows while still redacting truncated credential prefixes.
          return CRED_PORT_RE.test(cred) ? full : `${prefix}[REDACTED]${suffix}`;
        },
      )
    : text;
  const step2 = /\b(?:bearer|basic)\s/i.test(step1)
    ? step1.replace(AUTH_HEADER_RE, "$1 [REDACTED]")
    : step1;
  const step3 =
    step2.includes("=") || step2.includes(":")
      ? step2.replace(KV_SECRET_RE, "$1$2[REDACTED]")
      : step2;
  if (!step3.includes("-")) {
    return step3;
  }
  return step3.replace(CLI_FLAG_SECRET_RE, "$1$2$3[REDACTED]");
}

/**
 * Redact inline secrets and strip single-line log-forging control characters.
 */
export function sanitizeLogText(text: string): string {
  return stripUnsafeControlChars(redactInlineSecrets(text), false);
}

const MAX_REDACT_NODES = 10_000;

function redactSqlString(val: string): string {
  return stripUnsafeControlChars(
    redactInlineSecrets(redactPgSqlLiterals(val)),
    true,
  );
}

export interface RedactSensitiveOptions {
  /**
   * Optional caller-scoped predicate exempting specific non-secret properties
   * (e.g. integer repository indices in structured CLI JSON) from key-name redaction.
   *
   * `parentKey` is `undefined` at the root, the enclosing property key for nested
   * object properties and direct elements of a 1-D array (`repo: [{ key: 1 }]`),
   * and reset to `undefined` for nested arrays (`repo: [[{ key: 1 }]]`) so 1-D
   * exemptions cannot leak into deeper arrays.
   *
   * Never bypasses inline secret redaction on string values.
   */
  isSafeProperty?: (
    key: string,
    value: unknown,
    parentKey?: string,
  ) => boolean;
  /**
   * Optional leaf-string post-processor applied after secret/SQL redaction
   * (e.g. single-line control-char stripping + nonce fencing). Never invoked
   * on trusted sentinels (`"[REDACTED]"`, `"[MAX_DEPTH]"`, `"[TRUNCATED]"`,
   * `"[Circular]"`) or ISO-serialized `Date` values.
   */
  transformString?: (sanitized: string) => string;
}

function redactSqlArray(
  val: unknown[],
  key: string,
  depth: number,
  seen: WeakSet<object>,
  budget: { remaining: number },
  isSafeProperty: RedactSensitiveOptions["isSafeProperty"],
  transformString: RedactSensitiveOptions["transformString"],
): unknown {
  if (depth + 1 > 16) return "[MAX_DEPTH]";
  if (seen.has(val)) return "[Circular]";
  if (budget.remaining <= 0) return "[TRUNCATED]";
  budget.remaining--;
  seen.add(val);
  try {
    const out: unknown[] = [];
    for (const item of val) {
      if (budget.remaining <= 0) {
        out.push("[TRUNCATED]");
        break;
      }
      if (typeof item === "string") {
        budget.remaining--;
        if (depth + 2 > 16) {
          out.push("[MAX_DEPTH]");
        } else {
          const cleaned = redactSqlString(item);
          out.push(transformString ? transformString(cleaned) : cleaned);
        }
      } else {
        if (item === null || typeof item !== "object") {
          budget.remaining--;
        }
        out.push(
          redactSensitiveValueInternal(
            item,
            depth + 2,
            seen,
            budget,
            isSafeProperty,
            // [BOUNDARY]: Reset parentKey on nested arrays so 1-D array exemptions do not leak deeper.
            isSafeProperty !== undefined && !Array.isArray(item)
              ? key
              : undefined,
            transformString,
          ),
        );
      }
    }
    return out;
  } finally {
    seen.delete(val);
  }
}

function redactObjectProperty(
  key: string,
  val: unknown,
  depth: number,
  seen: WeakSet<object>,
  budget: { remaining: number },
  isSafeProperty?: RedactSensitiveOptions["isSafeProperty"],
  parentKey?: string,
  transformString?: RedactSensitiveOptions["transformString"],
): unknown {
  if (
    isSensitiveKey(key) &&
    val !== undefined &&
    val !== null &&
    !isSafeProperty?.(key, val, parentKey)
  ) {
    return "[REDACTED]";
  }
  if (typeof val === "string" && SQL_FIELD_KEY_RE.test(key)) {
    if (depth + 1 > 16) return "[MAX_DEPTH]";
    const cleaned = redactSqlString(val);
    return transformString ? transformString(cleaned) : cleaned;
  }
  if (Array.isArray(val) && SQL_ARRAY_FIELD_KEY_RE.test(key)) {
    return redactSqlArray(
      val,
      key,
      depth,
      seen,
      budget,
      isSafeProperty,
      transformString,
    );
  }
  return redactSensitiveValueInternal(
    val,
    depth + 1,
    seen,
    budget,
    isSafeProperty,
    key,
    transformString,
  );
}

function redactArrayValue(
  value: unknown[],
  depth: number,
  activeSeen: WeakSet<object>,
  activeBudget: { remaining: number },
  isSafeProperty: RedactSensitiveOptions["isSafeProperty"],
  parentKey: string | undefined,
  transformString: RedactSensitiveOptions["transformString"],
): unknown[] {
  const out: unknown[] = [];
  for (const item of value) {
    if (activeBudget.remaining <= 0) {
      out.push("[TRUNCATED]");
      break;
    }
    if (item === null || typeof item !== "object") activeBudget.remaining--;
    out.push(
      redactSensitiveValueInternal(
        item,
        depth + 1,
        activeSeen,
        activeBudget,
        isSafeProperty,
        // [BOUNDARY]: Reset parentKey on nested arrays so 1-D exemptions (e.g. `repo[].key`) do not leak into `repo[[{ key }]]`.
        isSafeProperty !== undefined &&
          parentKey !== undefined &&
          !Array.isArray(item)
          ? parentKey
          : undefined,
        transformString,
      ),
    );
  }
  return out;
}

function redactSensitiveValueInternal(
  value: unknown,
  depth: number,
  seen: WeakSet<object> | undefined,
  budget: { remaining: number } | undefined,
  isSafeProperty: RedactSensitiveOptions["isSafeProperty"],
  parentKey: string | undefined,
  transformString: RedactSensitiveOptions["transformString"],
): unknown {
  if (depth > 16) {
    if (budget !== undefined && value !== null && typeof value === "object") {
      if (budget.remaining <= 0) return "[TRUNCATED]";
      budget.remaining--;
    }
    return "[MAX_DEPTH]";
  }
  if (typeof value === "string") {
    const cleaned = stripUnsafeControlChars(redactInlineSecrets(value), true);
    return transformString ? transformString(cleaned) : cleaned;
  }
  if (typeof value === "bigint") return value.toString();
  if (isUint8Array(value)) {
    if (budget !== undefined && budget.remaining <= 0) return "[TRUNCATED]";
    if (budget !== undefined) budget.remaining--;
    return `[Binary ${String(value.byteLength)} bytes]`;
  }
  if (value instanceof Date) {
    if (budget !== undefined && budget.remaining <= 0) return "[TRUNCATED]";
    if (budget !== undefined) budget.remaining--;
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (value === null || typeof value !== "object") return value;
  const activeSeen = seen ?? new WeakSet();
  const activeBudget = budget ?? { remaining: MAX_REDACT_NODES };
  if (activeBudget.remaining <= 0) return "[TRUNCATED]";
  activeBudget.remaining--;
  if (activeSeen.has(value)) return "[Circular]";
  activeSeen.add(value);
  try {
    if (Array.isArray(value)) {
      return redactArrayValue(
        value,
        depth,
        activeSeen,
        activeBudget,
        isSafeProperty,
        parentKey,
        transformString,
      );
    }
    if (!isRecord(value)) return value;
    // Safe plain object: __proto__, constructor, and prototype are explicitly skipped below.
    const out: Record<string, unknown> = {};
    let processed = 0;
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      if (processed > 0 && activeBudget.remaining <= 0) {
        out["_truncated"] = "[TRUNCATED]";
        break;
      }
      const val: unknown = value[key];
      if (val === null || typeof val !== "object") activeBudget.remaining--;
      out[key] = redactObjectProperty(
        key,
        val,
        depth,
        activeSeen,
        activeBudget,
        isSafeProperty,
        parentKey,
        transformString,
      );
      processed++;
    }
    return out;
  } finally {
    activeSeen.delete(value);
  }
}

/**
 * Recursively redact sensitive keys and inline secrets across nested objects and arrays.
 * Optional `options.isSafeProperty` allows callers to exempt tightly scoped non-secret
 * properties (such as bounded integer indices) from key-name redaction, and optional
 * `options.transformString` post-processes sanitized string leaves (e.g. nonce fencing).
 */
export function redactSensitiveValue(
  value: unknown,
  depth = 0,
  seen?: WeakSet<object>,
  budget?: { remaining: number },
  options?: RedactSensitiveOptions,
): unknown {
  return redactSensitiveValueInternal(
    value,
    depth,
    seen,
    budget,
    options?.isSafeProperty,
    undefined,
    options?.transformString,
  );
}

// [INTENT]: Holds the auth method name (e.g., scram-sha-256), not a secret value.
const SAFE_PG_SETTING_NAMES = new Set(["password_encryption"]);

const SENSITIVE_PG_SETTING_NAMES = new Set([
  "ssl_key_file",
  "krb_server_keyfile",
  "ssl_cert_file",
  "ssl_ca_file",
  "ssl_crl_file",
  "ssl_crl_dir",
  "ssl_dh_params_file",
  "data_directory",
  "config_file",
  "hba_file",
  "ident_file",
  "external_pid_file",
  "unix_socket_directories",
  "oauth_validator_libraries",
]);

const SENSITIVE_PG_SETTING_RE =
  /(?:password|passphrase|secret|token|conninfo|archive_command|restore_command|recovery_end_command|archive_cleanup_command|(?:^|[._-])(?:api_?key|private_?key|secret_?key|access_?key|signing_?key|encryption_?key|master_?key|keyfile|key_file|credentials?|dsn|connection_?string|passwd|pwd)(?:$|[._-]))/i;

/**
 * Redact sensitive `pg_settings` values (e.g., `primary_conninfo`,
 * `ssl_passphrase_command`, `archive_command`, TLS/Kerberos key and host-path
 * settings, and delimited custom credential GUCs) and strip control characters.
 */
export function redactPgSettingValue(name: string, value: string): string {
  const lower = name.toLowerCase();
  if (
    !SAFE_PG_SETTING_NAMES.has(lower) &&
    (SENSITIVE_PG_SETTING_NAMES.has(lower) ||
      SENSITIVE_PG_SETTING_RE.test(name)) &&
    value !== ""
  ) {
    return "[REDACTED]";
  }
  return sanitizeLogText(value);
}

const HEX_32_RE = /^[0-9a-f]{32}$/;
const UNTRUSTED_TAG_RE = /<\s*(?:(\/)\s*)?untrusted_remote_content/gi;

/**
 * Generate a fresh 128-bit hex nonce for per-response `<untrusted_remote_content_<32-hex>>` fencing.
 */
export function createResponseFenceNonce(): string {
  return randomBytes(16).toString("hex");
}

/**
 * Wrap untrusted external/database/audit text in a per-response 128-bit random nonce
 * tag (`<untrusted_remote_content_<32-hex>>`) after stripping unsafe control characters
 * and neutralizing any inner `<untrusted_remote_content` closing-tag spoofing attempts.
 * Pass a response-scoped `nonce` from `createResponseFenceNonce()` to avoid redundant
 * CSPRNG calls across multiple fenced fields in the same response.
 */
export function fenceUntrustedContent(
  rawText: string,
  maxChars?: number,
  nonce?: string,
): string {
  const truncated =
    maxChars !== undefined && maxChars > 0 && rawText.length > maxChars
      ? `${rawText.slice(0, maxChars)}...[TRUNCATED]`
      : rawText;
  const cleaned = stripUnsafeControlChars(truncated, true).replace(
    UNTRUSTED_TAG_RE,
    (_match: string, slash: string | undefined) =>
      `&lt;${slash ?? ""}untrusted_remote_content`,
  );
  const effectiveNonce =
    nonce !== undefined && HEX_32_RE.test(nonce)
      ? nonce
      : createResponseFenceNonce();
  return `<untrusted_remote_content_${effectiveNonce}>\n${cleaned}\n</untrusted_remote_content_${effectiveNonce}>`;
}
