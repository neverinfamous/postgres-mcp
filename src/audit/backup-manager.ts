/**
 * postgres-mcp — Backup Manager
 *
 * Pre-mutation gzip-compressed DDL (+ optional data) snapshot capture for the audit trail.
 * Non-throwing by design: snapshot failures log to stderr without blocking tool execution.
 */

import { randomUUID } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  redactInlineSecrets,
  sanitizeLogText,
} from "../utils/log-sanitizer.js";
import { redactPgSqlLiterals } from "../utils/pg-sql-redactor.js";
import { assertSafeIoPath } from "../utils/security-utils.js";
import { getUnsafeWin32PathReason } from "../utils/validate-path.js";
import {
  SNAPSHOT_TOOL_ARGS,
  buildSchemaDropDdl,
  buildTableDdl,
  captureTableData,
  captureVolumeMetadata,
  resolveSnapshotTarget,
} from "./backup-capture.js";

import {
  SNAPSHOT_EXT,
  collectSnapshotStats,
  ensureSnapshotDirectory,
  isEnoentError,
  isSnapshotFilename,
  mapWithConcurrency,
  pruneExpiredSnapshots,
  queueCompressedSnapshotWrite,
  readDecompressedSnapshotFile,
  readSnapshotMetadataSidecar,
} from "./backup-io.js";
import type {
  BackupConfig,
  SnapshotContent,
  SnapshotMetadata,
} from "./types.js";
/**
 * Split a `schema.table` identifier respecting double-quoted segments and `""` escapes.
 * Returns `null` when the input is unqualified or malformed (multiple dots / empty segment).
 */
function splitBalancedSchemaTable(
  raw: string,
): { schema: string; table: string } | null {
  const trimmed = raw.trim();
  let inQuotes = false;
  let dotIdx = -1;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '"') {
      if (inQuotes && trimmed[i + 1] === '"') {
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "." && !inQuotes) {
      if (dotIdx !== -1) return null;
      dotIdx = i;
    }
  }
  if (inQuotes || dotIdx <= 0 || dotIdx >= trimmed.length - 1) return null;
  const unquote = (part: string): string => {
    const p = part.trim();
    if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) {
      return p.slice(1, -1).replace(/""/g, '"');
    }
    return p;
  };
  const schema = unquote(trimmed.slice(0, dotIdx));
  const table = unquote(trimmed.slice(dotIdx + 1));
  return schema !== "" && table !== "" ? { schema, table } : null;
}

function warnBackupError(op: string, error: unknown): void {
  const msg = error instanceof Error ? error.message : String(error);
  process.stderr.write(
    `[postgres-mcp] BackupManager.${op} failed: ${sanitizeLogText(msg)}\n`,
  );
}

export interface SnapshotQueryAdapter {
  executeQuery(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows?: Record<string, unknown>[] }>;
  describeTable(
    table: string,
    schema?: string,
  ): Promise<{
    columns?: {
      name: string;
      type: string;
      nullable: boolean;
      defaultValue?: unknown;
    }[];
    primaryKey?: string[] | null;
  }>;
}

const CLEANUP_COOLDOWN_MS = 60_000;

export class BackupManager {
  readonly config: BackupConfig;
  private readonly snapshotDir: string;
  private readonly allowedIoRoots: readonly string[] | undefined;
  private dirEnsured = false;
  private estimatedCount: number | null = null;
  private lastCleanupAt = 0;
  private readonly pendingWrites = new Set<Promise<void>>();

  constructor(
    config: BackupConfig,
    auditLogPath: string,
    allowedIoRoots?: readonly string[],
  ) {
    this.config = config;
    this.snapshotDir = join(dirname(auditLogPath), "snapshots");
    this.allowedIoRoots = allowedIoRoots;
  }

  shouldSnapshot(toolName: string): boolean {
    return this.config.enabled && Object.hasOwn(SNAPSHOT_TOOL_ARGS, toolName);
  }

