/**
 * postgres-mcp - V8 Isolate Execution Engine (`isolated-vm`)
 *
 * [BOUNDARY]: Executes LLM-generated code in a fresh, single-use V8 C++ isolate
 * with lexical closure RPC bindings, sanitized bounded console logging, strict mode,
 * `AsyncLocalStorage` context propagation, and unconditional isolate disposal in `finally`.
 */

import * as crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type ivm from "isolated-vm";
import { DEFAULT_SECURITY_CONFIG, type SandboxResult } from "./types.js";
import {
  MAX_ERROR_SCAN_CHARS,
  sanitizeLogText,
  stripUnsafeControlChars,
} from "../utils/log-sanitizer.js";
import { redactPreviewSecrets } from "./security-preview.js";
import { isRecord } from "../utils/type-guards.js";
import {
  SANDBOX_ATTACH_AND_BIND_CLOSURE,
  SANDBOX_SETUP_AND_BIND_CLOSURE,
} from "./sandbox-ivm-bootstrap.js";
import {
  buildIsolateWrappedCode,
  getBootstrapSnapshot,
  parseIsolateResultWithBytes,
  readIsolateMetricsSafely,
  releaseIsolateResources,
  reviveBuffers,
  rpcResultReplacer,
  runIsolateScriptWithTimeout,
  type WarmIsolateEnv,
} from "./sandbox-ivm-runner.js";

// [INVARIANT]: MAX_RPC_ARGS_BYTES (2 MiB) and log limits must stay synchronized
// with their in-isolate mirrors in `sandbox-ivm-manifest-binder.ts` and `sandbox-ivm-bootstrap.ts`.
const MAX_RPC_CALLS = 200;
const MAX_RPC_ARGS_BYTES = 2 * 1024 * 1024;
const MAX_CONCURRENT_RPCS = 16;
const MAX_LOG_ENTRIES = 1000;
const MAX_LOG_LINE_LENGTH = 4096;

type AnyBindingFn = (...args: unknown[]) => unknown;

function isCallable(val: unknown): val is AnyBindingFn {
  return typeof val === "function";
}

interface CollectedManifest {
  groupDispatch: Map<string, Map<string, AnyBindingFn>>;
  manifestJson: string;
}

function collectGroupMethods(
  groupValue: Record<string, unknown>,
): { methods: Map<string, AnyBindingFn>; names: string[] } {
  const methods = new Map<string, AnyBindingFn>();
  const names: string[] = [];
  for (const [methodName, methodFn] of Object.entries(groupValue)) {
    if (!isCallable(methodFn)) continue;
    methods.set(methodName, methodFn);
    names.push(methodName);
  }
  return { methods, names };
}

const manifestCache = new WeakMap<Record<string, unknown>, CollectedManifest>();

function collectDispatchManifest(
  apiBindings: Record<string, unknown>,
): CollectedManifest {
  const cached = manifestCache.get(apiBindings);
  if (cached !== undefined) {
    return cached;
  }
  const groupDispatch = new Map<string, Map<string, AnyBindingFn>>();
  const manifestGroups: Record<string, string[]> = {};
  const manifestTopLevel: string[] = [];

  for (const groupName in apiBindings) {
    if (!Object.hasOwn(apiBindings, groupName)) continue;
    const groupValue = apiBindings[groupName];
    if (isRecord(groupValue)) {
      const { methods, names } = collectGroupMethods(groupValue);
      groupDispatch.set(groupName, methods);
      manifestGroups[groupName] = names;
    } else if (isCallable(groupValue)) {
      manifestTopLevel.push(groupName);
    }
  }

  const collected: CollectedManifest = {
    groupDispatch,
    manifestJson: JSON.stringify({
      groups: manifestGroups,
      topLevel: manifestTopLevel,
    }),
  };
  manifestCache.set(apiBindings, collected);
  return collected;
}

const MAX_HELP_CALLS = 100;

function createHelpReference(
  ivmLib: typeof ivm,
  apiBindings: Record<string, unknown>,
  groupDispatch: Map<string, Map<string, AnyBindingFn>>,
  signal: AbortSignal,
): ivm.Reference<(groupName: string) => string | undefined> {
  let helpCallCount = 0;
  const helpJsonCache = new Map<string, string>();
  return new ivmLib.Reference((groupName: string): string | undefined => {
    if (signal.aborted) {
      throw new Error("Execution aborted");
    }
    helpCallCount++;
    if (helpCallCount > MAX_HELP_CALLS) {
      throw new Error(
        `Help call limit exceeded (max ${String(MAX_HELP_CALLS)} calls per execution)`,
      );
    }
    const cached = helpJsonCache.get(groupName);
    if (cached !== undefined) return cached;
    const fn =
      groupName === ""
        ? (Object.hasOwn(apiBindings, "help") ? apiBindings["help"] : undefined)
        : groupDispatch.get(groupName)?.get("help");
    if (!isCallable(fn)) return undefined;
    const res = fn();
    if (res instanceof Promise) {
      res.catch(() => undefined);
      return undefined;
    }
    const json = JSON.stringify(res);
    if (json !== undefined) {
      helpJsonCache.set(groupName, json);
    }
    return json;
  });
}

