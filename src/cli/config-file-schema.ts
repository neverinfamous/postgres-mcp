/**
 * postgres-mcp — YAML/JSON Configuration File Schema & Env Override Map
 *
 * Kept separate from `config-file.ts` and dynamically loaded via `config-file.js`
 * so `zod` stays out of fast `--help`/`--version`/`info` startup paths.
 */

import { z } from "zod";
import type { CliAuditOptions } from "./audit-options.js";
import type { CliEcosystemOptions } from "./ecosystem-options.js";
import { TRUST_PROXY_HOPS_BOUNDS } from "./option-parsers.js";

const LOG_LEVEL_SCHEMA = z.enum([
  "debug",
  "info",
  "notice",
  "warning",
  "error",
  "critical",
  "alert",
  "emergency",
]);

// [INVARIANT]: Preserve raw string (no .trim()) so downstream getInvalidRawCliPathReason rejects oversized paths and leading/trailing C0/DEL/C1/BiDi control characters (including \u2028/\u2029).
const rawNonEmptyPathSchema = z
  .string()
  .refine((v) => v.trim().length > 0, "Expected non-empty string");

export const ConfigFileSchema = z
  .object({
    postgres: z.string().trim().min(1).optional(),
    host: z.string().trim().min(1).optional(),
    pgPort: z.number().int().min(1).max(65535).optional(),
    user: z.string().trim().min(1).optional(),
    password: z.string().optional(),
    database: z.string().trim().min(1).optional(),
    ssl: z.boolean().optional(),
    poolMax: z.number().int().min(1).max(1000).optional(),
    transport: z.enum(["stdio", "http"]).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    serverHost: z.string().trim().min(1).optional(),
    toolFilter: z.string().trim().min(1).optional(),
    logLevel: LOG_LEVEL_SCHEMA.optional(),
    opentelemetry: z.boolean().optional(),
    metricsExport: z.union([z.boolean(), z.literal("prometheus")]).optional(),
    metricsPort: z.number().int().min(1).max(65535).optional(),
    allowedHosts: z
      .union([z.string().trim().min(1), z.array(z.string().trim().min(1)).min(1)])
      .optional(),
    allowedIoRoots: z
      .union([rawNonEmptyPathSchema, z.array(rawNonEmptyPathSchema).min(1)])
      .optional(),
    allowUnauthenticatedNetwork: z.boolean().optional(),
    allowCopyProgram: z.boolean().optional(),
    authToken: z.string().trim().min(1).optional(),
    stateless: z.boolean().optional(),
    enableHsts: z.boolean().optional(),
    trustProxy: z.boolean().optional(),
    trustProxyHops: z
      .number()
      .int()
      .min(TRUST_PROXY_HOPS_BOUNDS.min)
      .max(TRUST_PROXY_HOPS_BOUNDS.max)
      .optional(),
    oauthEnabled: z.boolean().optional(),
    oauthIssuer: z.string().trim().min(1).optional(),
    oauthAudience: z.string().trim().min(1).optional(),
    oauthJwksUri: z.string().trim().min(1).optional(),
    // [INVARIANT]: Preserve raw string (no .trim()) so validateOAuthResourceUri rejects leading/trailing CTLs and Unicode whitespace.
    oauthResourceUri: z
      .string()
      .refine((v) => v.trim().length > 0, "Expected non-empty string")
      .optional(),
    oauthClockTolerance: z.number().int().min(0).max(3600).optional(),
    auditLog: rawNonEmptyPathSchema.optional(),
    auditReadPath: rawNonEmptyPathSchema.optional(),
    auditRedact: z.boolean().optional(),
    auditReads: z.boolean().optional(),
    auditLogMaxSize: z.number().int().min(1).max(1_073_741_824).optional(),
    auditBackup: z.boolean().optional(),
    auditBackupData: z.boolean().optional(),
    auditBackupMaxAge: z.number().int().min(1).max(3650).optional(),
    auditBackupMaxCount: z.number().int().min(1).max(100_000).optional(),
    auditBackupMaxDataSize: z.number().int().min(1).max(1_073_741_824).optional(),
    pgbouncer: z.string().trim().min(1).optional(),
    pgbouncerHost: z.string().trim().min(1).optional(),
    pgbouncerPort: z.number().int().min(1).max(65535).optional(),
    pgbouncerUser: z.string().trim().min(1).optional(),
    pgbouncerPassword: z.string().optional(),
    pgbouncerDatabase: z.string().trim().min(1).optional(),
    pgbouncerSsl: z.boolean().optional(),
    pgbouncerTimeout: z.number().int().min(1000).max(60000).optional(),
    patroniUrl: z.string().trim().min(1).optional(),
    patroniUrls: z
      .union([z.string().trim().min(1), z.array(z.string().trim().min(1)).min(1)])
      .optional(),
    patroniAuthToken: z.string().trim().min(1).optional(),
    patroniUsername: z.string().trim().min(1).optional(),
    patroniPassword: z.string().optional(),
    patroniTlsCa: rawNonEmptyPathSchema.optional(),
    patroniTlsCert: rawNonEmptyPathSchema.optional(),
    patroniTlsKey: rawNonEmptyPathSchema.optional(),
    patroniAllowHttp: z.boolean().optional(),
    patroniAllowPrivateIps: z.boolean().optional(),
    patroniTimeout: z.number().int().min(1000).max(60000).optional(),
    pgbackrestPath: rawNonEmptyPathSchema.optional(),
    pgbackrestConfig: rawNonEmptyPathSchema.optional(),
    pgbackrestStanza: z.string().trim().min(1).optional(),
    pgbackrestRepoPath: rawNonEmptyPathSchema.optional(),
    pgbackrestDockerContainer: z.string().trim().min(1).optional(),
    // [INVARIANT]: Preserve raw string (no .trim()) so buildPgBackRestConfig rejects leading/trailing whitespace consistently with CLI/env inputs.
    pgbackrestDockerUser: z
      .string()
      .refine((v) => v.trim().length > 0, "Expected non-empty string")
      .optional(),
    pgbackrestTimeout: z.number().int().min(1000).max(600000).optional(),
    allowPgbackrestRestore: z.boolean().optional(),
  })
  .strict();