  /**
   * Create a pre-mutation snapshot of the target object.
   *
   * @returns Snapshot filename within the snapshots directory, or undefined if skipped/failed
   */
  async createSnapshot(
    toolName: string,
    args: Record<string, unknown>,
    requestId: string,
    adapter: SnapshotQueryAdapter,
    logAs?: string,
  ): Promise<string | undefined> {
    if (!this.shouldSnapshot(toolName)) return undefined;

    try {
      const mapping = SNAPSHOT_TOOL_ARGS[toolName];
      if (!mapping) return undefined;

      const target = resolveSnapshotTarget(toolName, args, mapping.targetKey);
      const rawSchema = mapping.schemaKey ? args[mapping.schemaKey] : undefined;
      const schema =
        typeof rawSchema === "string" && rawSchema.trim().length > 0
          ? rawSchema.trim()
          : "public";
      let filename: string | undefined;
      if (
        toolName === "pg_migration_apply" ||
        toolName === "pg_migration_rollback"
      ) {
        filename = await this.captureSchemaSnapshot(
          logAs ?? toolName,
          target,
          requestId,
        );
      } else if (toolName === "pg_drop_schema") {
        filename = await this.captureSchemaDropSnapshot(
          logAs ?? toolName,
          target,
          requestId,
          adapter,
        );
      } else {
        filename = await this.captureObjectSnapshot(
          logAs ?? toolName,
          target,
          schema,
          requestId,
          adapter,
        );
      }
      return filename;
    } catch (err) {
      const message = sanitizeLogText(
        err instanceof Error ? err.message : String(err),
      );
      process.stderr.write(
        `[AUDIT-BACKUP] Snapshot failed for ${sanitizeLogText(toolName)}: ${message}\n`,
      );
      return undefined;
    }
  }

  /**
   * List available snapshots with metadata.
   */
  async listSnapshots(): Promise<SnapshotMetadata[]> {
    try {
      if (this.allowedIoRoots !== undefined) {
        assertSafeIoPath(this.snapshotDir, this.allowedIoRoots, {
          allowDirectory: true,
        });
      }
      const existing = await lstat(this.snapshotDir).catch((err: unknown) => {
        if (isEnoentError(err)) return null;
        throw err;
      });
      if (
        existing === null ||
        existing.isSymbolicLink() ||
        !existing.isDirectory()
      ) {
        return [];
      }
      const files = await readdir(this.snapshotDir);
      const snapshotFiles = files.filter(isSnapshotFilename);
      const results = await mapWithConcurrency(
        snapshotFiles,
        8,
        async (file): Promise<SnapshotMetadata | null> => {
          try {
            const sidecarMeta = await readSnapshotMetadataSidecar(
              this.snapshotDir,
              file,
              this.allowedIoRoots,
            );
            if (sidecarMeta) {
              return { ...sidecarMeta, filename: file };
            }
            const parsed = await readDecompressedSnapshotFile(
              this.snapshotDir,
              file,
              this.allowedIoRoots,
            );
            return parsed ? { ...parsed.metadata, filename: file } : null;
          } catch (error: unknown) {
            if (!isEnoentError(error)) {
              warnBackupError("listSnapshots", error);
            }
            return null;
          }
        },
      );
      const snapshots = results.filter(
        (s): s is SnapshotMetadata => s !== null,
      );
      snapshots.sort(
        (a, b) =>
          b.timestamp.localeCompare(a.timestamp) ||
          (a.filename ?? "").localeCompare(b.filename ?? ""),
      );
      return snapshots;
    } catch (error: unknown) {
      if (!isEnoentError(error)) {
        warnBackupError("listSnapshots", error);
      }
      return [];
    }
  }

  /**
   * Read a specific snapshot by filename.
   */
  async getSnapshot(filename: string): Promise<SnapshotContent | null> {
    try {
      const safe = basename(filename);
      if (
        safe !== filename ||
        getUnsafeWin32PathReason(filename) !== undefined ||
        !isSnapshotFilename(safe)
      ) {
        return null;
      }
      return await readDecompressedSnapshotFile(
        this.snapshotDir,
        safe,
        this.allowedIoRoots,
      );
    } catch (error: unknown) {
      if (!isEnoentError(error)) {
        warnBackupError("getSnapshot", error);
      }
      return null;
    }
  }

  /**
   * Apply retention policy — delete oldest snapshots that exceed limits.
   */
  async cleanup(onRemaining?: (remaining: number) => void): Promise<number> {
    if (!this.config.enabled) return 0;
    try {
      return await pruneExpiredSnapshots(
        this.snapshotDir,
        this.config.maxAgeDays,
        this.config.maxCount,
        this.allowedIoRoots,
        onRemaining,
      );
    } catch (error: unknown) {
      if (!isEnoentError(error)) {
        warnBackupError("cleanup", error);
      }
      return 0;
    }
  }

  /**
   * Flush all pending async snapshot writes during graceful shutdown.
   */
  async flush(): Promise<void> {
    if (this.pendingWrites.size > 0) {
      await Promise.allSettled(this.pendingWrites);
    }
  }

  async getStats(): Promise<{
    count: number;
    oldestAge?: string;
    totalSizeKB: number;
  }> {
    try {
      return await collectSnapshotStats(this.snapshotDir, this.allowedIoRoots);
    } catch (error: unknown) {
      if (!isEnoentError(error)) {
        warnBackupError("getStats", error);
      }
      return { count: 0, totalSizeKB: 0 };
    }
  }

