/**
 * postgres-mcp - pgcrypto Extension Schemas
 *
 * Input validation schemas for pgcrypto tools (output schemas re-exported from `./pgcrypto-output.ts`).
 */

import { z } from "zod";
import { coerceStrictNumber } from "../../../../utils/query-helpers.js";
import { normalizeOptionalParams } from "./shared.js";
import {
  MAX_BF_ITERATIONS,
  MAX_XDES_ITERATIONS,
  MAX_SHA_CRYPT_ROUNDS,
  MAX_PGP_S2K_COUNT,
  assertBoundedCryptSaltCost,
  assertSafePgpEncryptOptions,
} from "./pgcrypto-bounds.js";

export {
  MAX_BF_ITERATIONS,
  MAX_XDES_ITERATIONS,
  MAX_SHA_CRYPT_ROUNDS,
  MAX_PGP_S2K_COUNT,
  assertBoundedCryptSaltCost,
  assertSafePgpEncryptOptions,
};

// Input Schemas

/**
 * Base schema for MCP visibility — shows all parameters with relaxed validation.
 */
export const PgcryptoCreateExtensionSchemaBase = z.object({
  schema: z
    .string()
    .optional()
    .describe("Schema to install extension in (default: public)"),
});

/**
 * Schema for creating the pgcrypto extension.
 */
export const PgcryptoCreateExtensionSchema = z.preprocess(
  normalizeOptionalParams,
  z.object({
    schema: z
      .string()
      .optional()
      .describe("Schema to install extension in (default: public)"),
  }),
);

/**
 * Base schema for MCP visibility — shows all parameters with relaxed validation.
 * Valid algorithm values described in text for MCP clients.
 */
export const PgcryptoHashSchemaBase = z.object({
  data: z.string().optional().describe("Data to hash"),
  algorithm: z
    .string()
    .optional()
    .describe("Hash algorithm (md5, sha1, sha224, sha256, sha384, sha512)"),
  encoding: z.string().optional().describe("Output encoding (default: hex)"),
});

/**
 * Schema for hashing data with digest().
 */
export const PgcryptoHashSchema = z.object({
  data: z.string().describe("Data to hash"),
  algorithm: z
    .enum(["md5", "sha1", "sha224", "sha256", "sha384", "sha512"])
    .describe("Hash algorithm"),
  encoding: z
    .enum(["hex", "base64"])
    .optional()
    .describe("Output encoding (default: hex)"),
});

/**
 * Base schema for MCP visibility — shows all parameters with relaxed validation.
 */
export const PgcryptoHmacSchemaBase = z.object({
  data: z.string().optional().describe("Data to authenticate"),
  key: z.string().optional().describe("Secret key for HMAC"),
  algorithm: z
    .string()
    .optional()
    .describe("Hash algorithm (md5, sha1, sha224, sha256, sha384, sha512)"),
  encoding: z.string().optional().describe("Output encoding (default: hex)"),
});

/**
 * Schema for HMAC authentication.
 */
export const PgcryptoHmacSchema = z.object({
  data: z.string().describe("Data to authenticate"),
  key: z.string().describe("Secret key for HMAC"),
  algorithm: z
    .enum(["md5", "sha1", "sha224", "sha256", "sha384", "sha512"])
    .describe("Hash algorithm"),
  encoding: z
    .enum(["hex", "base64"])
    .optional()
    .describe("Output encoding (default: hex)"),
});

/**
 * Schema for PGP symmetric encryption.
 * Accepts 'key' as alias for 'password'.
 *
 * Uses base schema for MCP exposure and transform schema for validation.
 */
export const PgcryptoEncryptSchemaBase = z.object({
  data: z.string().optional().describe("Data to encrypt"),
  password: z.string().optional().describe("Encryption password"),
  key: z.string().optional().describe("Alias for password"),
  options: z
    .string()
    .optional()
    .describe('PGP options (e.g., "compress-algo=1, cipher-algo=aes256")'),
});

export const PgcryptoEncryptSchema = PgcryptoEncryptSchemaBase.transform(
  (data) => {
    const resolvedPassword = data.password ?? data.key;
    return {
      ...data,
      password: resolvedPassword,
    };
  },
)
  .refine((data) => data.data !== undefined, {
    error: "data is required",
  })
  .refine((data) => data.password !== undefined, {
    error: "password (or key alias) is required",
  })
  .superRefine((data, ctx) => {
    if (data.options === undefined) return;
    const err = assertSafePgpEncryptOptions(data.options);
    if (err !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["options"],
        message: err,
      });
    }
  });

/**
 * Schema for PGP symmetric decryption.
 * Accepts 'encryptedData' as alias for 'data', 'key' as alias for 'password'.
 *
 * Uses base schema for MCP exposure and transform schema for validation.
 */
export const PgcryptoDecryptSchemaBase = z.object({
  data: z.string().optional().describe("Encrypted data (base64 from encrypt)"),
  encryptedData: z.string().optional().describe("Alias for data"),
  password: z.string().optional().describe("Decryption password"),
  key: z.string().optional().describe("Alias for password"),
});

export const PgcryptoDecryptSchema = PgcryptoDecryptSchemaBase.transform(
  (payload) => {
    const resolvedData = payload.data ?? payload.encryptedData;
    const resolvedPassword = payload.password ?? payload.key;
    return {
      data: resolvedData,
      password: resolvedPassword,
    };
  },
)
  .refine((payload) => payload.data !== undefined, {
    error: "data (or encryptedData alias) is required",
  })
  .refine((payload) => payload.password !== undefined, {
    error: "password (or key alias) is required",
  });