function hasSpecialRpcValue(
  value: unknown,
  depth: number,
  budget: { nodes: number },
): boolean {
  if (typeof value === "bigint" || value instanceof Error) return true;
  if (value === null || typeof value !== "object") return false;
  if (depth >= 32 || ++budget.nodes > 50_000) return true;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (hasSpecialRpcValue(item, depth + 1, budget)) return true;
    }
    return false;
  }
  if (!isRecord(value)) return false;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (hasSpecialRpcValue(value[key], depth + 1, budget)) {
      return true;
    }
  }
  return false;
}

function serializeRpcResponse(res: unknown): string {
  if (!hasSpecialRpcValue(res, 0, { nodes: 0 })) {
    try {
      return JSON.stringify(res) ?? "";
    } catch {
      return JSON.stringify(res, rpcResultReplacer) ?? "";
    }
  }
  return JSON.stringify(res, rpcResultReplacer) ?? "";
}

function formatHostError(message: string): string {
  return JSON.stringify({ __isHostError: true, message });
}

function parseRevivedRpcArgs(argsJson: string): unknown[] {
  const rawArgs: unknown = argsJson === "[]" ? [] : JSON.parse(argsJson);
  const parsedArgs: unknown[] = Array.isArray(rawArgs) ? rawArgs : [];
  const revived = argsJson.includes('"Buffer"')
    ? reviveBuffers(parsedArgs)
    : parsedArgs;
  return Array.isArray(revived) ? revived : [];
}

function createDispatchReference(
  ivmLib: typeof ivm,
  apiBindings: Record<string, unknown>,
  groupDispatch: Map<string, Map<string, AnyBindingFn>>,
  abortSignal: AbortSignal,
): ivm.Reference<unknown> {
  // [BOUNDARY]: Snapshot ALS before entering isolated-vm C++ callbacks so readonly-context,
  // auth-context, progress-context, and tracked transaction stores survive host re-entry.
  const runInCallerContext = AsyncLocalStorage.snapshot();
  let rpcCount = 0;
  let inFlightRpcs = 0;

  return new ivmLib.Reference(
    async (
      groupName: string,
      methodName: string,
      argsJson: string,
    ): Promise<string> => {
      if (abortSignal.aborted) return formatHostError("Execution aborted");
      if (inFlightRpcs >= MAX_CONCURRENT_RPCS) {
        return formatHostError(
          `RateLimitError: Maximum concurrent RPC calls (${String(MAX_CONCURRENT_RPCS)}) exceeded.`,
        );
      }
      inFlightRpcs++;
      try {
        if (
          argsJson.length > MAX_RPC_ARGS_BYTES ||
          (argsJson.length * 3 > MAX_RPC_ARGS_BYTES &&
            Buffer.byteLength(argsJson, "utf8") > MAX_RPC_ARGS_BYTES)
        ) {
          return formatHostError(
            `RPC arguments exceed maximum allowed size (${String(MAX_RPC_ARGS_BYTES)} bytes).`,
          );
        }
        if (++rpcCount > MAX_RPC_CALLS) {
          return formatHostError(
            `QuotaExceededError: Maximum number of host tool calls (${String(MAX_RPC_CALLS)}) exceeded (attempted call ${String(rpcCount)}).`,
          );
        }
        const rawFn =
          groupName === ""
            ? Object.hasOwn(apiBindings, methodName)
              ? apiBindings[methodName]
              : undefined
            : groupDispatch.get(groupName)?.get(methodName);
        if (!isCallable(rawFn)) {
          const label =
            groupName !== "" ? `pg.${groupName}.${methodName}` : `pg.${methodName}`;
          return formatHostError(`Unknown API method: ${label}`);
        }
        const revivedArgs = parseRevivedRpcArgs(argsJson);
        if (abortSignal.aborted) return formatHostError("Execution aborted");
        const res = await runInCallerContext(() =>
          Promise.resolve(rawFn(...revivedArgs)),
        );
        if (abortSignal.aborted) return formatHostError("Execution aborted");
        return serializeRpcResponse(res);
      } catch (e: unknown) {
        return formatHostError(
          sanitizeLogText(e instanceof Error ? e.message : String(e)),
        );
      } finally {
        inFlightRpcs--;
      }
    },
  );
}

