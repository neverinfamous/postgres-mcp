/**
 * postgres-mcp — OpenTelemetry `gen_ai.server.*` Metric Instruments
 *
 * [INTENT]: Bridges `MetricsRegistry.recordToolCall()` into standard
 * OpenTelemetry GenAI semantic-convention instruments (`gen_ai.server.*`)
 * with split `input`/`output` token attribution and bounded attribute caching.
 */

import type { Counter, Histogram, Meter } from "@opentelemetry/api";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { logger } from "../utils/logger.js";
import { getMeter } from "./tracing.js";

const MAX_CACHED_TOOL_ATTRS = 512;
const OVERFLOW_TOOL_NAME = "__other__";

export interface OtelMetricsBundle {
  recordToolCall: (
    toolName: string,
    durationMs: number,
    success: boolean,
    inputTokens: number,
    outputTokens: number,
  ) => void;
  reset: () => void;
}

interface CachedToolAttrs {
  readonly ok: Readonly<Record<string, string | boolean>>;
  readonly err: Readonly<Record<string, string | boolean>>;
  readonly inputTokens: Readonly<Record<string, string>>;
  readonly outputTokens: Readonly<Record<string, string>>;
}

function buildToolAttrs(toolName: string): CachedToolAttrs {
  return {
    ok: { tool: toolName, success: true },
    err: { tool: toolName, success: false },
    inputTokens: { tool: toolName, "gen_ai.token.type": "input" },
    outputTokens: { tool: toolName, "gen_ai.token.type": "output" },
  };
}

const OVERFLOW_TOOL_ATTRS: CachedToolAttrs = buildToolAttrs(OVERFLOW_TOOL_NAME);

const GEN_AI_DURATION_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
];

interface OtelInstrumentHandles {
  duration: Histogram;
  count: Counter;
  tokens: Counter;
}

function createOtelInstruments(meter: Meter): OtelInstrumentHandles {
  return {
    duration: meter.createHistogram("gen_ai.server.request.duration", {
      description: "MCP tool execution duration in seconds",
      unit: "s",
      advice: { explicitBucketBoundaries: GEN_AI_DURATION_BUCKETS },
    }),
    count: meter.createCounter("gen_ai.server.request.count", {
      description: "Total MCP tool invocations",
      unit: "{call}",
    }),
    tokens: meter.createCounter("gen_ai.server.token.usage", {
      description: "Estimated MCP tool token consumption",
      unit: "{token}",
    }),
  };
}

function resolveCachedToolAttrs(
  attrCache: Map<string, CachedToolAttrs>,
  toolName: string,
): CachedToolAttrs {
  const existing = attrCache.get(toolName);
  if (existing !== undefined) return existing;
  if (attrCache.size >= MAX_CACHED_TOOL_ATTRS) {
    return OVERFLOW_TOOL_ATTRS;
  }
  const attrs = buildToolAttrs(toolName);
  attrCache.set(toolName, attrs);
  return attrs;
}

/**
 * Create a lazy, bounded OpenTelemetry metrics recorder using `@opentelemetry/api`.
 */
export function createOtelMetricsBundle(): OtelMetricsBundle {
  let cachedMeter: Meter | null = null;
  let instruments: OtelInstrumentHandles | null = null;
  const attrCache = new Map<string, CachedToolAttrs>();

  // [INVARIANT]: Must remain lazy and track the active Meter instance — createOtelMetricsBundle() runs at module load before an external OTel MeterProvider is registered, and instruments must refresh if the global provider is registered or swapped later.
  const ensureInstruments = (): OtelInstrumentHandles => {
    const meter = getMeter();
    if (meter !== cachedMeter || instruments === null) {
      const nextInstruments = createOtelInstruments(meter);
      cachedMeter = meter;
      instruments = nextInstruments;
    }
    return instruments;
  };

  return {
    recordToolCall(
      toolName: string,
      durationMs: number,
      success: boolean,
      inputTokens: number,
      outputTokens: number,
    ): void {
      try {
        const { duration, count, tokens } = ensureInstruments();
        const attrs = resolveCachedToolAttrs(attrCache, toolName);
        const callAttrs = success ? attrs.ok : attrs.err;
        if (Number.isFinite(durationMs)) {
          duration.record(Math.max(0, durationMs) / 1000, callAttrs);
        }
        count.add(1, callAttrs);
        const safeInput =
          Number.isFinite(inputTokens) && inputTokens > 0
            ? Math.min(Math.trunc(inputTokens), Number.MAX_SAFE_INTEGER)
            : 0;
        if (safeInput > 0) {
          tokens.add(safeInput, attrs.inputTokens);
        }
        const safeOutput =
          Number.isFinite(outputTokens) && outputTokens > 0
            ? Math.min(Math.trunc(outputTokens), Number.MAX_SAFE_INTEGER)
            : 0;
        if (safeOutput > 0) {
          tokens.add(safeOutput, attrs.outputTokens);
        }
      } catch (err: unknown) {
        logger.warn("Failed to record OpenTelemetry tool call metrics", {
          module: "SERVER",
          tool: sanitizeLogText(toolName),
          error: sanitizeLogText(err instanceof Error ? err.message : String(err)),
        });
      }
    },
    reset(): void {
      attrCache.clear();
    },
  };
}