export type ValidatedConfigFile = z.infer<typeof ConfigFileSchema>;
export const CONFIG_FILE_KEYS = ConfigFileSchema.keyof().options;

export interface MergeableCliOptions
  extends CliAuditOptions, CliEcosystemOptions {
  config?: string;
  dumpConfig?: boolean;
  postgres?: string;
  host?: string;
  pgPort?: number;
  user?: string;
  password?: string;
  database?: string;
  ssl?: boolean;
  poolMax?: number;
  toolFilter?: string;
  logLevel?: z.infer<typeof LOG_LEVEL_SCHEMA>;
  transport?: "stdio" | "http";
  port?: number;
  serverHost?: string;
  authToken?: string;
  stateless?: boolean;
  enableHsts?: boolean;
  opentelemetry?: boolean;
  metricsExport?: boolean | string;
  metricsPort?: number;
  oauthEnabled?: boolean;
  oauthIssuer?: string;
  oauthAudience?: string;
  oauthJwksUri?: string;
  oauthResourceUri?: string;
  oauthClockTolerance?: number;
  trustProxy?: boolean;
  trustProxyHops?: number;
  allowedHosts?: string;
  allowedIoRoots?: string;
  allowUnauthenticatedNetwork?: boolean;
  allowCopyProgram?: boolean;
}

export const OPTION_ENV_OVERRIDES: Readonly<
  Partial<Record<keyof ValidatedConfigFile, readonly string[]>>