/**
 * Base schema for MCP visibility (count parameter exposed to clients, relaxed)
 */
export const PgcryptoGenRandomUuidSchemaBase = z.object({
  count: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Number of UUIDs to generate (default: 1, max: 100)"),
});

/**
 * Schema for UUID generation with count parameter.
 */
export const PgcryptoGenRandomUuidSchema = z
  .object({
    count: z
      .preprocess(
        coerceStrictNumber,
        z
          .number()
          .int({ error: "Number of UUIDs must be an integer" })
          .min(1, { error: "Number of UUIDs must be between 1 and 100" })
          .max(100, { error: "Number of UUIDs must be between 1 and 100" })
          .refine(Number.isSafeInteger, {
            error: "Number of UUIDs must be a safe integer between 1 and 100",
          })
          .optional(),
      )
      .describe("Number of UUIDs to generate (default: 1, max: 100)"),
  })
  .default({});

/**
 * Base schema for MCP visibility — shows all parameters with relaxed validation.
 */
export const PgcryptoRandomBytesSchemaBase = z.object({
  length: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Number of random bytes to generate (1-1024)"),
  encoding: z.string().optional().describe("Output encoding (default: hex)"),
});

/**
 * Schema for generating random bytes.
 */
export const PgcryptoRandomBytesSchema = z
  .object({
    length: z
      .preprocess(
        coerceStrictNumber,
        z
          .number()
          .int({ error: "Number of random bytes must be an integer" })
          .min(1, { error: "Number of random bytes must be between 1 and 1024" })
          .max(1024, {
            error: "Number of random bytes must be between 1 and 1024",
          })
          .refine(Number.isSafeInteger, {
            error:
              "Number of random bytes must be a safe integer between 1 and 1024",
          })
          .optional(),
      )
      .describe("Number of random bytes to generate (1-1024)"),
    encoding: z
      .enum(["hex", "base64", "raw"])
      .optional()
      .describe("Output encoding (default: hex)"),
  })
  .refine((data) => data.length !== undefined, {
    error: "length is required",
    path: ["length"],
  });

/**
 * Base schema for MCP visibility — shows all parameters with relaxed validation.
 */
export const PgcryptoGenSaltSchemaBase = z.object({
  type: z
    .string()
    .optional()
    .describe("Salt type: bf (bcrypt, recommended), md5, xdes, or des"),
  iterations: z
    .union([z.number(), z.string()])
    .optional()
    .describe(
      `Iteration count (for bf: 4-${String(MAX_BF_ITERATIONS)}, for xdes: odd 1-${String(MAX_XDES_ITERATIONS)})`,
    ),
});

/**
 * Schema for generating password salt.
 */
export const PgcryptoGenSaltSchema = z
  .object({
    type: z
      .enum(["bf", "md5", "xdes", "des"])
      .describe("Salt type: bf (bcrypt, recommended), md5, xdes, or des"),
    iterations: z
      .preprocess(
        coerceStrictNumber,
        z
          .number()
          .int({ error: "iterations must be an integer" })
          .min(1, {
            error: `iterations must be between 1 and ${String(MAX_XDES_ITERATIONS)}`,
          })
          .max(MAX_XDES_ITERATIONS, {
            error: `iterations must be between 1 and ${String(MAX_XDES_ITERATIONS)}`,
          })
          .refine(Number.isSafeInteger, {
            error: `iterations must be a safe integer between 1 and ${String(MAX_XDES_ITERATIONS)}`,
          })
          .optional(),
      )
      .describe(
        `Iteration count (for bf: 4-${String(MAX_BF_ITERATIONS)}, for xdes: odd 1-${String(MAX_XDES_ITERATIONS)})`,
      ),
  })
  .superRefine((data, ctx) => {
    if (data.iterations === undefined) return;
    if (
      data.type === "bf" &&
      (data.iterations < 4 || data.iterations > MAX_BF_ITERATIONS)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["iterations"],
        message: `Blowfish (bf) iterations must be between 4 and ${String(MAX_BF_ITERATIONS)}`,
      });
    } else if (data.type === "xdes" && data.iterations % 2 === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["iterations"],
        message: `Extended DES (xdes) iterations must be an odd integer between 1 and ${String(MAX_XDES_ITERATIONS)}`,
      });
    } else if (data.type === "md5" || data.type === "des") {
      ctx.addIssue({
        code: "custom",
        path: ["iterations"],
        message: `iterations is not supported for salt type "${data.type}" (supported only for "bf" and "xdes")`,
      });
    }
  });

/**
 * Base schema for MCP visibility — shows all parameters with relaxed validation.
 */
export const PgcryptoCryptSchemaBase = z.object({
  password: z.string().optional().describe("Password to hash or verify"),
  data: z.string().optional().describe("Alias for password"),
  salt: z
    .string()
    .optional()
    .describe("Salt from gen_salt() or stored hash for verification"),
});

/**
 * Schema for password hashing with crypt().
 */
export const PgcryptoCryptSchema = PgcryptoCryptSchemaBase.transform(
  (payload) => {
    return {
      password: payload.password ?? payload.data,
      salt: payload.salt,
    };
  },
)
  .refine((data) => data.password !== undefined, {
    error: "password (or data alias) is required",
  })
  .refine((data) => data.salt !== undefined, {
    error: "salt is required",
  })
  .superRefine((data, ctx) => {
    if (data.salt !== undefined) {
      const costError = assertBoundedCryptSaltCost(data.salt);
      if (costError !== null) {
        ctx.addIssue({
          code: "custom",
          message: costError,
          path: ["salt"],
        });
      }
    }
  });

export * from "./pgcrypto-output.js";
