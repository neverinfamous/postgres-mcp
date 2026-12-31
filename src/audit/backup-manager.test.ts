/**
 * postgres-mcp — Backup Manager Tests
 *
 * Tests the BackupManager snapshot system:
 * - shouldSnapshot filtering
 * - createSnapshot DDL capture
 * - createSnapshot data capture
 * - listSnapshots / getSnapshot
 * - cleanup retention policy
 * - getStats
 * - Non-blocking error handling
 * - Path traversal sanitization
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { join } from "node:path";
import { rm, writeFile, mkdir, mkdtemp, symlink, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { BackupManager, type SnapshotQueryAdapter } from "./backup-manager.js";
import {
  pruneExpiredSnapshots,
  queueCompressedSnapshotWrite,
} from "./backup-io.js";
import {
  getSnapshotMetaPath,
  readSnapshotMetadataSidecar,
} from "./backup-sidecar.js";
import type { BackupConfig } from "./types.js";

/** Helper: create a unique temp directory using mkdtemp (atomic, no TOCTOU) */
async function createTempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "pg-backup-test-"));
}

/** Helper: build a default BackupConfig */
function defaultConfig(overrides: Partial<BackupConfig> = {}): BackupConfig {
  return {
    enabled: true,
    includeData: false,
    maxAgeDays: 30,
    maxCount: 100,
    maxDataSizeBytes: 50 * 1024 * 1024,
    ...overrides,
  };
}

/** Helper: create a mock SnapshotQueryAdapter */
function mockAdapter(
  overrides: Partial<SnapshotQueryAdapter> = {},
): SnapshotQueryAdapter {
  return {
    executeQuery: vi.fn().mockResolvedValue({ rows: [] }),
    describeTable: vi.fn().mockResolvedValue({
      columns: [
        { name: "id", type: "integer", nullable: false },
        { name: "name", type: "varchar(255)", nullable: true },
      ],
    }),
    ...overrides,
  };
}