const ALLOWED_SANDBOX_LOG_LEVELS = new Set([
  "LOG",
  "INFO",
  "WARN",
  "ERROR",
  "DEBUG",
]);
const MAX_SANDBOX_LOG_ARGS = 32;

function createSanitizedLogReference(
  ivmLib: typeof ivm,
  logs: string[],
  abortSignal: AbortSignal,
): ivm.Reference<unknown> {
  return new ivmLib.Reference((level: unknown, ...args: unknown[]) => {
    if (abortSignal.aborted) return;
    if (logs.length >= MAX_LOG_ENTRIES) {
      if (logs.length === MAX_LOG_ENTRIES) {
        logs.push("[WARN] Log output limit exceeded; remaining logs truncated");
      }
      return;
    }
    const rawLevel =
      typeof level === "string" ? level.trim().toUpperCase() : "LOG";
    const safeLevel = ALLOWED_SANDBOX_LOG_LEVELS.has(rawLevel)
      ? rawLevel
      : "LOG";
    const boundedArgs = args.slice(0, MAX_SANDBOX_LOG_ARGS);
    const parts: string[] = [];
    let totalLen = 0;
    for (const arg of boundedArgs) {
      let piece: string;
      if (typeof arg === "string") {
        piece = arg;
      } else if (typeof arg === "object" && arg !== null) {
        try {
          piece = JSON.stringify(arg);
        } catch {
          piece = "[unserializable]";
        }
      } else {
        piece = String(arg);
      }
      parts.push(piece);
      totalLen += piece.length + 1;
      if (totalLen > MAX_LOG_LINE_LENGTH + 32) break;
    }
    const rawMsg = parts.join(" ");
    const boundedMsg =
      rawMsg.length > MAX_LOG_LINE_LENGTH + 256
        ? rawMsg.slice(0, MAX_LOG_LINE_LENGTH + 256)
        : rawMsg;
    const formatted =
      safeLevel === "LOG" ? boundedMsg : `[${safeLevel}] ${boundedMsg}`;
    const sanitized = sanitizeLogText(formatted);
    logs.push(
      sanitized.length > MAX_LOG_LINE_LENGTH + 32
        ? `${sanitized.slice(0, MAX_LOG_LINE_LENGTH)}...[TRUNCATED]`
        : sanitized,
    );
  });
}

export interface IsolateExecutionOptions {
  ivmLib: typeof ivm;
  code: string;
  apiBindings: Record<string, unknown>;
  effectiveTimeout: number;
  memoryLimitMb: number;
  maxResultSize?: number;
  cpuLimitMs?: number;
  warmEnvPromise?: Promise<WarmIsolateEnv | null> | null;
  autoReturnOffset?: number | null;
}

async function acquireIsolateEnv(
  ivmLib: typeof ivm,
  memoryLimitMb: number,
  warmEnvPromise?: Promise<WarmIsolateEnv | null> | null,
): Promise<{ isolate: ivm.Isolate; context: ivm.Context; hasSnapshot: boolean }> {
  const prewarmed = warmEnvPromise ? await warmEnvPromise : null;
  if (prewarmed !== null && !prewarmed.isolate.isDisposed) {
    return {
      isolate: prewarmed.isolate,
      context: prewarmed.context,
      hasSnapshot: prewarmed.hasSnapshot,
    };
  }
  const snapshot = getBootstrapSnapshot(ivmLib);
  const isolate = new ivmLib.Isolate({
    memoryLimit: memoryLimitMb,
    ...(snapshot !== null ? { snapshot } : {}),
  });
  try {
    const context = await isolate.createContext();
    return { isolate, context, hasSnapshot: snapshot !== null };
  } catch (err: unknown) {
    if (!isolate.isDisposed) {
      isolate.dispose();
    }
    throw err;
  }
}

function formatIsolateExecutionResult(
  success: boolean,
  result: unknown,
  resultBytes: number | undefined,
  errorMsg: string | undefined,
  logs: string[],
  startTime: number,
  metricsSnapshot: { cpuTimeMs: number; memoryUsedMb: number },
): SandboxResult & { logs: string[]; resultBytes?: number } {
  return {
    success,
    ...(success
      ? { result, ...(resultBytes !== undefined ? { resultBytes } : {}) }
      : { error: errorMsg }),
    logs,
    metrics: {
      wallTimeMs: Math.round(performance.now() - startTime),
      cpuTimeMs: metricsSnapshot.cpuTimeMs,
      memoryUsedMb: metricsSnapshot.memoryUsedMb,
    },
  };
}

