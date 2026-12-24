/**
 * pgBackRest Lifecycle & Guarded PITR Restore Tools (`pgbackrest` group)
 *
 * 5 tools: backup, expire, stanza_create, stanza_upgrade, restore (admin scope,
 * readonly-blocked; live restore additionally gated by --allow-pgbackrest-restore,
 * confirm: true, and ALLOWED_IO_ROOTS path containment).
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import {
  AuthorizationError,
  QueryError,
  ValidationError,
} from "../../../../types/index.js";
import {
  admin,
  adminIdempotent,
  destructive,
} from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import { assertSafeIoPath } from "../../../../utils/security-utils.js";
import { assertWriteAllowedInContext } from "../../../../codemode/readonly-context.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  PgBackRestStanzaSchemaBase,
  PgBackRestStanzaSchema,
  PgBackRestBackupSchemaBase,
  PgBackRestBackupSchema,
  PgBackRestExpireSchemaBase,
  PgBackRestExpireSchema,
  PgBackRestRestoreSchemaBase,
  PgBackRestRestoreSchema,
  PgBackRestCommandOutputSchema,
} from "../../schemas/index.js";
import {
  getPgBackRestConfigOrThrow,
  resolveStanzaOrThrow,
  runPgBackRest,
} from "./exec.js";

const PITR_TIME_RE =
  /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)?$/;
const PITR_XID_RE = /^[1-9]\d{0,9}$/;
const PITR_LSN_RE = /^[0-9A-Fa-f]{1,8}\/[0-9A-Fa-f]{1,8}$/;
const PITR_NAME_RE = /^[a-zA-Z0-9_.-]{1,63}$/;
const PITR_PATTERNS: Record<string, RegExp> = {
  time: PITR_TIME_RE,
  xid: PITR_XID_RE,
  lsn: PITR_LSN_RE,
  name: PITR_NAME_RE,
};

function fenceCliOutput(
  raw: string,
  maxLen: number,
  nonce: string,
): string {
  const clean = sanitizeLogText(raw.trim());
  return clean === "" ? "" : fenceUntrustedContent(clean, maxLen, nonce);
}

function assertZeroExit(
  res: { stdout: string; stderr: string; exitCode: number },
  action: string,
): void {
  if (res.exitCode !== 0) {
    const detail = sanitizeLogText((res.stderr || res.stdout).trim()).slice(0, 512);
    throw new QueryError(
      `pgBackRest ${action} exited with code ${String(res.exitCode)}${detail ? `: ${detail}` : ""}`,
    );
  }
}

function validatePitrTarget(
  targetType: string | undefined,
  target: string | undefined,
): void {
  if (targetType === undefined || targetType === "default" || targetType === "immediate") {
    if (target !== undefined) {
      throw new ValidationError(
        `PITR 'target' is not permitted when targetType is '${targetType ?? "default"}'. Specify targetType: time, xid, lsn, or name.`,
      );
    }
    return;
  }
  if (!target) {
    throw new ValidationError(
      `PITR targetType '${targetType}' requires a non-empty 'target' value.`,
    );
  }
  const re = PITR_PATTERNS[targetType];
  if (re && !re.test(target)) {
    throw new ValidationError(
      `Invalid PITR target '${sanitizeLogText(target)}' for targetType '${targetType}'.`,
    );
  }
}

export function createPgBackRestBackupTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = admin("pgBackRest Backup");
  return {
    name: "pg_backrest_backup",
    description:
      "Execute a pgBackRest physical backup (full, diff, or incr) for the configured stanza.",
    group: "pgbackrest",
    inputSchema: PgBackRestBackupSchemaBase,
    outputSchema: PgBackRestCommandOutputSchema,
    requiredScopes: ["admin"],
    annotations,
    icons: getToolIcons("pgbackrest", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        assertWriteAllowedInContext("pg_backrest_backup");
        const cfg = getPgBackRestConfigOrThrow(adapter);
        const parsed = PgBackRestBackupSchema.parse(params);
        const stanza = resolveStanzaOrThrow(cfg, parsed.stanza);
        const backupType = parsed.type ?? "incr";
        const res = await runPgBackRest(adapter, [
          `--stanza=${stanza}`,
          `--type=${backupType}`,
          "backup",
        ]);
        assertZeroExit(res, "backup");
        const nonce = createResponseFenceNonce();
        return {
          success: true,
          stanza,
          command: `backup --type=${backupType}`,
          stdout: fenceCliOutput(res.stdout, 4096, nonce),
          stderr: fenceCliOutput(res.stderr, 1024, nonce),
          message: `pgBackRest ${backupType} backup completed for stanza '${stanza}'.`,
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_backrest_backup" });
      }
    },
  };
}

export function createPgBackRestExpireTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = destructive("pgBackRest Expire Backups");
  return {
    name: "pg_backrest_expire",
    description:
      "Expire old backups and WAL archives according to pgBackRest retention policies (supports dryRun).",
    group: "pgbackrest",
    inputSchema: PgBackRestExpireSchemaBase,
    outputSchema: PgBackRestCommandOutputSchema,
    requiredScopes: ["admin"],
    annotations,
    icons: getToolIcons("pgbackrest", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        assertWriteAllowedInContext("pg_backrest_expire");
        const cfg = getPgBackRestConfigOrThrow(adapter);
        const parsed = PgBackRestExpireSchema.parse(params);
        const stanza = resolveStanzaOrThrow(cfg, parsed.stanza);
        const args = [`--stanza=${stanza}`, "expire"];
        if (parsed.dryRun === true) args.push("--dry-run");
        const res = await runPgBackRest(adapter, args);
        assertZeroExit(res, "expire");
        const nonce = createResponseFenceNonce();
        return {
          success: true,
          stanza,
          command: "expire",
          dryRun: parsed.dryRun === true,
          stdout: fenceCliOutput(res.stdout, 4096, nonce),
          stderr: fenceCliOutput(res.stderr, 1024, nonce),
          message:
            parsed.dryRun === true
              ? `pgBackRest expire dry-run completed for stanza '${stanza}'.`
              : `pgBackRest expire completed for stanza '${stanza}'.`,
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_backrest_expire" });
      }
    },
  };
}

export function createPgBackRestStanzaCreateTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = adminIdempotent("pgBackRest Stanza Create");
  return {
    name: "pg_backrest_stanza_create",
    description: "Initialize pgBackRest stanza metadata in the backup repository (stanza-create).",
    group: "pgbackrest",
    inputSchema: PgBackRestStanzaSchemaBase,
    outputSchema: PgBackRestCommandOutputSchema,
    requiredScopes: ["admin"],
    annotations,
    icons: getToolIcons("pgbackrest", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        assertWriteAllowedInContext("pg_backrest_stanza_create");
        const cfg = getPgBackRestConfigOrThrow(adapter);
        const parsed = PgBackRestStanzaSchema.parse(params);
        const stanza = resolveStanzaOrThrow(cfg, parsed.stanza);
        const res = await runPgBackRest(adapter, [
          `--stanza=${stanza}`,
          "stanza-create",
        ]);
        assertZeroExit(res, "stanza-create");
        return {
          success: true,
          stanza,
          command: "stanza-create",
          stdout: fenceCliOutput(res.stdout, 4096, createResponseFenceNonce()),
          message: `pgBackRest stanza '${stanza}' created.`,
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, {
          tool: "pg_backrest_stanza_create",
        });
      }
    },
  };
}

export function createPgBackRestStanzaUpgradeTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = adminIdempotent("pgBackRest Stanza Upgrade");
  return {
    name: "pg_backrest_stanza_upgrade",
    description:
      "Upgrade pgBackRest stanza metadata after a PostgreSQL major version upgrade (stanza-upgrade).",
    group: "pgbackrest",
    inputSchema: PgBackRestStanzaSchemaBase,
    outputSchema: PgBackRestCommandOutputSchema,
    requiredScopes: ["admin"],
    annotations,
    icons: getToolIcons("pgbackrest", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        assertWriteAllowedInContext("pg_backrest_stanza_upgrade");
        const cfg = getPgBackRestConfigOrThrow(adapter);
        const parsed = PgBackRestStanzaSchema.parse(params);
        const stanza = resolveStanzaOrThrow(cfg, parsed.stanza);
        const res = await runPgBackRest(adapter, [
          `--stanza=${stanza}`,
          "stanza-upgrade",
        ]);
        assertZeroExit(res, "stanza-upgrade");
        return {
          success: true,
          stanza,
          command: "stanza-upgrade",
          stdout: fenceCliOutput(res.stdout, 4096, createResponseFenceNonce()),
          message: `pgBackRest stanza '${stanza}' upgraded.`,
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, {
          tool: "pg_backrest_stanza_upgrade",
        });
      }
    },
  };
}

function buildRestoreBaseArgs(
  stanza: string,
  parsed: ReturnType<typeof PgBackRestRestoreSchema.parse>,
): string[] {
  const args = [`--stanza=${stanza}`];
  if (parsed.set !== undefined) args.push(`--set=${parsed.set}`);
  if (parsed.targetType !== undefined && parsed.targetType !== "default") {
    args.push(`--type=${parsed.targetType}`);
  }
  if (
    parsed.target !== undefined &&
    parsed.targetType !== undefined &&
    parsed.targetType !== "default" &&
    parsed.targetType !== "immediate"
  ) {
    args.push(`--target=${parsed.target}`);
  }
  if (parsed.targetAction !== undefined) {
    args.push(`--target-action=${parsed.targetAction}`);
  }
  if (parsed.delta === true) args.push("--delta");
  return args;
}

export function createPgBackRestRestoreTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = destructive("pgBackRest Guarded PITR Restore");
  return {
    name: "pg_backrest_restore",
    description:
      "Plan (default dryRun: true) or execute a guarded pgBackRest PITR restore. Live execution (dryRun: false) requires --allow-pgbackrest-restore, confirm: true, and an ALLOWED_IO_ROOTS-validated targetPath.",
    group: "pgbackrest",
    inputSchema: PgBackRestRestoreSchemaBase,
    outputSchema: PgBackRestCommandOutputSchema,
    requiredScopes: ["admin"],
    annotations,
    icons: getToolIcons("pgbackrest", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        assertWriteAllowedInContext("pg_backrest_restore");
        const cfg = getPgBackRestConfigOrThrow(adapter);
        const parsed = PgBackRestRestoreSchema.parse(params);
        const stanza = resolveStanzaOrThrow(cfg, parsed.stanza);
        validatePitrTarget(parsed.targetType, parsed.target);

        const args = buildRestoreBaseArgs(stanza, parsed);
        if (parsed.dryRun !== false) {
          if (parsed.targetPath !== undefined) {
            args.push(`--pg1-path=${sanitizeLogText(parsed.targetPath)}`);
          }
          args.push("restore");
          return {
            success: true,
            stanza,
            command: "restore",
            dryRun: true,
            plannedArgs: args,
            message:
              "Dry-run PITR restore plan generated (no files modified). Ensure PostgreSQL is stopped before running live restore with --allow-pgbackrest-restore, confirm: true, and a sandboxed targetPath.",
          };
        }

        // [BOUNDARY]: Triple-gated live PITR restore
        if (!cfg.allowRestore) {
          throw new AuthorizationError(
            "Live pg_backrest_restore is disabled by default. Restart server with --allow-pgbackrest-restore (ALLOW_PGBACKREST_RESTORE=true) to permit live restore.",
          );
        }
        if (parsed.confirm !== true) {
          throw new ValidationError(
            "Live pg_backrest_restore (dryRun: false) requires explicit confirm: true.",
          );
        }
        if (!parsed.targetPath) {
          throw new ValidationError(
            "Live pg_backrest_restore requires an explicit targetPath (--pg1-path) within ALLOWED_IO_ROOTS.",
          );
        }
        const safeTargetPath = assertSafeIoPath(
          parsed.targetPath,
          adapter.getAllowedIoRoots() ?? [],
          { allowDirectory: true },
        );
        args.push(`--pg1-path=${safeTargetPath}`, "restore");
        const res = await runPgBackRest(adapter, args);
        assertZeroExit(res, "restore");
        const nonce = createResponseFenceNonce();
        return {
          success: true,
          stanza,
          command: "restore",
          dryRun: false,
          plannedArgs: args,
          stdout: fenceCliOutput(res.stdout, 4096, nonce),
          stderr: fenceCliOutput(res.stderr, 1024, nonce),
          message: `pgBackRest restore completed into '${safeTargetPath}' for stanza '${stanza}'.`,
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_backrest_restore" });
      }
    },
  };
}