  private async captureObjectSnapshot(
    toolName: string,
    target: string,
    schema: string,
    requestId: string,
    adapter: SnapshotQueryAdapter,
  ): Promise<string | undefined> {
    let tableName = target;
    let schemaName = schema;
    const splitTarget = splitBalancedSchemaTable(target);
    if (splitTarget !== null) {
      schemaName = splitTarget.schema;
      tableName = splitTarget.table;
    }

    const [ddl, { rowCount, totalSizeBytes }] = await Promise.all([
      buildTableDdl(tableName, schemaName, adapter),
      captureVolumeMetadata(tableName, schemaName, adapter),
    ]);
    const { data, dataSkipped, dataSkippedReason } = await captureTableData(
      tableName,
      schemaName,
      totalSizeBytes,
      this.config.includeData,
      this.config.maxDataSizeBytes,
      adapter,
    );

    return this.writeSnapshot(
      toolName,
      tableName,
      schemaName,
      requestId,
      ddl,
      data,
      {
        ...(rowCount !== undefined && { rowCount }),
        ...(totalSizeBytes !== undefined && { totalSizeBytes }),
        ...(dataSkipped && { dataSkipped }),
        ...(dataSkippedReason !== undefined && { dataSkippedReason }),
      },
    );
  }

  private async captureSchemaSnapshot(
    toolName: string,
    target: string,
    requestId: string,
  ): Promise<string | undefined> {
    const safeTarget = sanitizeLogText(
      redactInlineSecrets(redactPgSqlLiterals(target)),
    );
    const ddl = `-- Pre-migration schema snapshot\n-- Tool: ${toolName}\n-- Target: ${safeTarget}\n-- Timestamp: ${new Date().toISOString()}\n-- Note: Full schema capture requires pg_dump; this is a marker for audit correlation.`;
    return this.writeSnapshot(toolName, safeTarget, "migration", requestId, ddl);
  }

  private async captureSchemaDropSnapshot(
    toolName: string,
    schema: string,
    requestId: string,
    adapter: SnapshotQueryAdapter,
  ): Promise<string | undefined> {
    const safeSchema = sanitizeLogText(schema);
    const ddl = await buildSchemaDropDdl(schema, adapter);
    return this.writeSnapshot(toolName, safeSchema, safeSchema, requestId, ddl);
  }

  private async writeSnapshot(
    tool: string,
    target: string,
    schema: string,
    requestId: string,
    ddl: string,
    data?: string,
    volumeMeta?: {
      rowCount?: number;
      totalSizeBytes?: number;
      dataSkipped?: boolean;
      dataSkippedReason?: string;
    },
  ): Promise<string | undefined> {
    await this.ensureDirectory();

    const timestamp = new Date().toISOString();
    const safeTarget = target.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
    const safeTool = tool.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
    const filename = `${timestamp.replace(/[:.]/g, "-")}_${safeTool}_${safeTarget}_${randomUUID().slice(0, 8)}${SNAPSHOT_EXT}`;

    const content: SnapshotContent = {
      metadata: {
        timestamp,
        tool,
        target,
        schema,
        type: data ? "ddl+data" : "ddl",
        requestId,
        sizeBytes: 0,
        ...(volumeMeta?.rowCount !== undefined && {
          rowCount: volumeMeta.rowCount,
        }),
        ...(volumeMeta?.totalSizeBytes !== undefined && {
          totalSizeBytes: volumeMeta.totalSizeBytes,
        }),
        ...(volumeMeta?.dataSkipped && { dataSkipped: true }),
        ...(volumeMeta?.dataSkippedReason && {
          dataSkippedReason: volumeMeta.dataSkippedReason,
        }),
      },
      ddl,
      data,
    };

    await queueCompressedSnapshotWrite(
      this.snapshotDir,
      filename,
      content,
      this.pendingWrites,
      this.allowedIoRoots,
      async () => {
        if (this.estimatedCount !== null) {
          this.estimatedCount += 1;
        }
        const now = Date.now();
        const knownUnderLimit =
          this.estimatedCount !== null &&
          this.estimatedCount <= this.config.maxCount;
        const cooldownElapsed =
          this.lastCleanupAt === 0 || now - this.lastCleanupAt >= CLEANUP_COOLDOWN_MS;
        if (knownUnderLimit && !cooldownElapsed) {
          return;
        }
        this.lastCleanupAt = now;
        await this.cleanup((remaining) => {
          this.estimatedCount = remaining;
        });
      },
    );
    return filename;
  }

  private async ensureDirectory(): Promise<void> {
    if (this.dirEnsured) return;
    await ensureSnapshotDirectory(this.snapshotDir, this.allowedIoRoots);
    this.dirEnsured = true;
  }
}
