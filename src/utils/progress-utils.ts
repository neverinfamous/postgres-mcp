/**
 * postgres-mcp - Progress Notification Utilities
 *
 * Utilities for sending MCP progress notifications during long-running operations.
 * Follows MCP 2026-07-28 specification for notifications/progress.
 */

import type { RequestContext } from "../types/index.js";
import { stripUnsafeControlChars } from "./log-sanitizer.js";
import { isRecord } from "./type-guards.js";

/** Minimal structural interface for servers capable of sending progress notifications */
export interface ProgressNotificationServer {
  server: {
    notification: (notification: {
      method: "notifications/progress";
      params: {
        progressToken: string | number;
        progress: number;
        total?: number;
        message?: string;
      };
    }) => Promise<void>;
  };
}

function isProgressServer(val: unknown): val is ProgressNotificationServer {
  if (!isRecord(val)) return false;
  const inner = val["server"];
  return isRecord(inner) && typeof inner["notification"] === "function";
}

/** Context required to send progress notifications */
export interface ProgressContext {
  /** MCP Server instance for sending notifications */
  server?: ProgressNotificationServer;
  /** Request-scoped notification sender (sets relatedRequestId on Streamable HTTP) */
  sendNotification?: RequestContext["sendNotification"];
  /** Progress token from request _meta (if client requested progress) */
  progressToken?: string | number;
  /** Abort signal for request cancellation */
  signal?: AbortSignal;
}

/**
 * Build a ProgressContext from RequestContext if progress fields are available.
 * Returns undefined if the context doesn't have progress support.
 */
export function buildProgressContext(
  ctx: RequestContext | undefined,
): ProgressContext | undefined {
  if (ctx?.progressToken === undefined) {
    return undefined;
  }
  const hasSender = typeof ctx.sendNotification === "function";
  const hasServer = ctx.server !== undefined && isProgressServer(ctx.server);
  if (!hasSender && !hasServer) {
    return undefined;
  }
  return {
    ...(hasServer && isProgressServer(ctx.server) ? { server: ctx.server } : {}),
    ...(hasSender && ctx.sendNotification !== undefined
      ? { sendNotification: ctx.sendNotification }
      : {}),
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    progressToken: ctx.progressToken,
  };
}

/**
 * Send a progress notification to the client.
 *
 * Only sends if a progressToken was provided in the original request.
 * Prefers request-scoped `sendNotification` so Streamable HTTP attaches
 * `relatedRequestId` and delivers progress frames inline on the active
 * POST response SSE stream before the final tool result.
 */
export async function sendProgress(
  ctx: ProgressContext | undefined,
  progress: number,
  total?: number,
  message?: string,
  options?: { throwOnError?: boolean },
): Promise<void> {
  if (ctx?.progressToken === undefined) return;
  if (ctx.signal?.aborted === true) {
    if (options?.throwOnError === true) {
      throw new Error("Operation cancelled by client");
    }
    return;
  }

  if (!Number.isFinite(progress) || (total !== undefined && !Number.isFinite(total))) {
    if (options?.throwOnError === true) {
      throw new RangeError("Progress and total values must be finite numbers");
    }
    return;
  }

  const sanitizedMessage =
    message !== undefined ? stripUnsafeControlChars(message).trim() : undefined;

  try {
    const notification = {
      method: "notifications/progress" as const,
      params: {
        progressToken: ctx.progressToken,
        progress,
        ...(total !== undefined && { total }),
        ...(sanitizedMessage !== undefined &&
          sanitizedMessage !== "" && { message: sanitizedMessage }),
      },
    };

    if (ctx.sendNotification !== undefined) {
      await ctx.sendNotification(notification);
    } else if (ctx.server !== undefined) {
      await ctx.server.server.notification(notification);
    }
  } catch (error: unknown) {
    if (options?.throwOnError === true) {
      throw error;
    }
    // Non-critical: progress notifications are best-effort
  }
}

/**
 * Create a throttled progress reporter for batch/loop operations.
 */
export function createBatchProgressReporter(
  ctx: ProgressContext | undefined,
  total: number,
  throttle = 10,
): (current: number, message?: string) => Promise<void> {
  if (ctx === undefined || !Number.isFinite(total) || total <= 0) {
    return () => Promise.resolve();
  }
  const step = Number.isFinite(throttle) ? Math.max(1, Math.trunc(throttle)) : 10;
  let lastReported = 0;

  return async (current: number, message?: string) => {
    if (!Number.isFinite(current) || current <= lastReported) {
      return;
    }
    if (current - lastReported >= step || current >= total) {
      lastReported = current;
      await sendProgress(ctx, current, total, message);
    }
  };
}
