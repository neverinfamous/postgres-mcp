/**
 * postgres-mcp — MCP Progress Result Streaming Utility
 *
 * Streams large query result sets incrementally via MCP `notifications/progress`
 * chunks when the caller supplies `stream: true` and a `progressToken`.
 */

import { runSequential } from "./async-helpers.js";
import { sendProgress, type ProgressContext } from "./progress-utils.js";

export const STREAM_CHUNK_SIZE = 10;
const MAX_STREAM_CHUNK_SIZE = 500;

export interface StreamRowsOutcome {
  readonly streamed: boolean;
  readonly chunksEmitted: number;
}

/**
 * Stream rows in bounded JSON progress notification frames.
 * Gracefully returns `{ streamed: false, chunksEmitted: 0 }` when the client
 * did not provide an MCP `progressToken`.
 */
export async function streamResultRows(
  progressCtx: ProgressContext | undefined,
  rows: readonly Record<string, unknown>[],
  chunkSize = STREAM_CHUNK_SIZE,
): Promise<StreamRowsOutcome> {
  if (progressCtx?.progressToken === undefined) {
    return { streamed: false, chunksEmitted: 0 };
  }
  if (progressCtx.signal?.aborted === true) {
    throw new Error("Query streaming cancelled by client");
  }

  const effectiveChunkSize = Number.isFinite(chunkSize)
    ? chunkSize
    : STREAM_CHUNK_SIZE;
  const safeChunkSize = Math.min(
    Math.max(1, Math.trunc(effectiveChunkSize)),
    MAX_STREAM_CHUNK_SIZE,
  );
  const total = rows.length;
  if (total === 0) {
    await sendProgress(
      progressCtx,
      0,
      0,
      JSON.stringify({ chunkIndex: 0, rows: [] }),
      { throwOnError: true },
    );
    return { streamed: true, chunksEmitted: 1 };
  }

  const chunkCount = Math.ceil(total / safeChunkSize);
  await runSequential(
    Array.from({ length: chunkCount }, (_, i) => i),
    async (chunkIndex) => {
      if (progressCtx.signal?.aborted === true) {
        throw new Error("Query streaming cancelled by client");
      }
      const offset = chunkIndex * safeChunkSize;
      const slice = rows.slice(offset, offset + safeChunkSize);
      const delivered = Math.min(offset + slice.length, total);
      await sendProgress(
        progressCtx,
        delivered,
        total,
        JSON.stringify({ chunkIndex, rows: slice }),
        { throwOnError: true },
      );
    },
  );

  return { streamed: true, chunksEmitted: chunkCount };
}