describe("BackupManager", () => {
  let dir: string;
  let logPath: string;

  beforeEach(async () => {
    dir = await createTempDir();
    logPath = join(dir, "audit.jsonl");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // =========================================================================
  // shouldSnapshot
  // =========================================================================

  describe("shouldSnapshot", () => {
    it("should return true for snapshotted tools", () => {
      const mgr = new BackupManager(defaultConfig(), logPath);
      expect(mgr.shouldSnapshot("pg_drop_table")).toBe(true);
      expect(mgr.shouldSnapshot("pg_vacuum")).toBe(true);
      expect(mgr.shouldSnapshot("pg_migration_apply")).toBe(true);
      expect(mgr.shouldSnapshot("pg_drop_schema")).toBe(true);
    });

    it("should return false for non-snapshotted tools", () => {
      const mgr = new BackupManager(defaultConfig(), logPath);
      expect(mgr.shouldSnapshot("pg_read_query")).toBe(false);
      expect(mgr.shouldSnapshot("pg_write_query")).toBe(false);
      expect(mgr.shouldSnapshot("pg_list_tables")).toBe(false);
    });

    it("should return false when disabled", () => {
      const mgr = new BackupManager(defaultConfig({ enabled: false }), logPath);
      expect(mgr.shouldSnapshot("pg_drop_table")).toBe(false);
    });
  });

  // =========================================================================
  // createSnapshot
  // =========================================================================

  describe("createSnapshot", () => {
    it("should capture DDL snapshot for a table tool", async () => {
      const adapter = mockAdapter();
      const mgr = new BackupManager(defaultConfig(), logPath);

      const filename = await mgr.createSnapshot(
        "pg_drop_table",
        { table: "users", schema: "public" },
        "req-001",
        adapter,
      );

      expect(filename).toBeDefined();
      expect(filename).toContain("pg_drop_table");
      expect(filename).toContain("users");
      expect(filename).toMatch(/\.snapshot\.json\.gz$/);
      expect(adapter.describeTable).toHaveBeenCalledWith("users", "public");
      await mgr.flush();
    });

    it("should return undefined for non-snapshotted tools", async () => {
      const adapter = mockAdapter();
      const mgr = new BackupManager(defaultConfig(), logPath);

      const filename = await mgr.createSnapshot(
        "pg_read_query",
        { sql: "SELECT 1" },
        "req-002",
        adapter,
      );

      expect(filename).toBeUndefined();
    });

    it("should handle schema.table format", async () => {
      const adapter = mockAdapter();
      const mgr = new BackupManager(defaultConfig(), logPath);

      await mgr.createSnapshot(
        "pg_drop_table",
        { table: "myschema.users" },
        "req-003",
        adapter,
      );

      expect(adapter.describeTable).toHaveBeenCalledWith("users", "myschema");
      await mgr.flush();
    });

    it("should normalize blank or whitespace schema to public", async () => {
      const adapter = mockAdapter();
      const mgr = new BackupManager(defaultConfig(), logPath);

      const filename = await mgr.createSnapshot(
        "pg_drop_table",
        { table: "users", schema: "   " },
        "req-003b",
        adapter,
      );

      expect(filename).toBeDefined();
      expect(adapter.describeTable).toHaveBeenCalledWith("users", "public");
      await mgr.flush();
    });

    it("should include data when configured", async () => {
      const adapter = mockAdapter({
        executeQuery: vi.fn().mockResolvedValue({
          rows: [
            { id: 1, name: "Alice" },
            { id: 2, name: "Bob" },
          ],
        }),
      });
      const mgr = new BackupManager(
        defaultConfig({ includeData: true }),
        logPath,
      );

      const filename = await mgr.createSnapshot(
        "pg_drop_table",
        { table: "users" },
        "req-004",
        adapter,
      );

      expect(filename).toBeDefined();

      // Flush async writes before reading back
      await mgr.flush();

      // Read the stored snapshot and verify data
      const snapshot = await mgr.getSnapshot(filename!);
      expect(snapshot).not.toBeNull();
      expect(snapshot!.metadata.type).toBe("ddl+data");
      expect(snapshot!.data).toContain("INSERT INTO");
      expect(snapshot!.data).toContain("Alice");
    });

    it("should capture migration markers", async () => {
      const adapter = mockAdapter();
      const mgr = new BackupManager(defaultConfig(), logPath);

      const filename = await mgr.createSnapshot(
        "pg_migration_apply",
        { sql: "ALTER TABLE users ADD COLUMN age INT" },
        "req-005",
        adapter,
      );

      expect(filename).toBeDefined();
      await mgr.flush();
      const snapshot = await mgr.getSnapshot(filename!);
      expect(snapshot!.ddl).toContain("Pre-migration schema snapshot");
    });

    it("should redact SQL credentials and strip newlines in migration snapshots", async () => {
      const adapter = mockAdapter();
      const mgr = new BackupManager(defaultConfig(), logPath);

      const filename = await mgr.createSnapshot(
        "pg_migration_apply",
        {
          sql: "CREATE ROLE app LOGIN PASSWORD 'SuperSecretPassword!'\n-- injected comment",
        },
        "req-005b",
        adapter,
      );

      expect(filename).toBeDefined();
      await mgr.flush();
      const snapshot = await mgr.getSnapshot(filename!);
      expect(snapshot!.ddl).not.toContain("SuperSecretPassword!");
      expect(snapshot!.metadata.target).not.toContain("SuperSecretPassword!");
      expect(snapshot!.metadata.target).not.toContain("\n");
    });

    it("should capture schema drop snapshots", async () => {
      const adapter = mockAdapter({
        executeQuery: vi.fn().mockResolvedValue({
          rows: [{ tablename: "users" }, { tablename: "orders" }],
        }),
      });
      const mgr = new BackupManager(defaultConfig(), logPath);

      const filename = await mgr.createSnapshot(
        "pg_drop_schema",
        { schema: "old_schema" },
        "req-006",
        adapter,
      );

      expect(filename).toBeDefined();
      await mgr.flush();
      const snapshot = await mgr.getSnapshot(filename!);
      expect(snapshot!.ddl).toContain(
        'Pre-drop snapshot of schema "old_schema"',
      );
      expect(snapshot!.ddl).toContain("users");
    });

    it("should handle adapter errors gracefully (non-throwing)", async () => {
      const stderrSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      const adapter = mockAdapter({
        describeTable: vi.fn().mockRejectedValue(new Error("Connection lost")),
      });
      const mgr = new BackupManager(defaultConfig(), logPath);

      const filename = await mgr.createSnapshot(
        "pg_drop_table",
        { table: "users" },
        "req-007",
        adapter,
      );

      expect(filename).toBeUndefined();
      expect(stderrSpy).toHaveBeenCalledWith(
        expect.stringContaining("Snapshot failed"),
      );
      stderrSpy.mockRestore();
    });

    it("should default target to 'unknown' for non-string args", async () => {
      const adapter = mockAdapter();
      const mgr = new BackupManager(defaultConfig(), logPath);

      const filename = await mgr.createSnapshot(
        "pg_drop_table",
        { table: 42 } as unknown as Record<string, unknown>,
        "req-008",
        adapter,
      );

      expect(filename).toBeDefined();
      expect(filename).toContain("unknown");
      await mgr.flush();
    });

    it("should record numeric id and version fallback for pg_migration_rollback", async () => {
      const adapter = mockAdapter();
      const mgr = new BackupManager(defaultConfig(), logPath);

      const byId = await mgr.createSnapshot(
        "pg_migration_rollback",
        { id: 42 },
        "req-008b",
        adapter,
      );
      const byVersion = await mgr.createSnapshot(
        "pg_migration_rollback",
        { version: "20261225_01" },
        "req-008c",
        adapter,
      );

      expect(byId).toBeDefined();
      expect(byId).toContain("42");
      expect(byVersion).toBeDefined();
      expect(byVersion).toContain("20261225_01");
      await mgr.flush();
    });

    it("should skip captured INSERT data when formatted payload exceeds maxDataSizeBytes", async () => {
      const adapter = mockAdapter({
        executeQuery: vi.fn().mockImplementation(async (sql: string) => {
          if (sql.includes("pg_table_size")) {
            return { rows: [{ row_count: 2, total_size_bytes: 16 }] };
          }
          if (sql.startsWith("SELECT * FROM")) {
            return {
              rows: [
                { id: 1, payload: "x".repeat(200) },
                { id: 2, payload: "y".repeat(200) },
              ],
            };
          }
          return { rows: [] };
        }),
      });
      const mgr = new BackupManager(
        defaultConfig({ includeData: true, maxDataSizeBytes: 120 }),
        logPath,
      );

      const filename = await mgr.createSnapshot(
        "pg_drop_table",
        { table: "users", schema: "public" },
        "req-008d",
        adapter,
      );

      expect(filename).toBeDefined();
      await mgr.flush();
      const snapshot = await mgr.getSnapshot(filename!);
      expect(snapshot?.metadata.dataSkipped).toBe(true);
      expect(snapshot?.metadata.dataSkippedReason).toContain("INSERT payload");
      expect(snapshot?.data).toBeUndefined();
    });
  });

  // =========================================================================
  // listSnapshots / getSnapshot
  // =========================================================================

  describe("listSnapshots", () => {
    it("should list created snapshots sorted newest first", async () => {
      const adapter = mockAdapter();
      const mgr = new BackupManager(defaultConfig(), logPath);
      const baseTime = new Date("2026-01-01T00:00:00.000Z").getTime();
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(baseTime);
        await mgr.createSnapshot(
          "pg_drop_table",
          { table: "first" },
          "req-a",
          adapter,
        );
        vi.setSystemTime(baseTime + 1000);
        await mgr.createSnapshot(
          "pg_vacuum",
          { table: "second" },
          "req-b",
          adapter,
        );
      } finally {
        vi.useRealTimers();
      }

      await mgr.flush();
      const snapshots = await mgr.listSnapshots();
      expect(snapshots).toHaveLength(2);
      // Newest first
      expect(snapshots[0]!.target).toBe("second");
      expect(snapshots[1]!.target).toBe("first");
    });

    it("should return empty array when no snapshots without creating snapshot directory", async () => {
      const mgr = new BackupManager(defaultConfig(), logPath);
      const snapshots = await mgr.listSnapshots();
      expect(snapshots).toEqual([]);
      await expect(access(join(dir, "snapshots"))).rejects.toThrow();
    });
  });

  describe("getSnapshot", () => {
    it("should return snapshot content by filename", async () => {
      const adapter = mockAdapter();
      const mgr = new BackupManager(defaultConfig(), logPath);

      const filename = await mgr.createSnapshot(
        "pg_drop_table",
        { table: "users" },
        "req-010",
        adapter,
      );

      await mgr.flush();
      const snapshot = await mgr.getSnapshot(filename!);
      expect(snapshot).not.toBeNull();
      expect(snapshot!.metadata.tool).toBe("pg_drop_table");
      expect(snapshot!.metadata.target).toBe("users");
      expect(snapshot!.ddl).toContain("CREATE TABLE");
    });

    it("should return null for non-existent snapshot", async () => {
      const mgr = new BackupManager(defaultConfig(), logPath);
      const snapshot = await mgr.getSnapshot("does-not-exist.snapshot.json");
      expect(snapshot).toBeNull();
    });

    it("should sanitize path traversal attempts", async () => {
      const mgr = new BackupManager(defaultConfig(), logPath);
      const snapshot = await mgr.getSnapshot("../../../etc/passwd");
      expect(snapshot).toBeNull();
    });
  });

  // =========================================================================
  // cleanup
  // =========================================================================

  describe("cleanup", () => {
    it("should delete snapshots exceeding maxCount", async () => {
      const adapter = mockAdapter();
      const setupMgr = new BackupManager(defaultConfig({ maxCount: 5 }), logPath);

      // Create 3 snapshots without hitting maxCount: 5
      const baseTime = new Date("2026-01-01T00:00:00.000Z").getTime();
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(baseTime);
        await setupMgr.createSnapshot(
          "pg_drop_table",
          { table: "a" },
          "req-a",
          adapter,
        );
        vi.setSystemTime(baseTime + 1000);
        await setupMgr.createSnapshot(
          "pg_drop_table",
          { table: "b" },
          "req-b",
          adapter,
        );
        vi.setSystemTime(baseTime + 2000);
        await setupMgr.createSnapshot(
          "pg_drop_table",
          { table: "c" },
          "req-c",
          adapter,
        );
      } finally {
        vi.useRealTimers();
      }

      await setupMgr.flush();
      const mgr = new BackupManager(defaultConfig({ maxCount: 2 }), logPath);
      const stderrSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      const deleted = await mgr.cleanup();
      stderrSpy.mockRestore();

      expect(deleted).toBe(1);
      const remaining = await mgr.listSnapshots();
      expect(remaining).toHaveLength(2);
    });

    it("should return 0 when disabled", async () => {
      const mgr = new BackupManager(defaultConfig({ enabled: false }), logPath);
      const deleted = await mgr.cleanup();
      expect(deleted).toBe(0);
    });

    it("should return 0 when no snapshots exist", async () => {
      const mgr = new BackupManager(defaultConfig(), logPath);
      // Ensure directory exists but is empty
      await mkdir(join(dir, "snapshots"), { recursive: true });
      const deleted = await mgr.cleanup();
      expect(deleted).toBe(0);
    });

    it("should reject pruneExpiredSnapshots outside allowedIoRoots", async () => {
      const snapshotDir = join(dir, "snapshots");
      await mkdir(snapshotDir, { recursive: true });
      const outsideRoot = await createTempDir();
      try {
        await expect(
          pruneExpiredSnapshots(snapshotDir, 0, 0, [outsideRoot]),
        ).rejects.toThrow();
      } finally {
        await rm(outsideRoot, { recursive: true, force: true });
      }
    });

    it("should skip pruning when snapshotDir is a symlink", async () => {
      const realTarget = join(dir, "real-snapshots");
      const linkDir = join(dir, "linked-snapshots");
      await mkdir(realTarget, { recursive: true });
      const sampleFile = join(realTarget, "2020-01-01T00-00-00-000Z_pg_drop_table_users.snapshot.json");
      await writeFile(sampleFile, "{}");
      try {
        await symlink(realTarget, linkDir, "junction");
      } catch {
        // Skip if OS/user lacks symlink/junction privilege
        return;
      }
      await expect(
        pruneExpiredSnapshots(linkDir, 0, 0, [dir]),
      ).rejects.toThrow(/Symlinks are strictly forbidden/);
      const deleted = await pruneExpiredSnapshots(linkDir, 0, 0);
      expect(deleted).toBe(0);
    });
  });

  // =========================================================================
  // getStats
  // =========================================================================

  describe("getStats", () => {
    it("should return stats for existing snapshots", async () => {
      const adapter = mockAdapter();
      const mgr = new BackupManager(defaultConfig(), logPath);

      await mgr.createSnapshot(
        "pg_drop_table",
        { table: "users" },
        "req-s1",
        adapter,
      );

      await mgr.flush();
      const stats = await mgr.getStats();
      expect(stats.count).toBe(1);
      expect(stats.totalSizeKB).toBeGreaterThanOrEqual(0);
      expect(stats.oldestAge).toBeDefined();
    });

    it("should return zeros when no snapshots", async () => {
      const mgr = new BackupManager(defaultConfig(), logPath);
      const stats = await mgr.getStats();
      expect(stats.count).toBe(0);
      expect(stats.totalSizeKB).toBe(0);
      expect(stats.oldestAge).toBeUndefined();
    });
  });

  // =========================================================================
  // Edge cases
  // =========================================================================

  describe("edge cases", () => {
    it("should handle corrupt snapshot files in listSnapshots", async () => {
      const mgr = new BackupManager(defaultConfig(), logPath);
      const snapshotDir = join(dir, "snapshots");
      await mkdir(snapshotDir, { recursive: true });

      // Write a corrupt file
      await writeFile(
        join(snapshotDir, "corrupt.snapshot.json"),
        "NOT VALID JSON{{{",
        "utf-8",
      );

      const snapshots = await mgr.listSnapshots();
      expect(snapshots).toEqual([]);
    });

    it("should ignore non-snapshot files in directory", async () => {
      const adapter = mockAdapter();
      const mgr = new BackupManager(defaultConfig(), logPath);

      await mgr.createSnapshot(
        "pg_drop_table",
        { table: "t" },
        "req-x",
        adapter,
      );

      // Write a non-snapshot file
      await mgr.flush();
      const snapshotDir = join(dir, "snapshots");
      await writeFile(join(snapshotDir, "notes.txt"), "hello", "utf-8");

      const snapshots = await mgr.listSnapshots();
      expect(snapshots).toHaveLength(1);
    });

    it("should handle data capture failure gracefully", async () => {
      const execMock = vi.fn().mockRejectedValueOnce(new Error("query failed"));
      const adapter = mockAdapter({
        executeQuery: execMock,
      });
      const mgr = new BackupManager(
        defaultConfig({ includeData: true }),
        logPath,
      );

      const filename = await mgr.createSnapshot(
        "pg_drop_table",
        { table: "users" },
        "req-data-err",
        adapter,
      );

      expect(filename).toBeDefined();
      await mgr.flush();
      const snapshot = await mgr.getSnapshot(filename!);
      expect(snapshot!.metadata.type).toBe("ddl");
      expect(snapshot!.data).toBeUndefined();
    });

    it("should handle schema drop when object enumeration fails", async () => {
      const adapter = mockAdapter({
        executeQuery: vi.fn().mockRejectedValue(new Error("perm denied")),
      });
      const mgr = new BackupManager(defaultConfig(), logPath);

      const filename = await mgr.createSnapshot(
        "pg_drop_schema",
        { schema: "gone" },
        "req-enum-err",
        adapter,
      );

      expect(filename).toBeDefined();
      await mgr.flush();
      const snapshot = await mgr.getSnapshot(filename!);
      expect(snapshot!.ddl).toContain("Could not enumerate schema objects");
    });

    it("should not invoke onWriteSuccess pruning callback when async write fails", async () => {
      const stderrSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      const onWriteSuccess = vi.fn().mockResolvedValue(undefined);
      const pendingWrites = new Set<Promise<void>>();
      const invalidDir = join(dir, "missing-dir-does-not-exist");

      try {
        await queueCompressedSnapshotWrite(
          invalidDir,
          "fail.snapshot.json.gz",
          {
            metadata: {
              timestamp: new Date().toISOString(),
              tool: "pg_drop_table",
              target: "users",
              schema: "public",
              type: "ddl",
              requestId: "req-fail-prune",
              sizeBytes: 0,
            },
            ddl: "CREATE TABLE users (id INT);",
          },
          pendingWrites,
          undefined,
          onWriteSuccess,
        );
        await Promise.all([...pendingWrites]);
        expect(onWriteSuccess).not.toHaveBeenCalled();
      } finally {
        stderrSpy.mockRestore();
      }
    });

    it("should prune excess snapshots only after async write completes", async () => {
      const adapter = mockAdapter();
      const mgr = new BackupManager(defaultConfig({ maxCount: 1 }), logPath);

      await mgr.createSnapshot("pg_drop_table", { table: "t1" }, "req-p1", adapter);
      await mgr.flush();
      await mgr.createSnapshot("pg_drop_table", { table: "t2" }, "req-p2", adapter);
      await mgr.flush();

      const snapshots = await mgr.listSnapshots();
      expect(snapshots).toHaveLength(1);
    });

    it("should invoke onRemaining(0) when snapshot directory is empty", async () => {
      const emptyDir = join(dir, "empty-snapshots");
      await mkdir(emptyDir, { recursive: true });
      const onRemaining = vi.fn();
      const pruned = await pruneExpiredSnapshots(
        emptyDir,
        7,
        10,
        [dir],
        onRemaining,
      );
      expect(pruned).toBe(0);
      expect(onRemaining).toHaveBeenCalledWith(0);
    });

    it("should return accurate stats when allowedIoRoots is configured", async () => {
      const adapter = mockAdapter();
      const mgr = new BackupManager(defaultConfig(), logPath, [dir]);

      await mgr.createSnapshot("pg_drop_table", { table: "users" }, "req-stats-io", adapter);
      await mgr.flush();

      const stats = await mgr.getStats();
      expect(stats.count).toBe(1);
      expect(stats.totalSizeKB).toBeGreaterThanOrEqual(0);
      expect(stats.oldestAge).toBeDefined();
    });

    it("should return null for snapshot metadata sidecar exceeding 64 levels of JSON nesting without calling JSON.parse", async () => {
      const snapshotDir = join(dir, "snapshots");
      await mkdir(snapshotDir, { recursive: true });
      const filename = "2026-12-29T00-00-00-000Z_pg_drop_table_users.snapshot.json.gz";
      const deepJson = JSON.stringify({
        timestamp: "2026-12-29T00:00:00.000Z",
        tool: "pg_drop_table",
        target: "users",
        schema: "public",
        type: "ddl",
        requestId: "req-deep",
        sizeBytes: 0,
      }).slice(0, -1) + `,"nested":${"[".repeat(70)}${"]".repeat(70)}}`;
      await writeFile(getSnapshotMetaPath(join(snapshotDir, filename)), deepJson, "utf-8");

      const parseSpy = vi.spyOn(JSON, "parse");
      try {
        const result = await readSnapshotMetadataSidecar(snapshotDir, filename, [dir]);
        expect(result).toBeNull();
        expect(parseSpy).not.toHaveBeenCalled();
      } finally {
        parseSpy.mockRestore();
      }
    });
  });
});
