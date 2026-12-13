/**
 * postgres-mcp — Prometheus Text Exposition Formatter (`O3`)
 *
 * Renders `postgres_mcp_*`, `gen_ai_usage_*`, and `nodejs_*` metric families
 * in Prometheus v0.0.4 text format.
 */

import type { MetricsRegistry } from "./metrics.js";
import type { MetricSummary } from "./types.js";

function escapePromLabel(value: string): string {
  if (
    !value.includes("\\") &&
    !value.includes('"') &&
    !value.includes("\r") &&
    !value.includes("\n")
  ) {
    return value;
  }
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
}

function hasActiveHandlesApi(
  proc: object,
): proc is { _getActiveHandles: () => unknown[] } {
  return (
    "_getActiveHandles" in proc &&
    typeof proc._getActiveHandles === "function"
  );
}

function hasActiveRequestsApi(
  proc: object,
): proc is { _getActiveRequests: () => unknown[] } {
  return (
    "_getActiveRequests" in proc &&
    typeof proc._getActiveRequests === "function"
  );
}

interface ToolMetricFamilies {
  calls: string[];
  errors: string[];
  errorCategories: string[];
  durationSeconds: string[];
  tokens: string[];
  p50: string[];
  p95: string[];
  p99: string[];
  inputTokens: string[];
  outputTokens: string[];
  tokensPerCall: string[];
}

function collectSingleToolSeries(
  families: ToolMetricFamilies,
  name: string,
  summary: MetricSummary,
): void {
  const safeTool = escapePromLabel(name);
  const labels = `{tool="${safeTool}"}`;
  const tokensPerCall =
    summary.calls > 0 ? Math.round(summary.outputTokens / summary.calls) : 0;
  const durationSeconds = Number((summary.totalDurationMs / 1000).toFixed(6));

  families.calls.push(
    `postgres_mcp_tool_calls_total${labels} ${String(summary.calls)}`,
  );
  families.errors.push(
    `postgres_mcp_tool_errors_total${labels} ${String(summary.errors)}`,
  );
  for (const [category, count] of Object.entries(summary.errorCategories)) {
    if (count > 0) {
      families.errorCategories.push(
        `postgres_mcp_tool_errors_by_category_total{tool="${safeTool}",category="${escapePromLabel(category)}"} ${String(count)}`,
      );
    }
  }
  families.durationSeconds.push(
    `postgres_mcp_tool_duration_seconds_total${labels} ${String(durationSeconds)}`,
  );
  families.tokens.push(
    `postgres_mcp_tool_tokens_total${labels} ${String(summary.tokens)}`,
  );
  families.p50.push(
    `postgres_mcp_tool_latency_ms_p50${labels} ${String(summary.p50)}`,
  );
  families.p95.push(
    `postgres_mcp_tool_latency_ms_p95${labels} ${String(summary.p95)}`,
  );
  families.p99.push(
    `postgres_mcp_tool_latency_ms_p99${labels} ${String(summary.p99)}`,
  );
  families.inputTokens.push(
    `gen_ai_usage_prompt_tokens_total${labels} ${String(summary.inputTokens)}`,
  );
  families.outputTokens.push(
    `gen_ai_usage_completion_tokens_total${labels} ${String(summary.outputTokens)}`,
  );
  families.tokensPerCall.push(
    `gen_ai_usage_completion_tokens_per_call${labels} ${String(tokensPerCall)}`,
  );
}

function buildToolMetricSections(
  families: ToolMetricFamilies,
): [string, string, string[]][] {
  return [
    [
      "postgres_mcp_tool_calls_total",
      "counter Total tool calls",
      families.calls,
    ],
    [
      "postgres_mcp_tool_errors_total",
      "counter Total tool errors",
      families.errors,
    ],
    [
      "postgres_mcp_tool_duration_seconds_total",
      "counter Cumulative tool execution duration in seconds",
      families.durationSeconds,
    ],
    [
      "postgres_mcp_tool_tokens_total",
      "counter Total tokens estimated (input + output combined)",
      families.tokens,
    ],
    [
      "postgres_mcp_tool_latency_ms_p50",
      "gauge P50 Latency (ms)",
      families.p50,
    ],
    [
      "postgres_mcp_tool_latency_ms_p95",
      "gauge P95 Latency (ms)",
      families.p95,
    ],
    [
      "postgres_mcp_tool_latency_ms_p99",
      "gauge P99 Latency (ms)",
      families.p99,
    ],
    [
      "gen_ai_usage_prompt_tokens_total",
      "counter Approximate input token count (gen_ai semantic convention)",
      families.inputTokens,
    ],
    [
      "gen_ai_usage_completion_tokens_total",
      "counter Approximate output token count (gen_ai semantic convention)",
      families.outputTokens,
    ],
    [
      "gen_ai_usage_completion_tokens_per_call",
      "gauge Average output tokens per call (derived gauge)",
      families.tokensPerCall,
    ],
  ];
}

function appendToolMetrics(lines: string[], registry: MetricsRegistry): void {
  const toolSnapshot = registry.getToolSnapshot();
  const families: ToolMetricFamilies = {
    calls: [],
    errors: [],
    errorCategories: [],
    durationSeconds: [],
    tokens: [],
    p50: [],
    p95: [],
    p99: [],
    inputTokens: [],
    outputTokens: [],
    tokensPerCall: [],
  };

  for (const [name, summary] of toolSnapshot) {
    collectSingleToolSeries(families, name, summary);
  }
  if (families.calls.length === 0) return;

  for (const [metric, spec, rows] of buildToolMetricSections(families)) {
    const spaceIdx = spec.indexOf(" ");
    const metricType = spec.slice(0, spaceIdx);
    const help = spec.slice(spaceIdx + 1);
    lines.push(`# HELP ${metric} ${help}`);
    lines.push(`# TYPE ${metric} ${metricType}`);
    lines.push(...rows);
  }

  if (families.errorCategories.length > 0) {
    lines.push(
      "# HELP postgres_mcp_tool_errors_by_category_total Total tool errors grouped by canonical category",
    );
    lines.push("# TYPE postgres_mcp_tool_errors_by_category_total counter");
    lines.push(...families.errorCategories);
  }
}

