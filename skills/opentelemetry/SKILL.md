---
name: opentelemetry
metadata:
  version: "1.3.2"
  tags: "agent-skill"
compatibility: "Node >=22.15 (OTel JS SDK 3.2+ / @opentelemetry/sdk-node 0.303+) / runtime-agnostic (@opentelemetry/api 1.10+)"
description: |
  Observability standards using OpenTelemetry. Use when instrumenting applications for distributed tracing, metrics, and structured logging, including GenAI/MCP `gen_ai.*` conventions and Prometheus `/metrics` hygiene. Do NOT use for Datadog-specific `pup`, dashboard, or Agent configs (use `datadog`), Prometheus/Grafana/Loki/Datadog stack or dashboard audits, Docker Compose monitoring topology, or SQL query authoring.
  Triggers on: "OpenTelemetry", "OTel", "distributed tracing", "OTel metrics", "/metrics exposition", "OTel logging", "OTLP", "OTel telemetry".
---

# OpenTelemetry (OTel)

Production standards for instrumenting applications to achieve high-fidelity observability.

## When to Load

- Instrumenting Node.js/TypeScript services, MCP servers, or Cloudflare Workers with OpenTelemetry tracing, metrics, or logs
- Validating OTLP exporters, Prometheus `0.0.4` `/metrics` exposition, or `gen_ai.*` / `mcp.*` semantic conventions
- Do **not** load for Datadog `pup` CLI/dashboard workflows (`datadog`) or Docker Compose monitoring-stack audits

## 1. Distributed Tracing

- **Auto-Instrumentation & eBPF**: Rely heavily on auto-instrumentation and "OTel Blueprints." Manual spans are reserved specifically for complex business logic.
- **Trace Context Propagation**: Always propagate the `traceparent` and `tracestate` headers across HTTP and RPC boundaries (using W3C Trace Context). JS SDK `3.2+` rejects incoming `traceparent > 256` chars and `tracestate > 2048` chars at parse time, counts all parsed `baggage` entries against `180`-entry / `8192`-byte limits, and extracts single-header `b3` only when the entire header matches.
- **Span Granularity**: Create spans for logical units of work. Avoid creating spans for every single function call (which causes overhead). Focus on:
  - Incoming HTTP requests
  - Database queries
  - GenAI Observability (tracking LLM calls, token exchanges, tool invocations)
  - Background task executions
- **Semantic Conventions**: Use standardized span attributes (e.g., `http.request.method`, `http.response.status_code`, `db.system.name`, `db.query.text` — DB conventions are **Stable**, and `db.query.text` requires parameterized/sanitized SQL). Record `server.port` only as an integer in `[0, 65535]` and `rpc.grpc.status_code` as a non-negative integer (`0.303+`). Do not invent custom attribute names when standard ones exist.
- **GenAI & MCP Semantic Conventions**: When tracing LLM interactions, agent orchestration, or Model Context Protocol (MCP) tool calls, use official `gen_ai.*` and `mcp.*` conventions (maintained in `open-telemetry/semantic-conventions-genai`; currently **Development** stability — pin instrumentation versions).
  - Prefer `gen_ai.provider.name` (replacing `gen_ai.system`), `gen_ai.operation.name`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `mcp.method.name`, `mcp.protocol.version`, `mcp.session.id`, and `mcp.resource.uri`, and propagate W3C `traceparent`/`tracestate` through MCP `params._meta`.

## 2. Span Implementation Guidelines

- **Status and Errors**: Explicitly set span status to `SpanStatusCode.ERROR` when an exception occurs, and record the exception object on the span.
- **Payloads**: Avoid logging sensitive PII or massive payloads in span attributes. Log structural identifiers (e.g., `user.id`, `tenant.id`); JS SDK `3.2+` limits nested array/map span, link, and log attributes to `64` levels (replacing deeper values with `null`).

```typescript
// Example: Creating a Span in Node.js
tracer.startActiveSpan('database.query', (span) => {
  try {
    span.setAttribute('db.system.name', 'postgresql')
    span.setAttribute('db.query.text', queryText)
    const result = db.execute(queryText, params)
    span.setStatus({ code: SpanStatusCode.OK })
    return result
  } catch (error: unknown) {
    const err = error instanceof Error ? error : new Error(String(error))
    span.recordException(err)
    span.setStatus({ code: SpanStatusCode.ERROR, message: err.message })
    throw error
  } finally {
    span.end()
  }
})
```

## 3. Metrics & Exposition Hygiene

