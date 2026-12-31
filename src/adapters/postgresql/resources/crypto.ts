/**
 * pgcrypto Status Resource
 *
 * Provides pgcrypto extension availability and usage information.
 */

import type { PostgresAdapter } from "../postgres-adapter.js";
import type { ResourceDefinition } from "../../../types/index.js";
import { LOW_PRIORITY } from "../../../utils/resource-annotations.js";
import { stringifyWithTokenEstimate } from "../../../utils/tokens.js";
import { toStr } from "../../../utils/query-helpers.js";
import {
  MAX_ERROR_SCAN_CHARS,
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactPgSqlLiterals,
  sanitizeLogText,
} from "../../../utils/log-sanitizer.js";
import {
  fenceMetadataComment,
  fenceMetadataIdentifier,
} from "../metadata-fencing.js";
import { getPgSqlState } from "../tools/core/error-helpers.js";

interface CryptoResourceData {
  extensionInstalled: boolean;
  extensionVersion: string | null;
  error?: string;
  availableAlgorithms: {
    hashing: {
      secure: string[];
      legacy: string[];
    };
    hmac: string[];
    encryption: string[];
  };
  securityNotes: {
    legacyAlgorithms: string;
    passwordHashing?: string;
  } | null;
  uuid: {
    genRandomUuidAvailable: boolean;
    truncated: boolean;
    uuidColumns: {
      schema: string;
      table: string;
      column: string;
      hasDefault: boolean;
    }[];
  };
  passwordHashing: {
    status: "detected" | "none_found" | "not_checked";
    truncated: boolean;
    detectedColumns: {
      schema: string;
      table: string;
      column: string;
    }[];
  };
  encryptedColumnsTruncated: boolean;
  encryptedColumns: {
    schema: string;
    table: string;
    column: string;
    byteaType: boolean;
  }[];
  recommendations: string[];
}

const AVAILABLE_ALGORITHMS: CryptoResourceData["availableAlgorithms"] = {
  hashing: {
    secure: ["sha256", "sha384", "sha512"],
    legacy: ["md5", "sha1", "sha224"],
  },
  hmac: ["md5", "sha1", "sha256", "sha384", "sha512"],
  encryption: ["bf", "aes128", "aes192", "aes256", "3des", "cast5"],
};

const LEGACY_ALGORITHMS_NOTE =
  "MD5 and SHA-1 are available for compatibility but not recommended for security-sensitive hashing. Use SHA-256+ or bcrypt for new applications.";

function createEmptyCryptoData(): CryptoResourceData {
  return {
    extensionInstalled: false,
    extensionVersion: null,
    availableAlgorithms: {
      hashing: { secure: [], legacy: [] },
      hmac: [],
      encryption: [],
    },
    securityNotes: null,
    uuid: { genRandomUuidAvailable: false, truncated: false, uuidColumns: [] },
    passwordHashing: {
      status: "not_checked",
      truncated: false,
      detectedColumns: [],
    },
    encryptedColumnsTruncated: false,
    encryptedColumns: [],
    recommendations: [],
  };
}

async function fetchUuidInfo(
  adapter: PostgresAdapter,
  nonce: string,
): Promise<CryptoResourceData["uuid"]> {
  const [genRandomUuidAvailable, uuidResult] = await Promise.all([
    adapter
      .executeQuery(`SELECT gen_random_uuid()`)
      .then(() => true)
      .catch((err: unknown) => {
        // SQLSTATE 42883: gen_random_uuid() is unavailable on PostgreSQL < 13 when pgcrypto is outside search_path
        if (getPgSqlState(err) === "42883") {
          return false;
        }
        throw err;
      }),
    adapter.executeQuery(
      `SELECT n.nspname as schema_name, c.relname as table_name,
              a.attname as column_name, d.adbin IS NOT NULL as has_default
       FROM pg_attribute a
       JOIN pg_class c ON a.attrelid = c.oid
       JOIN pg_namespace n ON c.relnamespace = n.oid
       JOIN pg_type t ON a.atttypid = t.oid
       LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
       WHERE t.typname = 'uuid'
         AND c.relkind IN ('r', 'p', 'm')
         AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND a.attnum > 0 AND NOT a.attisdropped
       ORDER BY n.nspname, c.relname, a.attname
       LIMIT 101`,
    ),
  ]);

  const rawUuidRows = uuidResult.rows ?? [];
  const truncated = rawUuidRows.length > 100;
  const uuidColumns = rawUuidRows.slice(0, 100).map((row) => ({
    schema: fenceMetadataIdentifier(toStr(row["schema_name"]), nonce),
    table: fenceMetadataIdentifier(toStr(row["table_name"]), nonce),
    column: fenceMetadataIdentifier(toStr(row["column_name"]), nonce),
    hasDefault: Boolean(row["has_default"]),
  }));

  return {
    genRandomUuidAvailable,
    truncated,
    uuidColumns,
  };
}

