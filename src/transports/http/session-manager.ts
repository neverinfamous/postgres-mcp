/**
 * postgres-mcp — Streamable HTTP Session Lifecycle Manager
 *
 * Enforces timeouts and exposes cap predicates:
 * - Global (`MAX_STREAMABLE_SESSIONS = 1000`) and per-principal (`50`) caps via `isFull()`/`isPrincipalFull()` (enforced by callers)
 * - 30-minute idle timeout (`SESSION_IDLE_TIMEOUT_MS`)
 * - 24-hour absolute session TTL (`SESSION_ABSOLUTE_TTL_MS`)
 * - 1-minute unref'd background sweep (`SESSION_SWEEP_INTERVAL_MS`)
 * - In-flight request protection (never idle-reaps a session mid-request)
 */

import type { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { logger } from "../../utils/logger.js";
import {
  SESSION_ABSOLUTE_TTL_MS,
  SESSION_IDLE_TIMEOUT_MS,
  SESSION_SWEEP_INTERVAL_MS,
} from "./types.js";

export const MAX_STREAMABLE_SESSIONS = 1000;
export const MAX_SESSIONS_PER_PRINCIPAL = 50;

export interface ManagedSessionMetadata {
  sessionId: string;
  createdAt: number;
  lastActivity: number;
  inFlightRequests: number;
  ownerPrincipal: string | null;
}

export class StreamableSessionManager {
  private readonly transports: Map<string, NodeStreamableHTTPServerTransport>;
  private readonly metadata = new Map<string, ManagedSessionMetadata>();
  private readonly ownerCounts = new Map<string, number>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private readonly idleTimeoutMs: number;
  private readonly absoluteTtlMs: number;
  private readonly sweepIntervalMs: number;

  constructor(
    transports = new Map<string, NodeStreamableHTTPServerTransport>(),
    options?: {
      idleTimeoutMs?: number;
      absoluteTtlMs?: number;
      sweepIntervalMs?: number;
    },
  ) {
    this.transports = transports;
    this.idleTimeoutMs = options?.idleTimeoutMs ?? SESSION_IDLE_TIMEOUT_MS;
    this.absoluteTtlMs = options?.absoluteTtlMs ?? SESSION_ABSOLUTE_TTL_MS;
    this.sweepIntervalMs =
      options?.sweepIntervalMs ?? SESSION_SWEEP_INTERVAL_MS;
  }

  getTransports(): Map<string, NodeStreamableHTTPServerTransport> {
    return this.transports;
  }

  get size(): number {
    return this.transports.size;
  }

  isFull(): boolean {
    return this.transports.size >= MAX_STREAMABLE_SESSIONS;
  }

  getPrincipalCount(ownerPrincipal: string | null): number {
    if (ownerPrincipal === null) return 0;
    return this.ownerCounts.get(ownerPrincipal) ?? 0;
  }

  isPrincipalFull(ownerPrincipal: string | null): boolean {
    if (ownerPrincipal === null) return false;
    return this.getPrincipalCount(ownerPrincipal) >= MAX_SESSIONS_PER_PRINCIPAL;
  }

  // [INVARIANT]: Inserts unconditionally without checking isFull()/isPrincipalFull(); callers must enforce both caps first.
  register(
    sessionId: string,
    transport: NodeStreamableHTTPServerTransport,
    ownerPrincipal: string | null,
  ): void {
    const existingMeta = this.metadata.get(sessionId);
    if (existingMeta !== undefined && existingMeta.ownerPrincipal !== null) {
      this.decrementOwnerCount(existingMeta.ownerPrincipal);
    }

    const now = Date.now();
    this.transports.set(sessionId, transport);
    this.metadata.set(sessionId, {
      sessionId,
      createdAt: existingMeta?.createdAt ?? now,
      lastActivity: now,
      inFlightRequests: existingMeta?.inFlightRequests ?? 0,
      ownerPrincipal,
    });

    if (ownerPrincipal !== null) {
      this.ownerCounts.set(
        ownerPrincipal,
        (this.ownerCounts.get(ownerPrincipal) ?? 0) + 1,
      );
    }
  }

  getMetadata(sessionId: string): ManagedSessionMetadata | undefined {
    return this.metadata.get(sessionId);
  }

  touch(sessionId: string): void {
    const meta = this.metadata.get(sessionId);
    if (meta) {
      meta.lastActivity = Date.now();
    }
  }

  isAbsoluteTtlExpired(sessionId: string, now = Date.now()): boolean {
    const meta = this.metadata.get(sessionId);
    if (!meta) return false;
    return now - meta.createdAt > this.absoluteTtlMs;
  }

  async runInFlight<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const meta = this.metadata.get(sessionId);
    if (meta) {
      meta.inFlightRequests += 1;
      meta.lastActivity = Date.now();
    }
    try {
      return await fn();
    } finally {
      const current = this.metadata.get(sessionId);
      if (current) {
        if (current.inFlightRequests > 0) {
          current.inFlightRequests -= 1;
        }
        current.lastActivity = Date.now();
      }
    }
  }

  remove(sessionId: string): NodeStreamableHTTPServerTransport | undefined {
    const transport = this.transports.get(sessionId);
    const meta = this.metadata.get(sessionId);
    this.transports.delete(sessionId);
    this.metadata.delete(sessionId);
    if (meta !== undefined && meta.ownerPrincipal !== null) {
      this.decrementOwnerCount(meta.ownerPrincipal);
    }
    return transport;
  }

  async evict(
    sessionId: string,
    reason: "idle" | "ttl" | "closed",
  ): Promise<void> {
    const transport = this.remove(sessionId);
    if (!transport) return;
    logger.info("Evicting HTTP session", { sessionId, reason });
    try {
      await transport.close();
    } catch (err: unknown) {
      logger.warn("Error closing evicted HTTP session transport", {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  startSweep(): void {
    if (this.sweepTimer !== null) return;
    this.sweepTimer = setInterval(() => {
      this.sweep();
    }, this.sweepIntervalMs);
    this.sweepTimer.unref();
  }

  stopSweep(): void {
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  /**
   * Run a single expiration sweep across all tracked sessions.
   * Sessions with active `inFlightRequests > 0` are protected from idle reaping (absolute TTL eviction still applies).
   */
  sweep(now = Date.now()): string[] {
    const evicted: string[] = [];
    for (const [sessionId, meta] of this.metadata.entries()) {
      const ageMs = now - meta.createdAt;
      if (ageMs > this.absoluteTtlMs) {
        evicted.push(sessionId);
        void this.evict(sessionId, "ttl");
        continue;
      }
      if (meta.inFlightRequests > 0) {
        continue;
      }
      const idleMs = now - meta.lastActivity;
      if (idleMs > this.idleTimeoutMs) {
        evicted.push(sessionId);
        void this.evict(sessionId, "idle");
      }
    }
    return evicted;
  }

  async closeAll(): Promise<void> {
    this.stopSweep();
    const entries = [...this.transports.entries()];
    this.transports.clear();
    this.metadata.clear();
    this.ownerCounts.clear();

    await Promise.allSettled(
      entries.map(async ([sessionId, transport]) => {
        try {
          await transport.close();
        } catch (err: unknown) {
          logger.warn("Error closing transport during shutdown", {
            sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }),
    );
  }

  private decrementOwnerCount(ownerPrincipal: string): void {
    const count = this.ownerCounts.get(ownerPrincipal) ?? 0;
    if (count <= 1) {
      this.ownerCounts.delete(ownerPrincipal);
    } else {
      this.ownerCounts.set(ownerPrincipal, count - 1);
    }
  }
}