> = {
  postgres: ["POSTGRES_URL"],
  host: ["PGHOST", "POSTGRES_HOST"],
  pgPort: ["PGPORT", "POSTGRES_PORT"],
  user: ["PGUSER", "POSTGRES_USER"],
  password: ["PGPASSWORD", "POSTGRES_PASSWORD"],
  database: ["PGDATABASE", "POSTGRES_DATABASE"],
  transport: ["MCP_TRANSPORT"],
  port: ["PORT"],
  serverHost: ["MCP_HOST", "HOST"],
  toolFilter: ["POSTGRES_TOOL_FILTER", "MCP_TOOL_FILTER"],
  logLevel: ["LOG_LEVEL"],
  opentelemetry: ["MCP_OPENTELEMETRY"],
  metricsExport: ["MCP_METRICS_EXPORT"],
  metricsPort: ["MCP_METRICS_PORT"],
  allowedHosts: ["MCP_ALLOWED_HOSTS", "ALLOWED_HOSTS"],
  allowedIoRoots: ["ALLOWED_IO_ROOTS"],
  allowUnauthenticatedNetwork: ["MCP_ALLOW_UNAUTHENTICATED_NETWORK"],
  allowCopyProgram: ["ALLOW_COPY_PROGRAM"],
  authToken: ["MCP_AUTH_TOKEN"],
  enableHsts: ["MCP_ENABLE_HSTS"],
  trustProxy: ["TRUST_PROXY"],
  trustProxyHops: ["TRUST_PROXY_HOPS"],
  oauthEnabled: ["OAUTH_ENABLED"],
  oauthIssuer: ["OAUTH_ISSUER"],
  oauthAudience: ["OAUTH_AUDIENCE"],
  oauthJwksUri: ["OAUTH_JWKS_URI"],
  oauthResourceUri: ["OAUTH_RESOURCE_URI"],
  oauthClockTolerance: ["OAUTH_CLOCK_TOLERANCE"],
  auditLog: ["AUDIT_LOG_PATH"],
  auditReadPath: ["AUDIT_READ_PATH"],
  auditRedact: ["AUDIT_REDACT"],
  auditReads: ["AUDIT_READS"],
  auditLogMaxSize: ["AUDIT_LOG_MAX_SIZE"],
  auditBackup: ["AUDIT_BACKUP"],
  auditBackupData: ["AUDIT_BACKUP_DATA"],
  auditBackupMaxAge: ["AUDIT_BACKUP_MAX_AGE"],
  auditBackupMaxCount: ["AUDIT_BACKUP_MAX_COUNT"],
  auditBackupMaxDataSize: ["AUDIT_BACKUP_MAX_DATA_SIZE"],
  pgbouncer: ["PGBOUNCER_URL"],
  pgbouncerHost: ["PGBOUNCER_HOST"],
  pgbouncerPort: ["PGBOUNCER_PORT"],
  pgbouncerUser: ["PGBOUNCER_USER"],
  pgbouncerPassword: ["PGBOUNCER_PASSWORD"],
  pgbouncerDatabase: ["PGBOUNCER_DATABASE"],
  pgbouncerSsl: ["PGBOUNCER_SSL"],
  pgbouncerTimeout: ["PGBOUNCER_TIMEOUT_MS"],
  patroniUrl: ["PATRONI_URL", "PATRONI_URLS"],
  patroniUrls: ["PATRONI_URLS", "PATRONI_URL"],
  patroniAuthToken: ["PATRONI_AUTH_TOKEN"],
  patroniUsername: ["PATRONI_USERNAME"],
  patroniPassword: ["PATRONI_PASSWORD"],
  patroniTlsCa: ["PATRONI_TLS_CA_FILE"],
  patroniTlsCert: ["PATRONI_TLS_CERT_FILE"],
  patroniTlsKey: ["PATRONI_TLS_KEY_FILE"],
  patroniAllowHttp: ["PATRONI_ALLOW_HTTP"],
  patroniAllowPrivateIps: ["PATRONI_ALLOW_PRIVATE_IPS"],
  patroniTimeout: ["PATRONI_TIMEOUT_MS"],
  pgbackrestPath: ["PGBACKREST_PATH"],
  pgbackrestConfig: ["PGBACKREST_CONFIG"],
  pgbackrestStanza: ["PGBACKREST_STANZA"],
  pgbackrestRepoPath: ["PGBACKREST_REPO_PATH"],
  pgbackrestDockerContainer: ["PGBACKREST_DOCKER_CONTAINER"],
  pgbackrestDockerUser: ["PGBACKREST_DOCKER_USER"],
  pgbackrestTimeout: ["PGBACKREST_TIMEOUT_MS"],
  allowPgbackrestRestore: ["ALLOW_PGBACKREST_RESTORE"],
};
