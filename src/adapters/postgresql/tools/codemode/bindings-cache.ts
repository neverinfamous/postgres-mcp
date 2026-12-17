/**
 * postgres-mcp - Per-Adapter Code Mode Sandbox Bindings Cache
 *
 * [INTENT]: Memoizes `createPgApi(adapter).createSandboxBindings()` and
 * `enforceReadonly()` per `(adapter, isReadonlyExec)` in a `WeakMap` keyed by
 * enabled tool names and `auditInterceptor` identity, avoiding ~320-closure
 * rebuilds on every `pg_execute_code` call.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import { createPgApi } from "../../../../codemode/api/index.js";
import { isRecord } from "../../../../utils/type-guards.js";

export interface CachedSandboxBindings {
  bindings: Record<string, unknown>;
  totalMethods: number;
  toolNames: readonly string[];
  auditInterceptor: unknown;
}

const adapterBindingsCache = new WeakMap<
  PostgresAdapter,
  { readonly?: CachedSandboxBindings; readwrite?: CachedSandboxBindings }
>();

export function getOrBuildSandboxBindings(
  adapter: PostgresAdapter,
  isReadonlyExec: boolean,
  enforceReadonlyFn: (
    bindings: Record<string, unknown>,
    adapter: PostgresAdapter,
  ) => void,
): CachedSandboxBindings {
  const tools = adapter.getToolDefinitions();
  const auditInterceptor = adapter.getAuditInterceptor?.() ?? null;
  let slot = adapterBindingsCache.get(adapter);
  const existing = isReadonlyExec ? slot?.readonly : slot?.readwrite;
  if (
    existing?.auditInterceptor === auditInterceptor &&
    existing.toolNames.length === tools.length &&
    tools.every((t, idx) => t.name === existing.toolNames[idx])
  ) {
    return existing;
  }

  const pgApi = createPgApi(adapter);
  const bindings = pgApi.createSandboxBindings();
  if (isReadonlyExec) {
    enforceReadonlyFn(bindings, adapter);
  }
  const totalMethods = Object.values(bindings).reduce(
    (sum: number, group) =>
      isRecord(group) ? sum + Object.keys(group).length : sum,
    0,
  );
  const entry: CachedSandboxBindings = {
    bindings,
    totalMethods,
    toolNames: tools.map((t) => t.name),
    auditInterceptor,
  };
  if (slot === undefined) {
    slot = {};
    adapterBindingsCache.set(adapter, slot);
  }
  if (isReadonlyExec) {
    slot.readonly = entry;
  } else {
    slot.readwrite = entry;
  }
  return entry;
}
