/**
 * Unit tests for Code Mode performance wrappers (`parseDurationToSeconds`,
 * `longRunningQueries` / `runningQueries` with `PostgresInterval` objects,
 * string durations, and `truncated: true` propagation).
 */

import { describe, expect, it, vi } from "vitest";
import { createGroupApi } from "../api/group-api.js";
import { parseDurationToSeconds } from "../api/performance-wrappers.js";
import type { PostgresAdapter } from "../../adapters/postgresql/postgres-adapter.js";
import type { ToolDefinition, ToolGroup } from "../../types/index.js";

function createMockAdapter(): PostgresAdapter {
  return {
    createContext: vi.fn(() => ({ requestId: "req-1" })),
    getConnectedDatabaseName: vi.fn(() => "postgres"),
  } as unknown as PostgresAdapter;
}

describe("parseDurationToSeconds", () => {
  it("parses HH:MM:SS.ms and day-prefixed strings", () => {
    expect(parseDurationToSeconds("00:05:12.5")).toBeCloseTo(312.5);
    expect(parseDurationToSeconds("2 days 01:00:00")).toBe(176400);
    expect(parseDurationToSeconds("-00:00:10")).toBe(-10);
    expect(parseDurationToSeconds("invalid")).toBeNull();
  });

  it("parses PostgresInterval objects and toPostgres() fallbacks", () => {
    expect(
      parseDurationToSeconds({ minutes: 5, seconds: 12, milliseconds: 345 }),
    ).toBeCloseTo(312.345);
    expect(parseDurationToSeconds({ days: 1, hours: 2 })).toBe(93600);
    expect(
      parseDurationToSeconds({ toPostgres: () => "00:01:30" }),
    ).toBe(90);
    expect(parseDurationToSeconds(null)).toBeNull();
    expect(parseDurationToSeconds({})).toBeNull();
  });
});

describe("longRunningQueries / runningQueries wrapper", () => {
  it("matches PostgresInterval objects and string durations, and propagates truncated", async () => {
    const adapter = createMockAdapter();
    const statActivityTool: ToolDefinition = {
      name: "pg_stat_activity",
      description: "activity",
      group: "performance" as ToolGroup,
      inputSchema: {},
      handler: vi.fn(async () => ({
        connections: [
          { pid: 1, duration: { minutes: 2, seconds: 0 } },
          { pid: 2, duration: "00:00:10" },
          { pid: 3, duration: { seconds: 2 } },
          { pid: 4, duration: { seconds: -10 } },
        ],
        truncated: true,
      })),
    };
    const api = createGroupApi(adapter, "performance", [statActivityTool]);
    const res = (await api["longRunningQueries"]?.(5)) as {
      longRunningQueries: { pid: number }[];
      count: number;
      threshold: string;
      truncated?: boolean;
    };
    expect(res.count).toBe(2);
    expect(res.longRunningQueries.map((r) => r.pid)).toEqual([1, 2]);
    expect(res.threshold).toBe("5 seconds");
    expect(res.truncated).toBe(true);

    const aliasRes = (await api["runningQueries"]?.({ seconds: 60 })) as {
      count: number;
      longRunningQueries: { pid: number }[];
    };
    expect(aliasRes.count).toBe(1);
    expect(aliasRes.longRunningQueries.map((r) => r.pid)).toEqual([1]);
  });
});
