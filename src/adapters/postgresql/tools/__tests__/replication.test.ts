/**
 * postgres-mcp - Replication Tools Unit Tests
 *
 * Tests all 7 tools in the `replication` group including moved tools
 * (`pg_replication_status`, `pg_recovery_status`) and 5 new PG-native
 * replication/WAL/logical tools with credential redaction.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { getReplicationTools } from "../replication/index.js";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  createMockPostgresAdapter,
  createMockRequestContext,
} from "../../../../__tests__/mocks/index.js";

describe("getReplicationTools", () => {
  let mockAdapter: ReturnType<typeof createMockPostgresAdapter>;
  let tools: ReturnType<typeof getReplicationTools>;
  let mockContext: ReturnType<typeof createMockRequestContext>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter = createMockPostgresAdapter();
    tools = getReplicationTools(mockAdapter as unknown as PostgresAdapter);
    mockContext = createMockRequestContext();
  });

  const findTool = (name: string) => {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new Error(`Tool ${name} not found`);
    return tool;
  };

  it("should return 7 read-only replication tools", () => {
    expect(tools).toHaveLength(7);
    const names = tools.map((t) => t.name);
    expect(names).toEqual([
      "pg_replication_status",
      "pg_recovery_status",
      "pg_replication_lag",
      "pg_replication_slots",
      "pg_wal_status",
      "pg_wal_receiver",
      "pg_logical_replication",
    ]);
    for (const tool of tools) {
      expect(tool.group).toBe("replication");
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.openWorldHint).toBe(false);
    }
  });

  describe("pg_replication_status", () => {
    it("should detect primary role with replicas", async () => {
      mockAdapter.executeQuery
        .mockResolvedValueOnce({ rows: [{ is_replica: false }] })
        .mockResolvedValueOnce({
          rows: [
            {
              client_addr: "192.168.1.100",
              state: "streaming",
              sent_lsn: "0/3000000",
            },
          ],
        });

      const result = (await findTool("pg_replication_status").handler(
        {},
        mockContext,
      )) as { role: string; replicas: unknown[] };
      expect(result.role).toBe("primary");
      expect(result.replicas).toHaveLength(1);
    });

    it("should detect replica role with lag info", async () => {
      mockAdapter.executeQuery
        .mockResolvedValueOnce({ rows: [{ is_replica: true }] })
        .mockResolvedValueOnce({
          rows: [
            {
              replay_lag: "00:00:05",
              receive_lsn: "0/3000000",
              replay_lsn: "0/2800000",
            },
          ],
        });

      const result = (await findTool("pg_replication_status").handler(
        {},
        mockContext,
      )) as { role: string; replay_lag: string };
      expect(result.role).toBe("replica");
      expect(result).toHaveProperty("replay_lag");
    });

    it("should return structured error on DB failure", async () => {
      mockAdapter.executeQuery.mockRejectedValueOnce(
        new Error("connection refused"),
      );
      const result = (await findTool("pg_replication_status").handler(
        {},
        mockContext,
      )) as { success: boolean; error: string };
      expect(result.success).toBe(false);
      expect(result.error).toContain("connection refused");
    });
  });

  describe("pg_recovery_status", () => {
    it("should detect primary and replica modes", async () => {
      mockAdapter.executeQuery.mockResolvedValueOnce({
        rows: [{ in_recovery: false, last_replay_timestamp: null }],
      });
      const primaryRes = (await findTool("pg_recovery_status").handler(
        {},
        mockContext,
      )) as { in_recovery: boolean };
      expect(primaryRes.in_recovery).toBe(false);

      mockAdapter.executeQuery.mockResolvedValueOnce({
        rows: [
          { in_recovery: true, last_replay_timestamp: "2026-01-01T00:00:00Z" },
        ],
      });
      const replicaRes = (await findTool("pg_recovery_status").handler(
        {},
        mockContext,
      )) as { in_recovery: boolean };
      expect(replicaRes.in_recovery).toBe(true);
    });
  });

  describe("pg_replication_lag", () => {
    it("should return primary replicas lag summary", async () => {
      mockAdapter.executeQuery
        .mockResolvedValueOnce({ rows: [{ is_replica: false }] })
        .mockResolvedValueOnce({
          rows: [
            {
              application_name: "standby-1",
              state: "streaming",
              replay_lag_bytes: 1024,
            },
          ],
        });

      const result = (await findTool("pg_replication_lag").handler(
        { applicationName: "standby-1" },
        mockContext,
      )) as { role: string; replicas: unknown[]; maxReplayLagBytes: number };
      expect(result.role).toBe("primary");
      expect(result.replicas).toHaveLength(1);
      expect(result.maxReplayLagBytes).toBe(1024);
    });

    it("should return replica lag info when in recovery", async () => {
      mockAdapter.executeQuery
        .mockResolvedValueOnce({ rows: [{ is_replica: true }] })
        .mockResolvedValueOnce({
          rows: [
            {
              receive_lsn: "0/5000000",
              replay_lsn: "0/4000000",
              replay_lag_bytes: 16777216,
              replay_lag_seconds: 1.5,
            },
          ],
        });

      const result = (await findTool("pg_replication_lag").handler(
        {},
        mockContext,
      )) as { role: string; maxReplayLagBytes: number };
      expect(result.role).toBe("replica");
      expect(result.maxReplayLagBytes).toBe(16777216);
    });
  });

  describe("pg_replication_slots", () => {
    it("should return slots with active/inactive counts", async () => {
      mockAdapter.executeQuery.mockResolvedValueOnce({
        rows: [
          {
            slot_name: "slot_a",
            slot_type: "physical",
            active: true,
            retained_wal_bytes: 0,
          },
          {
            slot_name: "slot_b",
            slot_type: "logical",
            active: false,
            retained_wal_bytes: 1048576,
          },
        ],
      });

      const result = (await findTool("pg_replication_slots").handler(
        {},
        mockContext,
      )) as { count: number; activeCount: number; inactiveCount: number };
      expect(result.count).toBe(2);
      expect(result.activeCount).toBe(1);
      expect(result.inactiveCount).toBe(1);
    });
  });

  describe("pg_wal_status", () => {
    it("should return WAL position, walStats, and archiverStats", async () => {
      mockAdapter.executeQuery
        .mockResolvedValueOnce({ rows: [{ is_replica: false }] })
        .mockResolvedValueOnce({
          rows: [
            {
              current_lsn: "0/6000000",
              current_wal_file: "000000010000000000000006",
            },
          ],
        })
        .mockResolvedValueOnce({
          rows: [{ wal_records: 500, wal_bytes: 65536 }],
        })
        .mockResolvedValueOnce({
          rows: [{ archived_count: 12, failed_count: 0 }],
        });

      const result = (await findTool("pg_wal_status").handler(
        {},
        mockContext,
      )) as {
        role: string;
        currentLsn: string;
        walStats: Record<string, unknown>;
        archiverStats: Record<string, unknown>;
      };
      expect(result.role).toBe("primary");
      expect(result.currentLsn).toBe("0/6000000");
      expect(result.walStats.wal_records).toBe(500);
      expect(result.archiverStats.archived_count).toBe(12);
    });

    it("should surface warnings when pg_stat_wal or pg_stat_archiver rejects", async () => {
      mockAdapter.executeQuery
        .mockResolvedValueOnce({ rows: [{ is_replica: false }] })
        .mockResolvedValueOnce({
          rows: [{ current_lsn: "0/6000000", current_wal_file: "000000010000000000000006" }],
        })
        .mockRejectedValueOnce(new Error("permission denied for view pg_stat_wal"))
        .mockRejectedValueOnce(new Error("relation pg_stat_archiver does not exist"));

      const result = (await findTool("pg_wal_status").handler(
        {},
        mockContext,
      )) as {
        success: boolean;
        walStats: null;
        archiverStats: null;
        warnings?: string[];
      };
      expect(result.success).toBe(true);
      expect(result.walStats).toBeNull();
      expect(result.archiverStats).toBeNull();
      expect(result.warnings).toHaveLength(2);
      expect(result.warnings?.[0]).toContain("walStats:");
      expect(result.warnings?.[1]).toContain("archiverStats:");
    });
  });

  describe("pg_wal_receiver", () => {
    it("should redact password credentials from conninfo", async () => {
      mockAdapter.executeQuery
        .mockResolvedValueOnce({ rows: [{ in_recovery: true }] })
        .mockResolvedValueOnce({
          rows: [
            {
              pid: 42,
              status: "streaming",
              conninfo:
                "host=primary.internal port=5432 user=repl password=supersecret sslmode=require",
            },
          ],
        });

      const result = (await findTool("pg_wal_receiver").handler(
        {},
        mockContext,
      )) as {
        inRecovery: boolean;
        configured: boolean;
        receiver: { conninfo: string };
      };
      expect(result.inRecovery).toBe(true);
      expect(result.configured).toBe(true);
      expect(result.receiver.conninfo).not.toContain("supersecret");
      expect(result.receiver.conninfo).toContain("[REDACTED]");
    });

    it("should return configured=false when not receiving WAL", async () => {
      mockAdapter.executeQuery
        .mockResolvedValueOnce({ rows: [{ in_recovery: false }] })
        .mockResolvedValueOnce({ rows: [] });
      const result = (await findTool("pg_wal_receiver").handler(
        {},
        mockContext,
      )) as { configured: boolean; receiver: null };
      expect(result.configured).toBe(false);
      expect(result.receiver).toBeNull();
    });
  });

  describe("pg_logical_replication", () => {
    it("should return publications and redact subscription passwords", async () => {
      mockAdapter.executeQuery
        .mockResolvedValueOnce({
          rows: [{ pubname: "pub_orders", puballtables: false }],
        })
        .mockResolvedValueOnce({
          rows: [{ pubname: "pub_orders", schemaname: "public", tablename: "orders" }],
        })
        .mockResolvedValueOnce({
          rows: [
            {
              subname: "sub_orders",
              subenabled: true,
              subconninfo:
                "postgresql://repl:mytopsecret@primary:5432/appdb",
            },
          ],
        })
        .mockResolvedValueOnce({ rows: [] });

      const result = (await findTool("pg_logical_replication").handler(
        {},
        mockContext,
      )) as {
        publications: unknown[];
        subscriptions: { subconninfo: string }[];
      };
      expect(result.publications).toHaveLength(1);
      expect(result.subscriptions).toHaveLength(1);
      expect(result.subscriptions[0]?.subconninfo).not.toContain("mytopsecret");
    });
  });
});
