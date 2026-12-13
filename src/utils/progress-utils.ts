/**
 * postgres-mcp - Progress Notification Utilities
 *
 * Utilities for sending MCP progress notifications during long-running operations.
 * Follows MCP 2025-11-25 specification for notifications/progress.
 */

import type { RequestContext } from "../types/index.js";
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
): Promise<void> {
  if (ctx?.progressToken === undefined) return;

  try {
    const notification = {
      method: "notifications/progress" as const,
      params: {
        progressToken: ctx.progressToken,
        progress,
        ...(total !== undefined && { total }),
        ...(message !== undefined && message !== "" && { message }),
      },
    };

    if (ctx.sendNotification !== undefined) {
      await ctx.sendNotification(notification);
    } else if (ctx.server !== undefined) {
      await ctx.server.server.notification(notification);
    }
  } catch {
    // Non-critical: progress notifications are best-effort
  }
}