async function bindIsolateContextGlobals(
  ivmLib: typeof ivm,
  context: ivm.Context,
  hasSnapshot: boolean,
  apiBindings: Record<string, unknown>,
  logs: string[],
  signal: AbortSignal,
  refCleanup: ivm.Reference<unknown>[],
): Promise<void> {
  const logRef = createSanitizedLogReference(ivmLib, logs, signal);
  refCleanup.push(logRef);
  const { groupDispatch, manifestJson } = collectDispatchManifest(apiBindings);
  const dispatchRef = createDispatchReference(
    ivmLib,
    apiBindings,
    groupDispatch,
    signal,
  );
  refCleanup.push(dispatchRef);
  const helpRef = createHelpReference(ivmLib, apiBindings, groupDispatch, signal);
  refCleanup.push(helpRef);
  await context.evalClosure(
    hasSnapshot
      ? SANDBOX_ATTACH_AND_BIND_CLOSURE
      : SANDBOX_SETUP_AND_BIND_CLOSURE,
    [logRef, dispatchRef, manifestJson, helpRef],
  );
}

function resolveCpuTimeout(
  effectiveTimeout: number,
  cpuLimitMs: number | undefined,
): { hasCpuLimit: boolean; cpuTimeoutMs: number } {
  const hasCpuLimit =
    cpuLimitMs !== undefined && Number.isFinite(cpuLimitMs) && cpuLimitMs > 0;
  const cpuTimeoutMs =
    hasCpuLimit && cpuLimitMs !== undefined
      ? Math.min(effectiveTimeout, cpuLimitMs)
      : effectiveTimeout;
  return { hasCpuLimit, cpuTimeoutMs };
}

export async function executePgIsolate(
  opts: IsolateExecutionOptions,
): Promise<SandboxResult & { logs: string[]; resultBytes?: number }> {
  const maxResultSize = opts.maxResultSize ?? DEFAULT_SECURITY_CONFIG.maxResultSize;
  const refCleanup: ivm.Reference<unknown>[] = [];
  const logs: string[] = [];
  const abortController = new AbortController();
  const startTime = performance.now();
  const { hasCpuLimit, cpuTimeoutMs } = resolveCpuTimeout(opts.effectiveTimeout, opts.cpuLimitMs);
  const wrappedSource = buildIsolateWrappedCode(
    opts.code,
    maxResultSize,
    opts.autoReturnOffset,
  );
  let isolate: ivm.Isolate | undefined;
  let context: ivm.Context | undefined;
  let script: ivm.Script | undefined;
  let metricsSnapshot = { cpuTimeMs: 0, memoryUsedMb: 0 };

  try {
    const acquired = await acquireIsolateEnv(opts.ivmLib, opts.memoryLimitMb, opts.warmEnvPromise);
    isolate = acquired.isolate;
    context = acquired.context;
    await bindIsolateContextGlobals(
      opts.ivmLib, context, acquired.hasSnapshot, opts.apiBindings, logs, abortController.signal, refCleanup,
    );
    script = await isolate.compileScript(wrappedSource, {
      filename: `pg-codemode-${crypto.randomUUID()}.js`,
    });
    const isolateRes = await runIsolateScriptWithTimeout(script, context, opts.effectiveTimeout, cpuTimeoutMs);
    abortController.abort();
    metricsSnapshot = await readIsolateMetricsSafely(isolate);
    if (hasCpuLimit && opts.cpuLimitMs !== undefined && metricsSnapshot.cpuTimeMs > opts.cpuLimitMs) {
      throw new Error(
        `Execution timeout: CPU time limit exceeded (${String(metricsSnapshot.cpuTimeMs)}ms > ${String(opts.cpuLimitMs)}ms)`,
      );
    }
    const parsed = parseIsolateResultWithBytes(isolateRes, maxResultSize);
    return formatIsolateExecutionResult(true, parsed.value, parsed.resultBytes, undefined, logs, startTime, metricsSnapshot);
  } catch (error: unknown) {
    abortController.abort();
    const rawMsg = error instanceof Error ? error.message : String(error);
    const errorMsg = stripUnsafeControlChars(
      redactPreviewSecrets(rawMsg.slice(0, MAX_ERROR_SCAN_CHARS)),
      false,
    );
    if (
      isolate !== undefined &&
      !isolate.isDisposed &&
      !errorMsg.startsWith("Execution timeout:")
    ) {
      metricsSnapshot = await readIsolateMetricsSafely(isolate);
    }
    return formatIsolateExecutionResult(false, undefined, undefined, errorMsg, logs, startTime, metricsSnapshot);
  } finally {
    abortController.abort();
    if (isolate !== undefined) {
      releaseIsolateResources(refCleanup, script, context, isolate);
    }
  }
}
