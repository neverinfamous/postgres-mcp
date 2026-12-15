/**
 * postgres-mcp — OpenTelemetry Instrumentation Meter Factory
 *
 * [INTENT]: Provides lazy-cached access to an `@opentelemetry/api` `Meter`
 * scoped to `"postgres-mcp"`. Uses only `@opentelemetry/api` (no-op by default
 * with zero overhead until the host registers an external OTel `MeterProvider`).
 */

import { metrics as otelMetrics, type Meter } from "@opentelemetry/api";
import { VERSION } from "../utils/version.js";

const INSTRUMENTATION_SCOPE = "postgres-mcp";
let cachedMeter: Meter | null = null;

/**
 * Return the shared OpenTelemetry `Meter` for `postgres-mcp`.
 */
export function getMeter(): Meter {
  return (cachedMeter ??= otelMetrics.getMeter(INSTRUMENTATION_SCOPE, VERSION));
}
