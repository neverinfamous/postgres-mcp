/**
 * postgres-mcp — Backup Manager
 *
 * Pre-mutation gzip-compressed DDL (+ optional data) snapshot capture for the audit trail.
 * Non-throwing by design: snapshot failures log to stderr without blocking tool execution.
 */

import { readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { getUnsafeWin32PathReason } from "../utils/validate-path.js";

function isEnoentError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function warnBackupError(op: string, error: unknown): void {
  const msg = error instanceof Error ? error.message : String(error);
  process.stderr.write(
    `[postgres-mcp] BackupManager.${op} failed: ${sanitizeLogText(msg)}\n`,
  );
}
import {
  SNAPSHOT_TOOL_ARGS,
  buildTableDdl,
  captureTableData,
  captureVolumeMetadata,
} from "./backup-capture.js";
import {
  SNAPSHOT_EXT,
  collectSnapshotStats,
  ensureSnapshotDirectory,
  isSnapshotFilename,
  pruneExpiredSnapshots,
  queueCompressedSnapshotWrite,
  readDecompressedSnapshotFile,
} from "./backup-io.js";
import type {
  BackupConfig,
  SnapshotContent,
  SnapshotMetadata,
} from "./types.js";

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

export class BackupManager {
  readonly config: BackupConfig;
  private readonly snapshotDir: string;
  private readonly allowedIoRoots: readonly string[] | undefined;
  private dirEnsured = false;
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

      const rawTarget = args[mapping.targetKey];
      const target = typeof rawTarget === "string" ? rawTarget : "unknown";
      const rawSchema = mapping.schemaKey ? args[mapping.schemaKey] : undefined;
      const schema = typeof rawSchema === "string" ? rawSchema : "public";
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
      await this.ensureDirectory();
      const files = await readdir(this.snapshotDir);
      const snapshotFiles = files.filter(isSnapshotFilename);
      const results = new Array<SnapshotMetadata | null>(
        snapshotFiles.length,
      ).fill(null);
      let nextIdx = 0;
      const workerCount = Math.min(8, snapshotFiles.length);
      const runWorker = async (): Promise<void> => {
        if (nextIdx >= snapshotFiles.length) return;
        const idx = nextIdx++;
        const file = snapshotFiles[idx];
        if (file !== undefined) {
          try {
            const parsed = await readDecompressedSnapshotFile(
              this.snapshotDir,
              file,
              this.allowedIoRoots,
            );
            results[idx] = parsed ? { ...parsed.metadata, filename: file } : null;
          } catch (error: unknown) {
            if (!isEnoentError(error)) {
              warnBackupError("listSnapshots", error);
            }
            results[idx] = null;
          }
        }
        await runWorker();
      };
      await Promise.all(
        Array.from({ length: workerCount }, () => runWorker()),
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
  async cleanup(): Promise<number> {
    if (!this.config.enabled) return 0;
    try {
      return await pruneExpiredSnapshots(
        this.snapshotDir,
        this.config.maxAgeDays,
        this.config.maxCount,
        this.allowedIoRoots,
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
    if (target.includes(".") && !target.includes('"')) {
      const parts = target.split(".");
      if (parts.length === 2 && parts[0] && parts[1]) {
        schemaName = parts[0];
        tableName = parts[1];
      }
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
    const ddl = `-- Pre-migration schema snapshot\n-- Tool: ${toolName}\n-- Target: ${target}\n-- Timestamp: ${new Date().toISOString()}\n-- Note: Full schema capture requires pg_dump; this is a marker for audit correlation.`;
    return this.writeSnapshot(toolName, target, "migration", requestId, ddl);
  }

  private async captureSchemaDropSnapshot(
    toolName: string,
    schema: string,
    requestId: string,
    adapter: SnapshotQueryAdapter,
  ): Promise<string | undefined> {
    let ddl = `-- Pre-drop snapshot of schema "${schema}"\n`;
    try {
      const [tables, views] = await Promise.all([
        adapter.executeQuery(
          `SELECT tablename FROM pg_tables WHERE schemaname = $1`,
          [schema],
        ),
        adapter.executeQuery(
          `SELECT viewname FROM pg_views WHERE schemaname = $1`,
          [schema],
        ),
      ]);
      if (tables.rows) {
        ddl += `-- Tables: ${tables.rows.map((r) => String(r["tablename"])).join(", ")}\n`;
      }
      if (views.rows) {
        ddl += `-- Views: ${views.rows.map((r) => String(r["viewname"])).join(", ")}\n`;
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `[AUDIT-BACKUP] Failed to enumerate schema objects for ${sanitizeLogText(schema)}: ${sanitizeLogText(msg)}\n`,
      );
      ddl += "-- Could not enumerate schema objects\n";
    }
    return this.writeSnapshot(toolName, schema, schema, requestId, ddl);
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
    const safeTarget = target.replace(/[^a-zA-Z0-9_-]/g, "_");
    const safeTool = tool.replace(/[^a-zA-Z0-9_-]/g, "_");
    const filename = `${timestamp.replace(/[:.]/g, "-")}_${safeTool}_${safeTarget}${SNAPSHOT_EXT}`;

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
      () => this.cleanup().then(() => undefined),
    );
    return filename;
  }

  private async ensureDirectory(): Promise<void> {
    if (this.dirEnsured) return;
    await ensureSnapshotDirectory(this.snapshotDir, this.allowedIoRoots);
    this.dirEnsured = true;
  }
}