async function fetchPasswordHashingInfo(
  adapter: PostgresAdapter,
  nonce: string,
): Promise<CryptoResourceData["passwordHashing"]> {
  const pwdHashResult = await adapter.executeQuery(
    `SELECT n.nspname as schema_name, c.relname as table_name, a.attname as column_name
     FROM pg_attribute a
     JOIN pg_class c ON a.attrelid = c.oid
     JOIN pg_namespace n ON c.relnamespace = n.oid
     WHERE (
         a.attname ILIKE '%password%hash%' OR a.attname ILIKE '%pwd%hash%' OR
         a.attname ILIKE '%pass%hash%' OR a.attname = 'password_digest' OR
         a.attname = 'encrypted_password'
     )
     AND c.relkind IN ('r', 'p', 'm')
     AND n.nspname NOT IN ('pg_catalog', 'information_schema')
     AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY n.nspname, c.relname, a.attname
     LIMIT 21`,
  );

  const rawRows = pwdHashResult.rows ?? [];
  const truncated = rawRows.length > 20;
  const detectedColumns = rawRows.slice(0, 20).map((row) => ({
    schema: fenceMetadataIdentifier(toStr(row["schema_name"]), nonce),
    table: fenceMetadataIdentifier(toStr(row["table_name"]), nonce),
    column: fenceMetadataIdentifier(toStr(row["column_name"]), nonce),
  }));

  return {
    status: detectedColumns.length > 0 ? "detected" : "none_found",
    truncated,
    detectedColumns,
  };
}

async function fetchEncryptedColumns(
  adapter: PostgresAdapter,
  nonce: string,
): Promise<{
  columns: CryptoResourceData["encryptedColumns"];
  truncated: boolean;
}> {
  const byteaResult = await adapter.executeQuery(
    `SELECT n.nspname as schema_name, c.relname as table_name, a.attname as column_name
     FROM pg_attribute a
     JOIN pg_class c ON a.attrelid = c.oid
     JOIN pg_namespace n ON c.relnamespace = n.oid
     JOIN pg_type t ON a.atttypid = t.oid
     WHERE t.typname = 'bytea'
       AND (
           a.attname ILIKE '%encrypt%' OR a.attname ILIKE '%secret%' OR
           a.attname ILIKE '%secure%' OR a.attname ILIKE '%cipher%'
       )
       AND c.relkind IN ('r', 'p', 'm')
       AND n.nspname NOT IN ('pg_catalog', 'information_schema')
       AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY n.nspname, c.relname, a.attname
     LIMIT 21`,
  );

  const rawRows = byteaResult.rows ?? [];
  return {
    truncated: rawRows.length > 20,
    columns: rawRows.slice(0, 20).map((row) => ({
      schema: fenceMetadataIdentifier(toStr(row["schema_name"]), nonce),
      table: fenceMetadataIdentifier(toStr(row["table_name"]), nonce),
      column: fenceMetadataIdentifier(toStr(row["column_name"]), nonce),
      byteaType: true,
    })),
  };
}

