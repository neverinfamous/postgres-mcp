/**
 * postgres-mcp - MCP Resource Subscription Manager
 *
 * Tracks session-scoped subscriptions for `postgres://health`, `postgres://schema`,
 * `postgres://tables`, and `postgres://table/{name}` with bounded caps and O(k)
 * reverse-index disconnect cleanup.
 */

import {
  ProtocolError,
  ProtocolErrorCode,
  type McpServer,
} from "@modelcontextprotocol/server";
import type { DdlTableTarget, SchemaChangeEvent } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";

import {
  TableSubscriptionIndex,
  mergePendingSchemaTargets,
} from "./subscription-index.js";

export { parseTableResourceTarget } from "./subscription-index.js";

export const MAX_SUBSCRIPTIONS_PER_SESSION = 64;
export const MAX_TOTAL_SUBSCRIPTIONS = 4096; // Also implicitly bounds distinct tracked URIs.
export const MAX_SUBSCRIPTION_URI_LENGTH = 2048;
export const DEFAULT_SCHEMA_DEBOUNCE_MS = 50;
export const DEFAULT_MAX_CONCURRENT_NOTIFICATIONS = 32;

export interface SubscriptionManagerOptions {
  debounceMs?: number | undefined;
  maxConcurrentNotifications?: number | undefined;
}

export class SubscriptionManager {
  private readonly primaryServer: McpServer | null;

  /** URI -> Set of subscribed session IDs */
  private readonly subscriptions = new Map<string, Set<string>>();

  /** Session ID -> Set of subscribed URIs (for O(k) disconnect cleanup) */
  private readonly sessionToUris = new Map<string, Set<string>>();

  /** Session ID -> connected SDK McpServer instance (for multi-session HTTP) */
  private readonly sessionServers = new Map<string, McpServer>();

  /** SDK McpServer -> Set of session IDs (for O(k) server shutdown cleanup) */
  private readonly serverToSessions = new Map<McpServer, Set<string>>();

  /** Reverse indexes for O(1) DDL dispatch on postgres://table/* URIs */
  private readonly tableIndex = new TableSubscriptionIndex();

  private totalSubscriptions = 0;
  private readonly debounceMs: number;
  private readonly maxConcurrentNotifications: number;
  private pendingSchemaTargets: Map<string, DdlTableTarget> | "all" | null =
    null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private readonly subscriptionChangeListeners = new Set<
    (uri: string, hasSubscribers: boolean) => void
  >();

  constructor(
    primaryServer: McpServer | null = null,
    options?: SubscriptionManagerOptions,
  ) {
    this.primaryServer = primaryServer;
    const rawDebounceMs = options?.debounceMs;
    this.debounceMs =
      typeof rawDebounceMs === "number" && Number.isFinite(rawDebounceMs)
        ? Math.max(0, Math.trunc(rawDebounceMs))
        : DEFAULT_SCHEMA_DEBOUNCE_MS;
    const rawMaxConcurrent = options?.maxConcurrentNotifications;
    this.maxConcurrentNotifications =
      typeof rawMaxConcurrent === "number" && Number.isFinite(rawMaxConcurrent)
        ? Math.max(1, Math.trunc(rawMaxConcurrent))
        : DEFAULT_MAX_CONCURRENT_NOTIFICATIONS;
  }

  public registerSessionServer(
    sessionId: string,
    sessionServer: McpServer,
  ): void {
    if (!sessionId) return;
    const prev = this.sessionServers.get(sessionId);
    if (prev !== undefined && prev !== sessionServer) {
      const prevSessions = this.serverToSessions.get(prev);
      if (prevSessions) {
        prevSessions.delete(sessionId);
        if (prevSessions.size === 0) {
          this.serverToSessions.delete(prev);
        }
      }
    }
    this.sessionServers.set(sessionId, sessionServer);
    let sessions = this.serverToSessions.get(sessionServer);
    if (!sessions) {
      sessions = new Set<string>();
      this.serverToSessions.set(sessionServer, sessions);
    }
    sessions.add(sessionId);
  }

  public unregisterSessionServer(sessionId: string): void {
    if (!sessionId) return;
    const server = this.sessionServers.get(sessionId);
    if (server !== undefined) {
      const sessions = this.serverToSessions.get(server);
      if (sessions) {
        sessions.delete(sessionId);
        if (sessions.size === 0) {
          this.serverToSessions.delete(server);
        }
      }
      this.sessionServers.delete(sessionId);
    }
  }

  public unregisterServer(sessionServer: McpServer): void {
    const sessions = this.serverToSessions.get(sessionServer);
    if (!sessions) return;
    for (const sessionId of [...sessions]) {
      if (!sessions.has(sessionId)) continue;
      this.unsubscribeSession(sessionId);
    }
    if (this.serverToSessions.get(sessionServer) === sessions) {
      this.serverToSessions.delete(sessionServer);
    }
  }