function appendResourceMetrics(
  lines: string[],
  registry: MetricsRegistry,
): void {
  const resourceSnapshot = registry.getResourceSnapshot();
  if (resourceSnapshot.size === 0) return;

  const readLines: string[] = [];
  const byteLines: string[] = [];
  for (const [uri, summary] of resourceSnapshot) {
    const labels = `{resource="${escapePromLabel(uri)}"}`;
    readLines.push(
      `postgres_mcp_resource_reads_total${labels} ${String(summary.reads)}`,
    );
    byteLines.push(
      `postgres_mcp_resource_read_bytes_total${labels} ${String(summary.readBytes)}`,
    );
  }

  lines.push("# HELP postgres_mcp_resource_reads_total Total resource reads");
  lines.push("# TYPE postgres_mcp_resource_reads_total counter");
  lines.push(...readLines);

  lines.push(
    "# HELP postgres_mcp_resource_read_bytes_total Total UTF-8 payload bytes served across resource reads",
  );
  lines.push("# TYPE postgres_mcp_resource_read_bytes_total counter");
  lines.push(...byteLines);
}

function appendHttpAndRuntimeMetrics(
  lines: string[],
  registry: MetricsRegistry,
): void {
  const httpErrors = registry.getHttpErrorSnapshot();
  if (httpErrors.size > 0) {
    lines.push(
      "# HELP postgres_mcp_http_errors_total Total HTTP error responses",
    );
    lines.push("# TYPE postgres_mcp_http_errors_total counter");
    for (const [statusCode, count] of httpErrors) {
      lines.push(
        `postgres_mcp_http_errors_total{status_code="${String(statusCode)}"} ${String(count)}`,
      );
    }
  }

  const traffic = registry.getHttpTrafficSnapshot();
  lines.push(
    "# HELP postgres_mcp_http_rx_bytes_total Cumulative HTTP request payload bytes received",
  );
  lines.push("# TYPE postgres_mcp_http_rx_bytes_total counter");
  lines.push(`postgres_mcp_http_rx_bytes_total ${String(traffic.rxBytes)}`);
  lines.push(
    "# HELP postgres_mcp_http_tx_bytes_total Cumulative HTTP response payload bytes transmitted",
  );
  lines.push("# TYPE postgres_mcp_http_tx_bytes_total counter");
  lines.push(`postgres_mcp_http_tx_bytes_total ${String(traffic.txBytes)}`);

  const info = registry.getServerInfoSnapshot();
  const infoLabels =
    `{version="${escapePromLabel(info.version)}",` +
    `adapter="${escapePromLabel(info.adapter)}",` +
    `node_version="${escapePromLabel(info.nodeVersion)}",` +
    `platform="${escapePromLabel(info.platform)}"}`;
  lines.push(
    "# HELP postgres_mcp_server_info Static server build and runtime metadata",
  );
  lines.push("# TYPE postgres_mcp_server_info gauge");
  lines.push(`postgres_mcp_server_info${infoLabels} 1`);

  const mem = process.memoryUsage();
  const activeHandles = hasActiveHandlesApi(process)
    ? process._getActiveHandles().length
    : 0;
  const activeRequests = hasActiveRequestsApi(process)
    ? process._getActiveRequests().length
    : 0;
  const uptime = Math.round(process.uptime());

  lines.push("# HELP postgres_mcp_uptime_seconds Server uptime in seconds");
  lines.push("# TYPE postgres_mcp_uptime_seconds gauge");
  lines.push(`postgres_mcp_uptime_seconds ${String(uptime)}`);

  lines.push("# HELP nodejs_heap_size_used_bytes Node.js heap used bytes");
  lines.push("# TYPE nodejs_heap_size_used_bytes gauge");
  lines.push(`nodejs_heap_size_used_bytes ${String(mem.heapUsed)}`);
  lines.push("# HELP nodejs_heap_size_total_bytes Node.js heap total bytes");
  lines.push("# TYPE nodejs_heap_size_total_bytes gauge");
  lines.push(`nodejs_heap_size_total_bytes ${String(mem.heapTotal)}`);
  lines.push("# HELP nodejs_rss_bytes Node.js resident set size bytes");
  lines.push("# TYPE nodejs_rss_bytes gauge");
  lines.push(`nodejs_rss_bytes ${String(mem.rss)}`);
  lines.push("# HELP nodejs_active_handles_total Active Node.js handles count");
  lines.push("# TYPE nodejs_active_handles_total gauge");
  lines.push(`nodejs_active_handles_total ${String(activeHandles)}`);
  lines.push(
    "# HELP nodejs_active_requests_total Active Node.js libuv requests count",
  );
  lines.push("# TYPE nodejs_active_requests_total gauge");
  lines.push(`nodejs_active_requests_total ${String(activeRequests)}`);
}

export function formatPrometheus(registry: MetricsRegistry): string {
  const lines: string[] = [];
  appendToolMetrics(lines, registry);
  appendResourceMetrics(lines, registry);
  appendHttpAndRuntimeMetrics(lines, registry);
  return `${lines.join("\n")}\n`;
}
