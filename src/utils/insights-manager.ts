/**
 * Insights Manager
 *
 * Singleton manager for business insights collected during database analysis.
 * Used by the pg_append_insight tool and postgres://insights resource.
 */

import {
  redactInlineSecrets,
  stripUnsafeControlChars,
} from "./log-sanitizer.js";
import { logger } from "./logger.js";

const MAX_INSIGHTS = 500;
const MAX_INSIGHT_CHARS = 4_000;

/**
 * Manages business insights collected during analysis sessions.
 * Insights are stored in memory (bounded to MAX_INSIGHTS entries) and synthesized into a formatted memo.
 */
class InsightsManager {
  private insights: string[] = [];
  private readonly listeners = new Set<() => void>();

  /**
   * Subscribe to insight additions or clears. Returns an unsubscribe callback.
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyListeners(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (error: unknown) {
        logger.error("Insights listener failed", {
          module: "RESOURCES",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * Append a new business insight (sanitized and bounded).
   */
  append(insight: string): void {
    const trimmed = insight.trim();
    if (!trimmed) {
      return;
    }
    const capped =
      trimmed.length > MAX_INSIGHT_CHARS
        ? trimmed.slice(0, MAX_INSIGHT_CHARS)
        : trimmed;
    const sanitized = stripUnsafeControlChars(
      redactInlineSecrets(capped),
      true,
    );
    if (this.insights.length >= MAX_INSIGHTS) {
      this.insights.shift();
    }
    this.insights.push(sanitized);
    this.notifyListeners();
  }

  /**
   * Get all insights
   */
  getAll(): string[] {
    return [...this.insights];
  }

  /**
   * Get insight count
   */
  count(): number {
    return this.insights.length;
  }

  /**
   * Clear all insights
   */
  clear(): void {
    if (this.insights.length === 0) {
      return;
    }
    this.insights = [];
    this.notifyListeners();
  }

  /**
   * Synthesize insights into a formatted memo
   */
  synthesizeMemo(): string {
    if (this.insights.length === 0) {
      return "No business insights have been discovered yet.";
    }

    const insightsList = this.insights
      .map((insight) => `- ${insight}`)
      .join("\n");

    let memo = "📊 Business Intelligence Memo 📊\n\n";
    memo += "Key Insights Discovered:\n\n";
    memo += insightsList;

    if (this.insights.length > 1) {
      memo += "\n\nSummary:\n";
      memo += `Analysis has revealed ${String(this.insights.length)} key business insights that suggest opportunities for strategic optimization and growth.`;
    }

    return memo;
  }
}

/**
 * Singleton instance of the insights manager
 */
export const insightsManager = new InsightsManager();