  public subscribe(uri: string, sessionId?: string): void {
    if (uri.length > MAX_SUBSCRIPTION_URI_LENGTH) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Subscription URI exceeds maximum length (${String(MAX_SUBSCRIPTION_URI_LENGTH)} chars)`,
      );
    }
    if (!sessionId) {
      logger.debug(
        `Subscription requested for ${sanitizeLogText(uri)} without sessionId; skipping stateless subscription`,
        { module: "RESOURCES" },
      );
      return;
    }

    const existingSessions = this.subscriptions.get(uri);
    if (existingSessions?.has(sessionId)) {
      return;
    }

    const sessionUris = this.sessionToUris.get(sessionId);
    if (sessionUris && sessionUris.size >= MAX_SUBSCRIPTIONS_PER_SESSION) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Maximum subscriptions per session reached (${String(MAX_SUBSCRIPTIONS_PER_SESSION)})`,
      );
    }
    if (this.totalSubscriptions >= MAX_TOTAL_SUBSCRIPTIONS) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Maximum total subscriptions reached (${String(MAX_TOTAL_SUBSCRIPTIONS)})`,
      );
    }

    let sessions = existingSessions;
    if (!sessions) {
      sessions = new Set<string>();
      this.subscriptions.set(uri, sessions);
      this.tableIndex.indexTableUri(uri);
    }
    sessions.add(sessionId);

    let uris = sessionUris;
    if (!uris) {
      uris = new Set<string>();
      this.sessionToUris.set(sessionId, uris);
    }
    uris.add(uri);
    this.totalSubscriptions++;
    if (sessions.size === 1) {
      this.emitSubscriptionChange(uri, true);
    }
    logger.debug(
      `Session ${sanitizeLogText(sessionId)} subscribed to ${sanitizeLogText(uri)}`,
      {
        module: "RESOURCES",
      },
    );
  }

  public unsubscribe(uri: string, sessionId?: string): void {
    if (!sessionId) return;
    const sessions = this.subscriptions.get(uri);
    if (!sessions?.has(sessionId)) return;

    sessions.delete(sessionId);
    if (this.totalSubscriptions > 0) this.totalSubscriptions--;
    const uris = this.sessionToUris.get(sessionId);
    if (uris) {
      uris.delete(uri);
      if (uris.size === 0) {
        this.sessionToUris.delete(sessionId);
      }
    }
    if (sessions.size === 0) {
      this.subscriptions.delete(uri);
      this.tableIndex.unindexTableUri(uri);
      this.emitSubscriptionChange(uri, false);
    }
    this.clearDebounceIfIdle();
    logger.debug(
      `Session ${sanitizeLogText(sessionId)} unsubscribed from ${sanitizeLogText(uri)}`,
      {
        module: "RESOURCES",
      },
    );
  }

  public unsubscribeSession(sessionId: string): void {
    this.unregisterSessionServer(sessionId);
    const uris = this.sessionToUris.get(sessionId);
    if (!uris) return;
    this.sessionToUris.delete(sessionId);
    let removed = 0;
    for (const uri of uris) {
      const sessions = this.subscriptions.get(uri);
      if (sessions?.delete(sessionId)) {
        removed++;
        if (this.totalSubscriptions > 0) this.totalSubscriptions--;
        if (sessions.size === 0) {
          this.subscriptions.delete(uri);
          this.tableIndex.unindexTableUri(uri);
          this.emitSubscriptionChange(uri, false);
        }
      }
    }
    this.clearDebounceIfIdle();
    if (removed > 0) {
      logger.debug(
        `Session ${sanitizeLogText(sessionId)} disconnected, removed ${String(removed)} subscription(s)`,
        { module: "RESOURCES" },
      );
    }
  }

  public async notifyResourceUpdated(uri: string): Promise<void> {
    const sessions = this.subscriptions.get(uri);
    if (!sessions || sessions.size === 0) return;

    const targetServers = new Set<McpServer>();
    for (const sessionId of [...sessions]) {
      if (!sessions.has(sessionId)) continue;
      const resolved = this.sessionServers.get(sessionId) ?? this.primaryServer;
      if (resolved === null) continue;
      if (typeof resolved.isConnected === "function" && !resolved.isConnected()) {
        if (this.serverToSessions.has(resolved)) {
          this.unregisterServer(resolved);
        } else {
          this.unsubscribeSession(sessionId);
        }
        continue;
      }
      targetServers.add(resolved);
    }
    if (targetServers.size === 0) return;

    const serverList = Array.from(targetServers);
    for (let i = 0; i < serverList.length; i += this.maxConcurrentNotifications) {
      const chunk = serverList.slice(i, i + this.maxConcurrentNotifications);
      // eslint-disable-next-line no-await-in-loop -- intentional bounded-batch backpressure without eager promise chaining
      await Promise.allSettled(
        chunk.map(async (targetServer) => {
          try {
            await targetServer.server.sendResourceUpdated({ uri });
          } catch (error: unknown) {
            logger.error(
              `Failed to notify subscribers for ${sanitizeLogText(uri)}`,
              {
                module: "RESOURCES",
                error: sanitizeLogText(
                  error instanceof Error ? error.message : String(error),
                ),
              },
            );
          }
        }),
      );
    }
  }

  private async dispatchSchemaNotifications(
    event: SchemaChangeEvent,
  ): Promise<void> {
    if (this.subscriptions.size === 0) return;
    const urisToNotify = new Set<string>();
    if (this.hasSubscribers("postgres://schema")) {
      urisToNotify.add("postgres://schema");
    }
    if (this.hasSubscribers("postgres://tables")) {
      urisToNotify.add("postgres://tables");
    }

    this.tableIndex.collectMatchingTableUris(event, urisToNotify);

    if (urisToNotify.size === 0) return;
    // [INVARIANT]: Per dispatch, iterate URIs lazily so in-flight calls stay <= maxConcurrentNotifications without O(N) eager promise chaining.
    for (const uri of urisToNotify) {
      // eslint-disable-next-line no-await-in-loop -- intentional sequential per-dispatch backpressure
      await this.notifyResourceUpdated(uri);
    }
  }

  public async flushPendingNotifications(): Promise<void> {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    const pending = this.pendingSchemaTargets;
    this.pendingSchemaTargets = null;
    if (pending === null) return;
    const event: SchemaChangeEvent =
      pending === "all"
        ? { targets: "all" }
        : { targets: Array.from(pending.values()) };
    await this.dispatchSchemaNotifications(event);
  }

  public async notifySchemaSubscribers(
    event: SchemaChangeEvent = { targets: "all" },
  ): Promise<void> {
    if (
      !this.subscriptions.has("postgres://schema") &&
      !this.subscriptions.has("postgres://tables") &&
      !this.tableIndex.hasSubscriptions
    ) {
      return;
    }
    if (this.debounceMs <= 0) {
      await this.dispatchSchemaNotifications(event);
      return;
    }
    this.pendingSchemaTargets = mergePendingSchemaTargets(
      this.pendingSchemaTargets,
      event,
    );
    if (this.debounceTimer === null) {
      this.debounceTimer = setTimeout(() => {
        this.debounceTimer = null;
        void this.flushPendingNotifications().catch((error: unknown) => {
          logger.error("Failed to flush schema notifications", {
            module: "RESOURCES",
            error: sanitizeLogText(
              error instanceof Error ? error.message : String(error),
            ),
          });
        });
      }, this.debounceMs);
      this.debounceTimer.unref();
    }
  }

  public dispose(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    const activeUris = Array.from(this.subscriptions.keys());
    this.pendingSchemaTargets = null;
    this.subscriptions.clear();
    this.tableIndex.clear();
    this.sessionToUris.clear();
    this.sessionServers.clear();
    this.serverToSessions.clear();
    this.totalSubscriptions = 0;
    for (const uri of activeUris) {
      this.emitSubscriptionChange(uri, false);
    }
    this.subscriptionChangeListeners.clear();
  }

  public onSubscriptionChange(
    listener: (uri: string, hasSubscribers: boolean) => void,
  ): () => void {
    this.subscriptionChangeListeners.add(listener);
    return () => {
      this.subscriptionChangeListeners.delete(listener);
    };
  }

  private emitSubscriptionChange(uri: string, hasSubscribers: boolean): void {
    for (const listener of this.subscriptionChangeListeners) {
      try {
        listener(uri, hasSubscribers);
      } catch (err: unknown) {
        logger.error("Subscription change listener failed", {
          uri: sanitizeLogText(uri),
          error: sanitizeLogText(
            err instanceof Error ? err.message : String(err),
          ),
        });
      }
    }
  }

  private clearDebounceIfIdle(): void {
    if (
      this.debounceTimer &&
      !this.subscriptions.has("postgres://schema") &&
      !this.subscriptions.has("postgres://tables") &&
      !this.tableIndex.hasSubscriptions
    ) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
      this.pendingSchemaTargets = null;
    }
  }

  public hasSubscribers(uri: string): boolean {
    const sessions = this.subscriptions.get(uri);
    return sessions !== undefined && sessions.size > 0;
  }
}
