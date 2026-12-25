/**
 * postgres-mcp - Per-Adapter Code Mode Sandbox Bindings Cache
 *
 * [INTENT]: Memoizes `createPgApi(adapter).createSandboxBindings()` and
 * `enforceReadonly()` per `(adapter, isReadonlyExec)` in a `WeakMap` keyed by
 * `adapter` (invalidated when tool names, enabled tool names, or `auditInterceptor`
 * identity change), avoiding ~320-closure rebuilds on every `pg_execute_code` call.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import { createPgApi } from "../../../../codemode/api/index.js";
import { isRecord } from "../../../../utils/type-guards.js";

export interface CachedSandboxBindings {
  bindings: Record<string, unknown>;
  totalMethods: number;
  toolsRef: readonly unknown[];
  enabledSetRef: ReadonlySet<string> | null;
  toolNames: readonly string[];
  enabledToolNames: readonly string[] | null;
  auditInterceptor: unknown;
}

function sameEnabledTools(
  cached: readonly string[] | null,
  current: ReadonlySet<string> | null,
): boolean {
  if (cached === null && current === null) return true;
  if (cached === null || current === null) return false;
  if (cached.length !== current.size) return false;
  for (const name of cached) {
    if (!current.has(name)) return false;
  }
  return true;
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
  const enabledSet = adapter.getEnabledToolNames?.() ?? null;
  const auditInterceptor = adapter.getAuditInterceptor?.() ?? null;
  let slot = adapterBindingsCache.get(adapter);
  const existing = isReadonlyExec ? slot?.readonly : slot?.readwrite;
  if (
    existing?.auditInterceptor === auditInterceptor &&
    ((existing.toolsRef === tools && existing.enabledSetRef === enabledSet) ||
      (existing.toolNames.length === tools.length &&
        tools.every((t, idx) => t.name === existing.toolNames[idx]) &&
        sameEnabledTools(existing.enabledToolNames, enabledSet)))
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
      isRecord(group)
        ? sum + Object.keys(group).filter((k) => k !== "help").length
        : sum,
    0,
  );
  const entry: CachedSandboxBindings = {
    bindings,
    totalMethods,
    toolsRef: tools,
    enabledSetRef: enabledSet,
    toolNames: tools.map((t) => t.name),
    enabledToolNames: enabledSet !== null ? [...enabledSet] : null,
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
