/**
 * postgres-mcp — Backup Manager
 *
 * Pre-mutation gzip-compressed DDL (+ optional data) snapshot capture for the audit trail.
 * Non-throwing by design: snapshot failures log to stderr without blocking tool execution.
 */

import {
  chmod,
  lstat,
  writeFile,
  readFile,
  readdir,
  mkdir,
  stat,
  unlink,
  rename,
} from "node:fs/promises";
import { join, dirname, basename } from "node:path";
import { gunzip as gunzipCb, gzip as gzipCb, type ZlibOptions } from "node:zlib";
import { promisify } from "node:util";
import { runSequential } from "../utils/async-helpers.js";
import {
  DEFAULT_MAX_DATA_SIZE_BYTES,
  SNAPSHOT_TOOL_ARGS,
  buildTableDdl,
  captureVolumeMetadata,
  captureTableData,
  parseSnapshotContent,
} from "./backup-capture.js";
import type {
  BackupConfig,
  SnapshotMetadata,
  SnapshotContent,
} from "./types.js";

const gzipAsync = promisify(gzipCb);
const gunzipAsync = promisify<Buffer, ZlibOptions, Buffer>(gunzipCb);
const MAX_SNAPSHOT_DECOMPRESS_BYTES =
  DEFAULT_MAX_DATA_SIZE_BYTES + 2 * 1024 * 1024;
