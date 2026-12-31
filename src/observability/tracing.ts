/**
 * postgres-mcp — OpenTelemetry Instrumentation Meter Factory
 *
 * [INTENT]: Provides lazy-cached access to an `@opentelemetry/api` `Meter`
 * scoped to `"postgres-mcp"`. Uses only `@opentelemetry/api` (no-op by default
 * with zero overhead until the host registers an external OTel `MeterProvider`).
 */

import {
  metrics as otelMetrics,
  type Meter,
  type MeterProvider,
} from "@opentelemetry/api";
import { VERSION } from "../utils/version.js";

const INSTRUMENTATION_SCOPE = "postgres-mcp";
let cachedProvider: MeterProvider | null = null;
let cachedMeter: Meter | null = null;

/**
 * Return the shared OpenTelemetry `Meter` for `postgres-mcp`, refreshing the
 * cached instance whenever the global `MeterProvider` is registered or swapped.
 */
export function getMeter(): Meter {
  const provider = otelMetrics.getMeterProvider();
  if (cachedMeter !== null && cachedProvider === provider) {
    return cachedMeter;
  }
  const meter = provider.getMeter(INSTRUMENTATION_SCOPE, VERSION);
  cachedProvider = provider;
  cachedMeter = meter;
  return cachedMeter;
}
