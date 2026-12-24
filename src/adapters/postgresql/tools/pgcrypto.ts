/**
 * PostgreSQL pgcrypto Extension Tools
 * 9 tools total.
 */

import type { PostgresAdapter } from "../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
  ErrorResponse,
} from "../../../types/index.js";
import { ValidationError } from "../../../types/index.js";
import { adminIdempotent, readOnly } from "../../../utils/annotations.js";
import { getToolIcons } from "../../../utils/icons.js";
import { formatHandlerErrorResponse } from "./core/error-helpers.js";
import { sanitizeIdentifier } from "../../../utils/identifiers.js";
import { asString } from "../../../utils/type-guards.js";
import {
  PgcryptoCreateExtensionSchemaBase,
  PgcryptoCreateExtensionSchema,
  PgcryptoGenRandomUuidSchemaBase,
  PgcryptoGenRandomUuidSchema,
  PgcryptoHashSchema,
  PgcryptoHashSchemaBase,
  PgcryptoHmacSchema,
  PgcryptoHmacSchemaBase,
  PgcryptoEncryptSchema,
  PgcryptoEncryptSchemaBase,
  PgcryptoDecryptSchema,
  PgcryptoDecryptSchemaBase,
  PgcryptoRandomBytesSchema,
  PgcryptoRandomBytesSchemaBase,
  PgcryptoGenSaltSchema,
  PgcryptoGenSaltSchemaBase,
  PgcryptoCryptSchemaBase,
  PgcryptoCryptSchema,
  assertBoundedCryptSaltCost,
  // Output schemas
  PgcryptoCreateExtensionOutputSchema,
  PgcryptoHashOutputSchema,
  PgcryptoHmacOutputSchema,
  PgcryptoEncryptOutputSchema,
  PgcryptoDecryptOutputSchema,
  PgcryptoGenRandomUuidOutputSchema,
  PgcryptoGenRandomBytesOutputSchema,
  PgcryptoGenSaltOutputSchema,
  PgcryptoCryptOutputSchema,
} from "../schemas/index.js";

export function getPgcryptoTools(adapter: PostgresAdapter): ToolDefinition[] {
  return [
    createPgcryptoExtensionTool(adapter),
    createPgcryptoHashTool(adapter),
    createPgcryptoHmacTool(adapter),
    createPgcryptoEncryptTool(adapter),
    createPgcryptoDecryptTool(adapter),
    createPgcryptoGenRandomUuidTool(adapter),
    createPgcryptoGenRandomBytesTool(adapter),
    createPgcryptoGenSaltTool(adapter),
    createPgcryptoCryptTool(adapter),
  ];
}

function createPgcryptoExtensionTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_pgcrypto_create_extension",
    description: "Enable the pgcrypto extension for cryptographic functions.",
    group: "pgcrypto",
    inputSchema: PgcryptoCreateExtensionSchemaBase,
    outputSchema: PgcryptoCreateExtensionOutputSchema,
    annotations: adminIdempotent("Create Pgcrypto Extension"),
    icons: getToolIcons("pgcrypto", adminIdempotent("Create Pgcrypto Extension")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { schema } = PgcryptoCreateExtensionSchema.parse(params);
        if (schema) {
          const quotedSchema = sanitizeIdentifier(schema);
          const checkResult = await adapter.executeQuery(
            `SELECT 1 FROM information_schema.schemata WHERE schema_name = $1`,
            [schema],
          );
          if (checkResult.rows?.length === 0) {
            throw new ValidationError(`Schema "${schema}" does not exist`);
          }
          await adapter.executeQuery(
            `CREATE EXTENSION IF NOT EXISTS pgcrypto SCHEMA ${quotedSchema}`,
          );
        } else {
          await adapter.executeQuery(
            `CREATE EXTENSION IF NOT EXISTS pgcrypto`,
          );
        }
        return { success: true, message: "pgcrypto extension enabled" };
      } catch (error: unknown) {
        return handlePgcryptoError(error, "pg_pgcrypto_create_extension");
      }
    },
  };
}

function createPgcryptoHashTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_pgcrypto_hash",
    description:
      "Hash data using various algorithms (SHA-256, SHA-512, MD5, etc.).",
    group: "pgcrypto",
    inputSchema: PgcryptoHashSchemaBase,
    outputSchema: PgcryptoHashOutputSchema,
    annotations: readOnly("Hash Data"),
    icons: getToolIcons("pgcrypto", readOnly("Hash Data")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { data, algorithm, encoding } = PgcryptoHashSchema.parse(params);
        const enc = encoding ?? "hex";
        const encodeFunc =
          enc === "base64"
            ? "encode(digest($1, $2), 'base64')"
            : "encode(digest($1, $2), 'hex')";
        const result = await adapter.executeQuery(
          `SELECT ${encodeFunc} as hash`,
          [data, algorithm],
        );
        return {
          success: true,
          algorithm,
          encoding: enc,
          hash: asString(result.rows?.[0]?.["hash"]),
          inputLength: data.length,
        };
      } catch (error: unknown) {
        return handlePgcryptoError(error, "pg_pgcrypto_hash");
      }
    },
  };
}

function createPgcryptoHmacTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_pgcrypto_hmac",
    description: "Compute HMAC for data with a secret key.",
    group: "pgcrypto",
    inputSchema: PgcryptoHmacSchemaBase,
    outputSchema: PgcryptoHmacOutputSchema,
    annotations: readOnly("HMAC"),
    icons: getToolIcons("pgcrypto", readOnly("HMAC")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { data, key, algorithm, encoding } =
          PgcryptoHmacSchema.parse(params);
        const enc = encoding ?? "hex";
        const encodeFunc =
          enc === "base64"
            ? "encode(hmac($1, $2, $3), 'base64')"
            : "encode(hmac($1, $2, $3), 'hex')";
        const result = await adapter.executeQuery(
          `SELECT ${encodeFunc} as hmac`,
          [data, key, algorithm],
        );
        return {
          success: true,
          algorithm,
          encoding: enc,
          hmac: asString(result.rows?.[0]?.["hmac"]),
        };
      } catch (error: unknown) {
        return handlePgcryptoError(error, "pg_pgcrypto_hmac");
      }
    },
  };
}

function createPgcryptoEncryptTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_pgcrypto_encrypt",
    description: "Encrypt data using PGP symmetric encryption.",
    group: "pgcrypto",
    inputSchema: PgcryptoEncryptSchemaBase,
    outputSchema: PgcryptoEncryptOutputSchema,
    annotations: readOnly("Encrypt Data"),
    icons: getToolIcons("pgcrypto", readOnly("Encrypt Data")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        // Use transformed schema with alias resolution for validation
        const { data, password, options } = PgcryptoEncryptSchema.parse(params);
        const sql =
          options !== undefined
            ? `SELECT encode(pgp_sym_encrypt($1, $2, $3), 'base64') as encrypted`
            : `SELECT encode(pgp_sym_encrypt($1, $2), 'base64') as encrypted`;
        const queryParams =
          options !== undefined ? [data, password, options] : [data, password];
        const result = await adapter.executeQuery(sql, queryParams);
        return {
          success: true,
          encryptedData: asString(result.rows?.[0]?.["encrypted"]),
          encoding: "base64",
        };
      } catch (error: unknown) {
        return handlePgcryptoError(error, "pg_pgcrypto_encrypt", {
          hasOptions:
            params !== null &&
            typeof params === "object" &&
            "options" in params &&
            params.options !== undefined,
        });
      }
    },
  };
}

function createPgcryptoDecryptTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_pgcrypto_decrypt",
    description: "Decrypt data that was encrypted with pg_pgcrypto_encrypt.",
    group: "pgcrypto",
    inputSchema: PgcryptoDecryptSchemaBase,
    outputSchema: PgcryptoDecryptOutputSchema,
    annotations: readOnly("Decrypt Data"),
    icons: getToolIcons("pgcrypto", readOnly("Decrypt Data")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        // Use transformed schema with alias resolution for validation
        const { data, password } = PgcryptoDecryptSchema.parse(params);
        const result = await adapter.executeQuery(
          `SELECT pgp_sym_decrypt(decode($1, 'base64'), $2) as decrypted`,
          [data, password],
        );
        const decrypted = result.rows?.[0]?.["decrypted"];

        if (decrypted === undefined || decrypted === null) {
          throw new ValidationError(
            "Decryption failed: Wrong key or corrupt data",
          );
        }

        return {
          success: true,
          decrypted: asString(decrypted),
          verified: true,
        };
      } catch (error: unknown) {
        return handlePgcryptoError(error, "pg_pgcrypto_decrypt");
      }
    },
  };
}

function createPgcryptoGenRandomUuidTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_pgcrypto_gen_random_uuid",
    description: "Generate a cryptographically secure UUID v4.",
    group: "pgcrypto",
    inputSchema: PgcryptoGenRandomUuidSchemaBase,
    outputSchema: PgcryptoGenRandomUuidOutputSchema,
    annotations: readOnly("Generate UUID"),
    icons: getToolIcons("pgcrypto", readOnly("Generate UUID")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        // Parse via Zod to enforce count validation (max 100)
        const parsed = PgcryptoGenRandomUuidSchema.parse(params);
        const generateCount = parsed.count ?? 1;
        const result = await adapter.executeQuery(
          `SELECT gen_random_uuid()::text as uuid FROM generate_series(1, $1)`,
          [generateCount],
        );
        const uuids = (result.rows ?? []).map((r) => asString(r["uuid"]));
        // Add convenience 'uuid' property for single UUID requests
        const response: Record<string, unknown> = {
          success: true,
          uuids,
          count: uuids.length,
        };
        if (uuids.length === 1) {
          response["uuid"] = uuids[0];
        }
        return response;
      } catch (error: unknown) {
        return handlePgcryptoError(error, "pg_pgcrypto_gen_random_uuid");
      }
    },
  };
}

function createPgcryptoGenRandomBytesTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_pgcrypto_gen_random_bytes",
    description: "Generate cryptographically secure random bytes.",
    group: "pgcrypto",
    inputSchema: PgcryptoRandomBytesSchemaBase,
    outputSchema: PgcryptoGenRandomBytesOutputSchema,
    annotations: readOnly("Generate Random Bytes"),
    icons: getToolIcons("pgcrypto", readOnly("Generate Random Bytes")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { length, encoding } = PgcryptoRandomBytesSchema.parse(params);
        const enc = encoding ?? "hex";

        const encodeFormat =
          enc === "base64" ? "base64" : enc === "raw" ? "escape" : "hex";
        const result = await adapter.executeQuery(
          `SELECT encode(gen_random_bytes($1), $2) as random_bytes`,
          [length, encodeFormat],
        );

        return {
          success: true,
          randomBytes: asString(result.rows?.[0]?.["random_bytes"]),
          length,
          encoding: enc,
        };
      } catch (error: unknown) {
        return handlePgcryptoError(error, "pg_pgcrypto_gen_random_bytes");
      }
    },
  };
}

function createPgcryptoGenSaltTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_pgcrypto_gen_salt",
    description: "Generate a salt for use with crypt() password hashing.",
    group: "pgcrypto",
    inputSchema: PgcryptoGenSaltSchemaBase,
    outputSchema: PgcryptoGenSaltOutputSchema,
    annotations: readOnly("Generate Salt"),
    icons: getToolIcons("pgcrypto", readOnly("Generate Salt")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { type, iterations } = PgcryptoGenSaltSchema.parse(params);
        const result =
          iterations !== undefined && (type === "bf" || type === "xdes")
            ? await adapter.executeQuery(`SELECT gen_salt($1, $2) as salt`, [
                type,
                iterations,
              ])
            : await adapter.executeQuery(`SELECT gen_salt($1) as salt`, [type]);
        return {
          success: true,
          salt: asString(result.rows?.[0]?.["salt"]),
          type,
        };
      } catch (error: unknown) {
        return handlePgcryptoError(error, "pg_pgcrypto_gen_salt");
      }
    },
  };
}

function createPgcryptoCryptTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_pgcrypto_crypt",
    description: "Hash a password using crypt() with a salt from gen_salt().",
    group: "pgcrypto",
    inputSchema: PgcryptoCryptSchemaBase,
    outputSchema: PgcryptoCryptOutputSchema,
    annotations: readOnly("Crypt Password"),
    icons: getToolIcons("pgcrypto", readOnly("Crypt Password")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { password, salt } = PgcryptoCryptSchema.parse(params);
        if (typeof salt !== "string") {
          throw new ValidationError("Salt is required");
        }
        const costError = assertBoundedCryptSaltCost(salt);
        if (costError !== null) {
          throw new ValidationError(costError);
        }

        const result = await adapter.executeQuery(
          `SELECT crypt($1, $2) as hash`,
          [password, salt],
        );
        const hash = asString(result.rows?.[0]?.["hash"]);
        const algorithm =
          salt.startsWith("$2a$") ||
          salt.startsWith("$2b$") ||
          salt.startsWith("$2y$")
            ? "bcrypt"
            : salt.startsWith("$5$")
              ? "sha256"
              : salt.startsWith("$6$")
                ? "sha512"
                : salt.startsWith("$1$")
                  ? "md5"
                  : salt.startsWith("_")
                    ? "xdes"
                    : salt.length === 2 || /^[./0-9A-Za-z]{2}/.test(salt)
                      ? "des"
                      : "unknown";
        return { success: true, hash, algorithm };
      } catch (error: unknown) {
        return handlePgcryptoError(error, "pg_pgcrypto_crypt");
      }
    },
  };
}

// Map PostgreSQL pgcrypto error messages into structured ValidationError responses
function handlePgcryptoError(
  error: unknown,
  toolName: string,
  context?: { hasOptions?: boolean },
): ErrorResponse {
  if (error !== null && typeof error === "object" && "message" in error) {
    const msg = String(error.message);
    if (
      msg.includes("No such hash algorithm") ||
      msg.includes("Cannot use") ||
      msg.includes("unsupported")
    ) {
      return formatHandlerErrorResponse(
        new ValidationError(
          "Cryptographic error: Unsupported or invalid algorithm",
        ),
        { tool: toolName },
      );
    }
    if (
      msg.includes("does not exist") &&
      (msg.includes("function digest") ||
        msg.includes("function hmac") ||
        msg.includes("function pgp_") ||
        msg.includes("function gen_random_") ||
        msg.includes("function gen_salt") ||
        msg.includes("function crypt"))
    ) {
      return formatHandlerErrorResponse(
        new ValidationError(
          "EXTENSION_MISSING: pgcrypto extension is not installed or available in the search path",
        ),
        { tool: toolName },
      );
    }
    if (msg.includes("invalid symbol") || msg.includes("invalid base64")) {
      return formatHandlerErrorResponse(
        new ValidationError(
          "Decryption failed: Invalid base64 encoding in encrypted data",
        ),
        { tool: toolName },
      );
    }
    if (
      msg.includes("Illegal argument to function") &&
      toolName.includes("encrypt")
    ) {
      const detail = context?.hasOptions
        ? "Encryption failed: Invalid encryption argument or option"
        : "Encryption failed: Password must not be empty";
      return formatHandlerErrorResponse(new ValidationError(detail), {
        tool: toolName,
      });
    }
    if (msg.includes("Wrong key or corrupt data")) {
      return formatHandlerErrorResponse(
        new ValidationError("Decryption failed: Wrong key or corrupt data"),
        { tool: toolName },
      );
    }
  }
  return formatHandlerErrorResponse(error, { tool: toolName });
}
