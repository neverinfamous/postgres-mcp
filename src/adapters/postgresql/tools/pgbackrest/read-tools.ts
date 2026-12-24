/**
 * pgBackRest Read-Only Inspection Tools (`pgbackrest` group)
 *
 * 5 tools: version, info, check, verify, archive_status.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { ValidationError } from "../../../../types/index.js";
import { QueryError } from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactSensitiveValue,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import { STANZA_NAME_RE } from "../../schemas/index.js";
import { isRecord } from "../../../../utils/type-guards.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  PgBackRestEmptySchemaBase,
  PgBackRestStanzaSchemaBase,
  PgBackRestStanzaSchema,
  PgBackRestInfoSchemaBase,
  PgBackRestInfoSchema,
  PgBackRestVerifySchemaBase,
  PgBackRestVerifySchema,
  PgBackRestVersionOutputSchema,
  PgBackRestInfoOutputSchema,
  PgBackRestCommandOutputSchema,
  PgBackRestArchiveStatusOutputSchema,
} from "../../schemas/index.js";
import {
  getPgBackRestConfigOrThrow,
  resolveStanzaOrThrow,
  runPgBackRest,
} from "./exec.js";

function fencePgBackRestStrings(val: unknown, nonce: string, depth = 0): unknown {
  if (depth > 16) return "[MAX_DEPTH]";
  if (typeof val === "string") {
    return fenceUntrustedContent(sanitizeLogText(val), 4096, nonce);
  }
  if (Array.isArray(val)) {
    return val.map((item) => fencePgBackRestStrings(item, nonce, depth + 1));
  }
  if (isRecord(val)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      out[k] = fencePgBackRestStrings(v, nonce, depth + 1);
    }
    return out;
  }
  return val;
}

function parsePgBackRestJson(raw: string, action: string): unknown {
  try {
    const parsed: unknown = JSON.parse(raw || "[]");
    const redacted = redactSensitiveValue(parsed);
    return fencePgBackRestStrings(redacted, createResponseFenceNonce());
  } catch {
    throw new QueryError(
      `pgBackRest ${action} returned malformed JSON: ${sanitizeLogText(raw.trim()).slice(0, 256)}`,
    );
  }
}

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

export function createPgBackRestVersionTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = readOnly("pgBackRest Version");
  return {
    name: "pg_backrest_version",
    description: "Check pgBackRest CLI availability and version.",
    group: "pgbackrest",
    inputSchema: PgBackRestEmptySchemaBase,
    outputSchema: PgBackRestVersionOutputSchema,
    annotations,
    icons: getToolIcons("pgbackrest", annotations),
    handler: async (_params: unknown, _context: RequestContext) => {
      try {
        const res = await runPgBackRest(adapter, ["version"]);
        assertZeroExit(res, "version");
        const nonce = createResponseFenceNonce();
        const rawClean = sanitizeLogText(res.stdout.trim());
        const match = /pgBackRest\s+([0-9][0-9A-Za-z._-]*)/i.exec(rawClean);
        const fencedRaw = fenceCliOutput(res.stdout, 4096, nonce);
        return {
          success: true,
          version: match?.[1] ?? fencedRaw,
          raw: fencedRaw,
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_backrest_version" });
      }
    },
  };
}

export function createPgBackRestInfoTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = readOnly("pgBackRest Info");
  return {
    name: "pg_backrest_info",
    description:
      "Retrieve structured JSON backup inventory, WAL archive range, and repository metadata (pgbackrest info --output=json).",
    group: "pgbackrest",
    inputSchema: PgBackRestInfoSchemaBase,
    outputSchema: PgBackRestInfoOutputSchema,
    annotations,
    icons: getToolIcons("pgbackrest", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const cfg = getPgBackRestConfigOrThrow(adapter);
        const { stanza, set } = PgBackRestInfoSchema.parse(params);
        const args = ["info", "--output=json"];
        const effectiveStanza = stanza ?? cfg.stanza;
        if (effectiveStanza !== undefined) {
          if (!STANZA_NAME_RE.test(effectiveStanza)) {
            throw new ValidationError(
              `Invalid pgBackRest stanza name: '${sanitizeLogText(effectiveStanza)}'`,
            );
          }
          args.push(`--stanza=${effectiveStanza}`);
        }
        if (set !== undefined) {
          args.push(`--set=${set}`);
        }
        const res = await runPgBackRest(adapter, args);
        assertZeroExit(res, "info");
        const parsed = parsePgBackRestJson(res.stdout, "info");
        const stanzas = Array.isArray(parsed) ? parsed.filter(isRecord) : [];
        return {
          success: true,
          stanzas,
          count: stanzas.length,
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_backrest_info" });
      }
    },
  };
}

export function createPgBackRestCheckTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = readOnly("pgBackRest Check");
  return {
    name: "pg_backrest_check",
    description:
      "Validate pgBackRest stanza configuration, repository reachability, and WAL archiving pipeline (pgbackrest check).",
    group: "pgbackrest",
    inputSchema: PgBackRestStanzaSchemaBase,
    outputSchema: PgBackRestCommandOutputSchema,
    annotations,
    icons: getToolIcons("pgbackrest", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const cfg = getPgBackRestConfigOrThrow(adapter);
        const parsed = PgBackRestStanzaSchema.parse(params);
        const stanza = resolveStanzaOrThrow(cfg, parsed.stanza);
        const res = await runPgBackRest(adapter, [
          `--stanza=${stanza}`,
          "check",
        ]);
        assertZeroExit(res, "check");
        const nonce = createResponseFenceNonce();
        return {
          success: true,
          stanza,
          command: "check",
          stdout: fenceCliOutput(res.stdout, 4096, nonce),
          stderr: fenceCliOutput(res.stderr, 1024, nonce),
          message: `pgBackRest check passed for stanza '${stanza}'.`,
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_backrest_check" });
      }
    },
  };
}

export function createPgBackRestVerifyTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = readOnly("pgBackRest Verify");
  return {
    name: "pg_backrest_verify",
    description:
      "Verify pgBackRest repository backup and WAL archive checksums without modifying PGDATA (pgbackrest verify).",
    group: "pgbackrest",
    inputSchema: PgBackRestVerifySchemaBase,
    outputSchema: PgBackRestCommandOutputSchema,
    annotations,
    icons: getToolIcons("pgbackrest", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const cfg = getPgBackRestConfigOrThrow(adapter);
        const parsed = PgBackRestVerifySchema.parse(params);
        const stanza = resolveStanzaOrThrow(cfg, parsed.stanza);
        const args = [`--stanza=${stanza}`, "verify"];
        if (parsed.set !== undefined) args.push(`--set=${parsed.set}`);
        const res = await runPgBackRest(adapter, args);
        assertZeroExit(res, "verify");
        const nonce = createResponseFenceNonce();
        return {
          success: true,
          stanza,
          command: "verify",
          stdout: fenceCliOutput(res.stdout, 4096, nonce),
          stderr: fenceCliOutput(res.stderr, 1024, nonce),
          message: `pgBackRest repository verification passed for stanza '${stanza}'.`,
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_backrest_verify" });
      }
    },
  };
}

export function createPgBackRestArchiveStatusTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = readOnly("pgBackRest Archive & RPO Status");
  return {
    name: "pg_backrest_archive_status",
    description:
      "Correlate pgBackRest archived WAL range and latest backup timestamp with PostgreSQL pg_stat_archiver for RPO visibility.",
    group: "pgbackrest",
    inputSchema: PgBackRestStanzaSchemaBase,
    outputSchema: PgBackRestArchiveStatusOutputSchema,
    annotations,
    icons: getToolIcons("pgbackrest", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const cfg = getPgBackRestConfigOrThrow(adapter);
        const parsed = PgBackRestStanzaSchema.parse(params);
        const stanza = resolveStanzaOrThrow(cfg, parsed.stanza);
        const [infoRes, archiverRes] = await Promise.allSettled([
          runPgBackRest(adapter, ["info", "--output=json", `--stanza=${stanza}`]),
          adapter.executeQuery(`SELECT * FROM pg_stat_archiver`),
        ]);
        if (infoRes.status === "rejected") {
          throw infoRes.reason;
        }
        assertZeroExit(infoRes.value, "info");
        const parsedInfo = parsePgBackRestJson(infoRes.value.stdout, "info");
        const stanzaEntry = Array.isArray(parsedInfo)
          ? parsedInfo.find(isRecord)
          : undefined;
        const archiveRange =
          stanzaEntry && Array.isArray(stanzaEntry["archive"])
            ? stanzaEntry["archive"].filter(isRecord)
            : [];
        const backups =
          stanzaEntry && Array.isArray(stanzaEntry["backup"])
            ? stanzaEntry["backup"].filter(isRecord)
            : [];
        const latestBackup =
          backups.length > 0 ? backups[backups.length - 1] ?? null : null;
        const pgArchiver =
          archiverRes.status === "fulfilled"
            ? archiverRes.value.rows?.[0] ?? null
            : null;
        return {
          success: true,
          stanza,
          archiveRange,
          latestBackup,
          pgArchiver,
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, {
          tool: "pg_backrest_archive_status",
        });
      }
    },
  };
}