function populateCryptoRecommendations(result: CryptoResourceData): void {
  if (!result.uuid.genRandomUuidAvailable) {
    result.recommendations.push(
      "gen_random_uuid() not available. Upgrade PostgreSQL to 13+ or ensure pgcrypto is properly installed.",
    );
  }
  const withoutDefault = result.uuid.uuidColumns.filter((c) => !c.hasDefault);
  if (withoutDefault.length > 0) {
    result.recommendations.push(
      result.uuid.truncated
        ? `At least ${String(withoutDefault.length)} UUID columns without default (first 100 columns inspected). Consider adding DEFAULT gen_random_uuid().`
        : `${String(withoutDefault.length)} UUID columns without default. Consider adding DEFAULT gen_random_uuid().`,
    );
  }
  if (result.passwordHashing.status === "none_found") {
    result.recommendations.push(
      "No password hash columns detected. For auth systems, use crypt() + gen_salt('bf') for secure password storage.",
    );
  }

  result.securityNotes =
    result.passwordHashing.status === "detected"
      ? {
          legacyAlgorithms: LEGACY_ALGORITHMS_NOTE,
          passwordHashing:
            "Password hash columns detected. Verify bcrypt (gen_salt('bf')) or SCRAM-SHA-256 is used for storage.",
        }
      : { legacyAlgorithms: LEGACY_ALGORITHMS_NOTE };

  if (result.passwordHashing.status === "none_found") {
    result.recommendations.push(
      "Security best practices: Use bcrypt (gen_salt('bf')) for passwords, SHA-256+ for data integrity, AES-256 for encryption.",
    );
  }
  if (result.passwordHashing.truncated) {
    result.recommendations.push(
      "Password hash column inspection stopped at 20 columns; additional columns were not inspected.",
    );
  }
  if (result.encryptedColumnsTruncated) {
    result.recommendations.push(
      "Encrypted column inspection stopped at 20 columns; additional columns were not inspected.",
    );
  }
}

export function createCryptoResource(
  adapter: PostgresAdapter,
): ResourceDefinition {
  return {
    uri: "postgres://crypto",
    name: "pgcrypto Status",
    description:
      "pgcrypto extension availability, algorithms, and security recommendations",
    mimeType: "application/json",
    annotations: LOW_PRIORITY,
    ttlMs: 0,
    cacheScope: "private",
    handler: async (): Promise<string> => {
      const result = createEmptyCryptoData();
      const extCheck = await adapter.executeQuery(
        `SELECT extversion FROM pg_extension WHERE extname = 'pgcrypto'`,
      );

      if (!extCheck.rows || extCheck.rows.length === 0) {
        result.recommendations.push(
          "pgcrypto extension is not installed. Use pg_pgcrypto_create_extension to enable cryptographic functions.",
        );
        return stringifyWithTokenEstimate(result);
      }

      const nonce = createResponseFenceNonce();
      result.extensionInstalled = true;
      const extVersion = extCheck.rows[0]?.["extversion"];
      result.extensionVersion =
        typeof extVersion === "string"
          ? fenceMetadataComment(extVersion, nonce)
          : null;
      result.availableAlgorithms = AVAILABLE_ALGORITHMS;

      try {
        const [uuid, passwordHashing, encryptedColumns] = await Promise.all([
          fetchUuidInfo(adapter, nonce),
          fetchPasswordHashingInfo(adapter, nonce),
          fetchEncryptedColumns(adapter, nonce),
        ]);
        result.uuid = uuid;
        result.passwordHashing = passwordHashing;
        result.encryptedColumns = encryptedColumns.columns;
        result.encryptedColumnsTruncated = encryptedColumns.truncated;
        populateCryptoRecommendations(result);
      } catch (err: unknown) {
        const message = (err instanceof Error ? err.message : String(err)).slice(
          0,
          MAX_ERROR_SCAN_CHARS,
        );
        result.error = fenceUntrustedContent(
          sanitizeLogText(redactPgSqlLiterals(message)),
          4096,
          nonce,
        );
        result.recommendations.push(
          "Error querying pgcrypto data. Check permissions.",
        );
      }

      return stringifyWithTokenEstimate(result);
    },
  };
}
