/**
 * postgres-mcp — OpenTelemetry `gen_ai.server.*` Metric Instruments
 *
 * [INTENT]: Bridges `MetricsRegistry.recordToolCall()` into standard
 * OpenTelemetry GenAI semantic-convention instruments (`gen_ai.server.*`)
 * with split `input`/`output` token attribution and bounded attribute caching.
 */

import type { Counter, Histogram } from "@opentelemetry/api";
import { getMeter } from "./tracing.js";

const MAX_CACHED_TOOL_ATTRS = 512;

export interface OtelMetricsBundle {
  recordToolCall: (
    toolName: string,
    durationMs: number,
    success: boolean,
    inputTokens: number,
    outputTokens: number,
  ) => void;
}

interface CachedToolAttrs {
  readonly ok: Readonly<Record<string, string | boolean>>;
  readonly err: Readonly<Record<string, string | boolean>>;
  readonly inputTokens: Readonly<Record<string, string>>;
  readonly outputTokens: Readonly<Record<string, string>>;
}

const GEN_AI_DURATION_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
];

/**
 * Create a lazy, bounded OpenTelemetry metrics recorder using `@opentelemetry/api`.
 */
export function createOtelMetricsBundle(): OtelMetricsBundle {
  let requestDuration: Histogram | null = null;
  let requestCount: Counter | null = null;
  let tokenUsage: Counter | null = null;
  const attrCache = new Map<string, CachedToolAttrs>();

  // [INVARIANT]: Must remain lazy — createOtelMetricsBundle() runs at module load before an external OTel MeterProvider is registered, and getMeter() caches on first call.
  const ensureInstruments = (): {
    duration: Histogram;
    count: Counter;
    tokens: Counter;
  } => {
    if (requestDuration === null || requestCount === null || tokenUsage === null) {
      const meter = getMeter();
      requestDuration = meter.createHistogram("gen_ai.server.request.duration", {
        description: "MCP tool execution duration in seconds",
        unit: "s",
        advice: { explicitBucketBoundaries: GEN_AI_DURATION_BUCKETS },
      });
      requestCount = meter.createCounter("gen_ai.server.request.count", {
        description: "Total MCP tool invocations",
        unit: "{call}",
      });
      tokenUsage = meter.createCounter("gen_ai.server.token.usage", {
        description: "Estimated MCP tool token consumption",
        unit: "{token}",
      });
    }
    return {
      duration: requestDuration,
      count: requestCount,
      tokens: tokenUsage,
    };
  };

  const getToolAttrs = (toolName: string): CachedToolAttrs => {
    const existing = attrCache.get(toolName);
    if (existing !== undefined) return existing;
    const attrs: CachedToolAttrs = {
      ok: { tool: toolName, success: true },
      err: { tool: toolName, success: false },
      inputTokens: { tool: toolName, "gen_ai.token.type": "input" },
      outputTokens: { tool: toolName, "gen_ai.token.type": "output" },
    };
    if (attrCache.size < MAX_CACHED_TOOL_ATTRS) {
      attrCache.set(toolName, attrs);
    }
    return attrs;
  };

  return {
    recordToolCall(
      toolName: string,
      durationMs: number,
      success: boolean,
      inputTokens: number,
      outputTokens: number,
    ): void {
      const { duration, count, tokens } = ensureInstruments();
      const attrs = getToolAttrs(toolName);
      const callAttrs = success ? attrs.ok : attrs.err;
      if (Number.isFinite(durationMs) && durationMs >= 0) {
        duration.record(durationMs / 1000, callAttrs);
      }
      count.add(1, callAttrs);
      if (Number.isFinite(inputTokens) && inputTokens > 0) {
        tokens.add(Math.trunc(inputTokens), attrs.inputTokens);
      }
      if (Number.isFinite(outputTokens) && outputTokens > 0) {
        tokens.add(Math.trunc(outputTokens), attrs.outputTokens);
      }
    },
  };
}
