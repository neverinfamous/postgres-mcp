/**
 * postgres-mcp - Execution-Scoped Code Mode Progress Context
 *
 * Propagates request-scoped progress notification capabilities (progressToken,
 * sendNotification, server, signal) into `pg_execute_code` sandbox callbacks
 * via AsyncLocalStorage; `isCodeMode: true` tagging is applied by the caller/API layer.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { RequestContext } from "../types/index.js";

export interface CodeModeProgressState {
  server?: unknown;
  sendNotification?: RequestContext["sendNotification"];
  progressToken?: string | number;
  signal?: AbortSignal;
}

const progressStorage = new AsyncLocalStorage<CodeModeProgressState>();

export function runInCodeModeProgressContext<T>(
  context: RequestContext | undefined,
  fn: () => T,
): T {
  if (context === undefined) {
    return fn();
  }
  const state: CodeModeProgressState = {
    ...(context.server !== undefined ? { server: context.server } : {}),
    ...(context.sendNotification !== undefined
      ? { sendNotification: context.sendNotification }
      : {}),
    ...(context.progressToken !== undefined
      ? { progressToken: context.progressToken }
      : {}),
    ...(context.signal !== undefined ? { signal: context.signal } : {}),
  };
  return progressStorage.run(state, fn);
}

export function getCodeModeProgressContext(): CodeModeProgressState | undefined {
  return progressStorage.getStore();
}
