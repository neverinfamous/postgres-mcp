/**
 * PostgreSQL Monitoring — Resource Usage Analysis
 */

import { z } from "zod";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";

import { readOnly } from "../../../../utils/annotations.js";
import { asNumber } from "../../../../utils/type-guards.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  SystemHealthSchemaBase,
  SystemHealthOutputSchema,
} from "../../schemas/index.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";

function getHitRateAnalysis(rate: number | null, type: string): string {
  if (rate === null) {
    return `No ${type} activity recorded yet - run some queries first`;
  }
  if (rate >= 99) {
    return `Excellent (${rate.toFixed(2)}%) - nearly all ${type} data served from cache`;
  }
  if (rate >= 95) {
    return `Good (${rate.toFixed(2)}%) - most ${type} reads from cache`;
  }
  if (rate >= 80) {
    return `Fair (${rate.toFixed(2)}%) - consider increasing shared_buffers`;
  }
  return `Poor (${rate.toFixed(2)}%) - significant disk I/O; increase shared_buffers or optimize queries`;
}

async function fetchSystemHealthQueries(
  adapter: PostgresAdapter,
  isPg17Plus: boolean,
): Promise<{
  bgWriterRaw: Record<string, unknown> | undefined;
  checkpointsRaw: Record<string, unknown> | undefined;
  connectionRows: Record<string, unknown>[];
  bufferData: Record<string, unknown> | undefined;
  activityRaw: Record<string, unknown> | undefined;
}> {
  const [bgWriter, checkpoints, connections, buffers, activity] =
    await Promise.all([
      // [BOUNDARY]: PG 17+ (`server_version_num >= 170000`) moved checkpoint counters from `pg_stat_bgwriter` to `pg_stat_checkpointer`.
      isPg17Plus
        ? adapter.executeQuery(`
            SELECT buffers_clean, maxwritten_clean, buffers_alloc
            FROM pg_stat_bgwriter
          `)
        : adapter.executeQuery(`
            SELECT buffers_checkpoint, buffers_clean, buffers_backend,
                   maxwritten_clean, buffers_alloc
            FROM pg_stat_bgwriter
          `),
      isPg17Plus
        ? adapter.executeQuery(`
            SELECT num_timed as checkpoints_timed,
                   num_requested as checkpoints_req,
                   write_time as checkpoint_write_time,
                   sync_time as checkpoint_sync_time,
                   buffers_written as buffers_checkpoint
            FROM pg_stat_checkpointer
          `)
        : adapter.executeQuery(`
            SELECT checkpoints_timed, checkpoints_req,
                   checkpoint_write_time, checkpoint_sync_time
            FROM pg_stat_bgwriter
          `),
      adapter.executeQuery(`
        SELECT state, wait_event_type, wait_event, count(*) as count
        FROM pg_stat_activity
        WHERE backend_type = 'client backend' AND datname = current_database()
        GROUP BY state, wait_event_type, wait_event
      `),
      adapter.executeQuery(`
        SELECT sum(heap_blks_read) as heap_reads,
               sum(heap_blks_hit) as heap_hits,
               sum(idx_blks_read) as index_reads,
               sum(idx_blks_hit) as index_hits
        FROM pg_statio_user_tables
      `),
      adapter.executeQuery(`
        SELECT count(*) FILTER (WHERE state = 'active') as active_queries,
               count(*) FILTER (WHERE state = 'idle') as idle_connections,
               count(*) FILTER (WHERE wait_event_type = 'Lock') as lock_waiting,
               count(*) FILTER (WHERE wait_event_type = 'IO') as io_waiting
        FROM pg_stat_activity
        WHERE backend_type = 'client backend' AND datname = current_database()
      `),
    ]);

  return {
    bgWriterRaw: bgWriter.rows?.[0],
    checkpointsRaw: checkpoints.rows?.[0],
    connectionRows: connections.rows ?? [],
    bufferData: buffers.rows?.[0],
    activityRaw: activity.rows?.[0],
  };
}

