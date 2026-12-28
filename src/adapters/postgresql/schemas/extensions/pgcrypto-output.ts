/**
 * postgres-mcp - pgcrypto Extension Output Schemas
 *
 * Output validation schemas for pgcrypto tools (re-exported from `./pgcrypto.ts`).
 */

import { z } from "zod";
import { ErrorResponseFields } from "../error-response-fields.js";

/**
 * Output schema for pg_pgcrypto_create_extension
 */
export const PgcryptoCreateExtensionOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether extension was enabled"),
    message: z.string().optional().describe("Status message"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("pgcrypto extension creation result");

/**
 * Output schema for pg_pgcrypto_hash
 */
export const PgcryptoHashOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether hash succeeded"),
    algorithm: z.string().optional().describe("Hash algorithm used"),
    encoding: z.string().optional().describe("Output encoding"),
    hash: z.string().optional().describe("Hash result"),
    inputLength: z.number().optional().describe("Input data length"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Hash result");

/**
 * Output schema for pg_pgcrypto_hmac
 */
export const PgcryptoHmacOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether HMAC succeeded"),
    algorithm: z.string().optional().describe("HMAC algorithm used"),
    encoding: z.string().optional().describe("Output encoding"),
    hmac: z.string().optional().describe("HMAC result"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("HMAC result");

/**
 * Output schema for pg_pgcrypto_encrypt
 */
export const PgcryptoEncryptOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether encryption succeeded"),
    encryptedData: z.string().optional().describe("Encrypted data"),
    encoding: z.string().optional().describe("Output encoding"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Encryption result");

/**
 * Output schema for pg_pgcrypto_decrypt
 */
export const PgcryptoDecryptOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether decryption succeeded"),
    decrypted: z.string().optional().describe("Decrypted data"),
    verified: z.boolean().optional().describe("Whether decryption verified"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Decryption result");

/**
 * Output schema for pg_pgcrypto_gen_random_uuid
 */
export const PgcryptoGenRandomUuidOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether generation succeeded"),
    uuids: z.array(z.string()).optional().describe("Generated UUIDs"),
    count: z.number().optional().describe("Number of UUIDs generated"),
    uuid: z.string().optional().describe("First UUID (for single requests)"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("UUID generation result");

/**
 * Output schema for pg_pgcrypto_gen_random_bytes
 */
export const PgcryptoGenRandomBytesOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether generation succeeded"),
    randomBytes: z.string().optional().describe("Random bytes"),
    length: z.number().optional().describe("Number of bytes"),
    encoding: z.string().optional().describe("Output encoding"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Random bytes generation result");

/**
 * Output schema for pg_pgcrypto_gen_salt
 */
export const PgcryptoGenSaltOutputSchema = z
  .object({
    success: z
      .boolean()
      .optional()
      .describe("Whether salt generation succeeded"),
    salt: z.string().optional().describe("Generated salt"),
    type: z.string().optional().describe("Salt type"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Salt generation result");

/**
 * Output schema for pg_pgcrypto_crypt
 */
export const PgcryptoCryptOutputSchema = z
  .object({
    success: z
      .boolean()
      .optional()
      .describe("Whether password hashing succeeded"),
    hash: z.string().optional().describe("Password hash"),
    algorithm: z.string().optional().describe("Detected algorithm"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Password crypt result");
