/**
 * postgres-mcp — MCP Progress Result Streaming Utility (`A5`)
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

  const safeChunkSize = Math.min(
    Math.max(1, Math.trunc(chunkSize)),
    MAX_STREAM_CHUNK_SIZE,
  );
  const total = rows.length;
  if (total === 0) {
    await sendProgress(
      progressCtx,
      0,
      0,
      JSON.stringify({ chunkIndex: 0, rows: [] }),
    );
    return { streamed: true, chunksEmitted: 1 };
  }

  const chunks: {
    chunkIndex: number;
    delivered: number;
    rows: readonly Record<string, unknown>[];
  }[] = [];
  for (let offset = 0; offset < total; offset += safeChunkSize) {
    const slice = rows.slice(offset, offset + safeChunkSize);
    chunks.push({
      chunkIndex: chunks.length,
      delivered: Math.min(offset + slice.length, total),
      rows: slice,
    });
  }

  await runSequential(chunks, async (c) => {
    await sendProgress(
      progressCtx,
      c.delivered,
      total,
      JSON.stringify({ chunkIndex: c.chunkIndex, rows: c.rows }),
    );
  });

  return { streamed: true, chunksEmitted: chunks.length };
}