- **RED Metrics**: Focus on Rate (requests/sec), Errors (error rate), and Duration (latency distribution).
- **Histograms over Summaries**: Use Histograms for latency measurements to allow accurate percentile aggregations across distributed instances.
- **OTLP Cumulative Monotonic Sum Invariant**: Only export `aggregationTemporality: CUMULATIVE` with `isMonotonic: true` for values that strictly increase over the process lifetime. Snapshots of active resources that drop when connections close (such as open connection byte totals) must be emitted as `gauge` (or accumulated monotonically across closed connections), never as monotonic cumulative sums.
- **Prometheus 0.0.4 `/metrics` Hygiene**: Serve `Content-Type: text/plain; version=0.0.4; charset=utf-8`, escape `\`, `"`, and `\n` in label values, never emit `# HELP`/`# TYPE` headers with zero sample lines, and require fail-closed bearer/OAuth authentication on non-loopback `/metrics` listeners paired with `ALLOWED_HOSTS` / `Host` header validation so scrape endpoints are never exposed unauthenticated.
  - `MeterProvider` `3.2+` adds experimental `viewMatchingMode`, and `@opentelemetry/exporter-prometheus` `0.303+` returns HTTP `500` rather than an unhandled exception if metric serialization throws.
- **Label Cardinality**: Normalize dynamic identifiers (session IDs, URI `?query` strings, `#fragments`) before using them as metric label values.

## 4. Exporters and Infrastructure

- **OTLP Exporters**: Always export telemetry using the OpenTelemetry Protocol (OTLP) via gRPC or HTTP to an OpenTelemetry Collector, rather than exporting directly to backend vendors (Datadog, Honeycomb) from the application.
  - In `@opentelemetry/sdk-node` `0.303+` declarative config, omitted `otlp_grpc` endpoints default to `http://localhost:4317` (ignoring `OTEL_EXPORTER_OTLP_*_ENDPOINT` env fallbacks) and `otlp_grpc.tls.insecure` is ignored with a `diag.warn` on `https://` endpoints; OTLP/JSON encodes `NaN`/`±Infinity` as ProtoJSON strings and integers above `Number.MAX_SAFE_INTEGER` as `doubleValue`.
- **Data Transport**: Standardize on OTLP (`gRPC`/`HTTP`); note that the OpenTelemetry Arrow Protocol (OTAP Phase 2 Rust Dataflow Engine) is currently **Incubating** and not yet a GA replacement for OTLP.
- **Batching**: Use batch span processors (`BatchSpanProcessor`) in production to minimize performance overhead. Only use `SimpleSpanProcessor` for local debugging.
- **Container Collector & Host Scrape Reachability**: Standardize OTLP collector endpoints via explicit hostnames/ports (e.g., `localhost:4318` or `host.docker.internal`) and dynamic gateway resolution so containerized exporters and host collectors can scrape and forward telemetry reliably.

## 5. Cloudflare Workers Integration

- **Native Platform OTel First**: Prefer Cloudflare's native Workers OpenTelemetry export (`observability.traces.destinations` in `wrangler.jsonc`) for platform-managed trace/log OTLP shipping.
- **In-Isolate SDK Spans**: Use `@microlabs/otel-cf-workers` (with `nodejs_compat`) only when custom in-isolate spans are needed, wrapping the Worker's `fetch` or `scheduled` handler so trace context propagates cleanly.

## 6. Structured Logging

- **Native OTel Logs SDK (`JS SDK 3.2+`)**: The OpenTelemetry Logs signal is stable, with `@opentelemetry/api-logs` folded into `@opentelemetry/api` (`1.10.0+`).
  - Prefer `startNodeSdk()` (`0.303+` adds `idGenerator` and declarative `tracer_configurator/development`) with `customizeConfig` or declarative config (`@opentelemetry/sdk-config`, `file_format: "1.2"`), emit logs natively via OTel rather than wrapping unstructured loggers, and always await `sdk.shutdown()` / `provider.forceFlush()` with a bounded timeout on graceful shutdown (`3.2+` / `0.303+` waits for every span/log processor and metric reader before settling).
- **Correlated Logs**: Ensure all log lines emit the current `trace_id` and `span_id`. This allows bridging between logs and traces. (The native OTel Logs SDK handles this automatically via Context).
- **JSON Format & Stdio Framing**: Output logs in JSON format in production (avoid unstructured string logging). For MCP stdio servers, always route structured JSON logs with `requestId` correlation to `stderr` so `stdout` JSON-RPC framing stays intact.

## 7. Security Gates

- **PII / Secrets Scrubbing**: Ensure sensitive PII, API keys, and secrets are scrubbed before logging attributes to spans or metrics. Never include passwords or tokens in trace attributes. When testing tag/label redaction, include space-delimited secret flag strings (e.g., `curl --token <secret>` without `/`) alongside URL credentials so `path.basename()`-style truncation cannot mask leaks.
- **Audit Logging**: Configure each server's explicit audit log variable cleanly when separating live audit writes from metrics read-back (e.g., `AUDIT_LOG` / `--audit-log` or `AUDIT_LOG_PATH` in MCP servers and telemetry exporters).

## 8. Related Skills

- **`datadog`**: OpenMetrics v2 scraping (`openmetrics_endpoint`, `timeout: 10`, `.count` counter translation), OTLP HTTP `:4318` ingestion, and `pup` CLI telemetry validation.
- **`docker`** *(when installed)*: Containerized exporter Compose deployment, `ALLOWED_HOSTS`, `AUDIT_LOG_PATH`, and OTLP sidecar networking (`host.docker.internal`).