function coerceHealthMetrics(data: {
  bgWriterRaw: Record<string, unknown> | undefined;
  checkpointsRaw: Record<string, unknown> | undefined;
  connectionRows: Record<string, unknown>[];
  bufferData: Record<string, unknown> | undefined;
  activityRaw: Record<string, unknown> | undefined;
}): Record<string, unknown> {
  const heapHits = Number(data.bufferData?.["heap_hits"] ?? 0);
  const heapReads = Number(data.bufferData?.["heap_reads"] ?? 0);
  const indexHits = Number(data.bufferData?.["index_hits"] ?? 0);
  const indexReads = Number(data.bufferData?.["index_reads"] ?? 0);
  const heapHitRate = heapHits + heapReads > 0 ? (heapHits / (heapHits + heapReads)) * 100 : null;
  const indexHitRate = indexHits + indexReads > 0 ? (indexHits / (indexHits + indexReads)) * 100 : null;

  const coercedBgWriter = data.bgWriterRaw
    ? {
        buffers_clean: asNumber(data.bgWriterRaw["buffers_clean"]),
        maxwritten_clean: asNumber(data.bgWriterRaw["maxwritten_clean"]),
        buffers_alloc: asNumber(data.bgWriterRaw["buffers_alloc"]),
        ...(data.bgWriterRaw["buffers_checkpoint"] !== undefined && { buffers_checkpoint: asNumber(data.bgWriterRaw["buffers_checkpoint"]) }),
        ...(data.bgWriterRaw["buffers_backend"] !== undefined && { buffers_backend: asNumber(data.bgWriterRaw["buffers_backend"]) }),
      }
    : undefined;
  const coercedCheckpoints = data.checkpointsRaw
    ? {
        checkpoints_timed: asNumber(data.checkpointsRaw["checkpoints_timed"]),
        checkpoints_req: asNumber(data.checkpointsRaw["checkpoints_req"]),
        checkpoint_write_time: asNumber(data.checkpointsRaw["checkpoint_write_time"]),
        checkpoint_sync_time: asNumber(data.checkpointsRaw["checkpoint_sync_time"]),
        ...(data.checkpointsRaw["buffers_checkpoint"] !== undefined && { buffers_checkpoint: asNumber(data.checkpointsRaw["buffers_checkpoint"]) }),
      }
    : undefined;
  const coercedActivity = data.activityRaw
    ? {
        active_queries: asNumber(data.activityRaw["active_queries"]),
        idle_connections: asNumber(data.activityRaw["idle_connections"]),
        lock_waiting: asNumber(data.activityRaw["lock_waiting"]),
        io_waiting: asNumber(data.activityRaw["io_waiting"]),
      }
    : undefined;

  return {
    success: true,
    backgroundWriter: coercedBgWriter,
    checkpoints: coercedCheckpoints,
    connectionDistribution: data.connectionRows.map((row) => ({ ...row, count: asNumber(row["count"]) })),
    bufferUsage: {
      heap_reads: heapReads, heap_hits: heapHits, index_reads: indexReads, index_hits: indexHits,
      heapHitRate: heapHitRate !== null ? heapHitRate.toFixed(2) + "%" : "N/A",
      indexHitRate: indexHitRate !== null ? indexHitRate.toFixed(2) + "%" : "N/A",
    },
    activity: coercedActivity,
    analysis: {
      heapCachePerformance: getHitRateAnalysis(heapHitRate, "heap"),
      indexCachePerformance: getHitRateAnalysis(indexHitRate, "index"),
      checkpointPressure: (coercedCheckpoints?.checkpoints_req ?? 0) > (coercedCheckpoints?.checkpoints_timed ?? 0) ? "HIGH - More forced checkpoints than scheduled" : "Normal",
      ioPattern: (coercedActivity?.io_waiting ?? 0) > 0 ? "Some queries waiting on I/O" : "No I/O wait bottlenecks detected",
      lockContention: (coercedActivity?.lock_waiting ?? 0) > 0 ? `${String(coercedActivity?.lock_waiting ?? 0)} queries waiting on locks` : "No lock contention",
    },
  };
}

export function createSystemHealthTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_system_health",
    description:
      "Analyze current system health and resource usage including CPU, memory, and I/O patterns.",
    group: "monitoring",
    inputSchema: SystemHealthSchemaBase,
    outputSchema: SystemHealthOutputSchema,
    annotations: readOnly("Resource Usage Analysis"),
    icons: getToolIcons("monitoring", readOnly("Resource Usage Analysis")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        z.object({}).strict().parse(params ?? {});
        const versionResult = await adapter.executeQuery(
          `SELECT current_setting('server_version_num')::int as version_num`,
        );
        const versionNum = Number(
          versionResult.rows?.[0]?.["version_num"] ?? 0,
        );
        const data = await fetchSystemHealthQueries(
          adapter,
          versionNum >= 170000,
        );
        return coerceHealthMetrics(data);
      } catch (err) {
        return formatHandlerErrorResponse(err, {
          tool: "pg_system_health",
        });
      }
    },
  };
}