const SNAPSHOT_EXT = ".snapshot.json.gz";
const SNAPSHOT_EXT_LEGACY = ".snapshot.json";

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
  private dirEnsured = false;
  private readonly pendingWrites = new Set<Promise<void>>();

  constructor(config: BackupConfig, auditLogPath: string) {
    this.config = config;
    this.snapshotDir = join(dirname(auditLogPath), "snapshots");
  }

  shouldSnapshot(toolName: string): boolean {
    return this.config.enabled && toolName in SNAPSHOT_TOOL_ARGS;
  }

  /**
   * Create a pre-mutation snapshot of the target object.
   *
   * @returns Relative path to the snapshot file, or undefined if skipped/failed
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
    if (
      toolName === "pg_migration_apply" ||
      toolName === "pg_migration_rollback"
    ) {
      return await this.captureSchemaSnapshot(logAs ?? toolName, target, requestId);
    }
    if (toolName === "pg_drop_schema") {
      return await this.captureSchemaDropSnapshot(logAs ?? toolName, target, requestId, adapter);
    }
    return await this.captureObjectSnapshot(logAs ?? toolName, target, schema, requestId, adapter);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `[AUDIT-BACKUP] Snapshot failed for ${toolName}: ${message}\n`,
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
      const results: (SnapshotMetadata | null)[] = await Promise.all(
        files
          .filter(
            (f) => f.endsWith(SNAPSHOT_EXT) || f.endsWith(SNAPSHOT_EXT_LEGACY),
          )
          .map(async (file): Promise<SnapshotMetadata | null> => {
            try {
              const parsed = await this.readSnapshotFile(file);
              return parsed ? { ...parsed.metadata, filename: file } : null;
            } catch {
              return null;
            }
          }),
      );
      const snapshots = results.filter(
        (s): s is SnapshotMetadata => s !== null,
      );

      // Sort newest first
      snapshots.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
      return snapshots;
    } catch {
      // Intentional: listSnapshots is best-effort — return empty on error
      return [];
    }
  }

  /**
   * Read a specific snapshot by filename.
   */
  async getSnapshot(filename: string): Promise<SnapshotContent | null> {
    try {
      // Sanitize: only allow the basename to prevent path traversal
      const safe = basename(filename);
      return await this.readSnapshotFile(safe);
    } catch {
      // Intentional: getSnapshot is best-effort — return null on corrupt/missing file
      return null;
    }
  }

  /**
   * Apply retention policy — delete oldest snapshots that exceed limits.
   */
  async cleanup(): Promise<number> {
    if (!this.config.enabled) return 0;

    try {
      const files = await readdir(this.snapshotDir);
      const snapshotFiles = files.filter(
        (f) => f.endsWith(SNAPSHOT_EXT) || f.endsWith(SNAPSHOT_EXT_LEGACY),
      );

      if (snapshotFiles.length === 0) return 0;

      // Gather file info in parallel
      const rawInfos = await Promise.all(
        snapshotFiles.map(async (file) => {
          const filePath = join(this.snapshotDir, file);
          try {
            const stats = await stat(filePath);
            return { name: file, mtime: stats.mtime, path: filePath };
          } catch {
            return null;
          }
        }),
      );
      const fileInfos = rawInfos.filter(
        (info): info is { name: string; mtime: Date; path: string } =>
          info !== null,
      );

      // Sort oldest first
      fileInfos.sort((a, b) => a.mtime.getTime() - b.mtime.getTime());

      let deleted = 0;
      const now = Date.now();
      const maxAgeMs = this.config.maxAgeDays * 24 * 60 * 60 * 1000;

      // Preserve oldest-first deletion accounting sequentially
      await runSequential(fileInfos, async (info) => {
        const age = now - info.mtime.getTime();
        const overAge = age > maxAgeMs;
        const overCount = fileInfos.length - deleted > this.config.maxCount;
        if (overAge || overCount) {
          try {
            await unlink(info.path);
            deleted++;
          } catch {
            // Skip undeletable files
          }
        }
      });

      if (deleted > 0) {
        process.stderr.write(
          `[AUDIT-BACKUP] Cleaned up ${String(deleted)} snapshot(s)\n`,
        );
      }

      return deleted;
    } catch {
      // Intentional: cleanup is best-effort — don't fail on inaccessible directory
      return 0;
    }
  }

  /**
   * Flush all pending async snapshot writes.
   * Call during graceful shutdown to ensure all snapshots are persisted.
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
      const files = await readdir(this.snapshotDir);
      const snapshotFiles = files.filter(
        (f) => f.endsWith(SNAPSHOT_EXT) || f.endsWith(SNAPSHOT_EXT_LEGACY),
      );
      let totalSize = 0;
      let oldestMtime: Date | undefined;

      const statsList = await Promise.all(
        snapshotFiles.map(async (file) => {
          try {
            return await stat(join(this.snapshotDir, file));
          } catch {
            return null;
          }
        }),
      );
      for (const stats of statsList) {
        if (!stats) continue;
        totalSize += stats.size;
        if (!oldestMtime || stats.mtime < oldestMtime) {
          oldestMtime = stats.mtime;
        }
      }

      return {
        count: snapshotFiles.length,
        ...(oldestMtime && { oldestAge: oldestMtime.toISOString() }),
        totalSizeKB: Math.round(totalSize / 1024),
      };
    } catch {
      // Intentional: stats gathering is best-effort — return zero counts
      return { count: 0, totalSizeKB: 0 };
    }
  }

  // =========================================================================
  // Private snapshot capture methods
  // =========================================================================

  private async captureObjectSnapshot(
    toolName: string,
    target: string,
    schema: string,
    requestId: string,
    adapter: SnapshotQueryAdapter,
  ): Promise<string | undefined> {
    // Parse schema.table format
    let tableName = target;
    let schemaName = schema;
    if (target.includes(".")) {
      const parts = target.split(".");
      if (parts.length === 2 && parts[0] && parts[1]) {
        schemaName = parts[0];
        tableName = parts[1];
      }
    }

    const ddl = await buildTableDdl(tableName, schemaName, adapter);
    const { rowCount, totalSizeBytes } = await captureVolumeMetadata(
      tableName,
      schemaName,
      adapter,
    );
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
    // For migration tools, we just record the migration context
    const ddl = `-- Pre-migration schema snapshot\n-- Tool: ${toolName}\n-- Target: ${target}\n-- Timestamp: ${new Date().toISOString()}\n-- Note: Full schema capture requires pg_dump; this is a marker for audit correlation.`;

    return this.writeSnapshot(toolName, target, "migration", requestId, ddl);
  }

  private async captureSchemaDropSnapshot(
    toolName: string,
    schema: string,
    requestId: string,
    adapter: SnapshotQueryAdapter,
  ): Promise<string | undefined> {
    // List all objects in the schema before it's dropped
    let ddl = `-- Pre-drop snapshot of schema "${schema}"\n`;
    try {
      const tables = await adapter.executeQuery(
        `SELECT tablename FROM pg_tables WHERE schemaname = $1`,
        [schema],
      );
      if (tables.rows) {
        ddl += `-- Tables: ${tables.rows.map((r) => String(r["tablename"])).join(", ")}\n`;
      }
      const views = await adapter.executeQuery(
        `SELECT viewname FROM pg_views WHERE schemaname = $1`,
        [schema],
      );
      if (views.rows) {
        ddl += `-- Views: ${views.rows.map((r) => String(r["viewname"])).join(", ")}\n`;
      }
    } catch {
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
        sizeBytes: 0, // Updated after serialization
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

    // Compute exact serialized byte size on metadata without string-replace hazards
    const initialJson = JSON.stringify(content, null, 2);
    content.metadata.sizeBytes = Buffer.byteLength(initialJson, "utf-8");
    const finalJson = JSON.stringify(content, null, 2);

    const compressed = await gzipAsync(Buffer.from(finalJson, "utf-8"));
    const filePath = join(this.snapshotDir, filename);

    // Async atomic write (tmp -> rename) with restrictive 0o600 permissions
    const tmpPath = `${filePath}.tmp`;
    const writePromise = writeFile(tmpPath, compressed, { mode: 0o600 })
      .then(async () => {
        await chmod(tmpPath, 0o600).catch(() => undefined);
        await rename(tmpPath, filePath);
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(
          `[AUDIT-BACKUP] Async write failed for ${filename}: ${msg}\n`,
        );
        void unlink(tmpPath).catch(() => null);
      });
    this.pendingWrites.add(writePromise);
    void writePromise.finally(() => {
      this.pendingWrites.delete(writePromise);
    });

    return filename;
  }

  /**
   * Read and decompress a snapshot file (async bounded gunzip + symlink rejection).
   */
  private async readSnapshotFile(
    filename: string,
  ): Promise<SnapshotContent | null> {
    const filePath = join(this.snapshotDir, filename);
    const fileStat = await lstat(filePath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      return null;
    }
    if (fileStat.size > MAX_SNAPSHOT_DECOMPRESS_BYTES) {
      return null;
    }
    const raw = await readFile(filePath);
    const decompressed =
      raw[0] === 0x1f && raw[1] === 0x8b
        ? await gunzipAsync(raw, {
            maxOutputLength: MAX_SNAPSHOT_DECOMPRESS_BYTES,
          })
        : raw;
    return parseSnapshotContent(JSON.parse(decompressed.toString("utf-8")));
  }

  private async ensureDirectory(): Promise<void> {
    if (this.dirEnsured) return;
    const existing = await lstat(this.snapshotDir).catch(() => null);
    if (existing?.isSymbolicLink()) {
      throw new Error(
        `Refusing to use symlinked snapshot directory: ${this.snapshotDir}`,
      );
    }
    try {
      await mkdir(this.snapshotDir, { recursive: true, mode: 0o700 });
      await chmod(this.snapshotDir, 0o700).catch(() => undefined);
      this.dirEnsured = true;
    } catch {
      this.dirEnsured = true;
    }
  }
}
