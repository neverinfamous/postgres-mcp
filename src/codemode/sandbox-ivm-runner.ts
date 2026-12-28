/**
 * postgres-mcp - V8 Isolate Lifecycle & Result Parsing Helpers
 * [INVARIANT]: Falls back to full bootstrap on snapshot error and unconditionally disposes isolates/refs on teardown.
 */

import type ivm from "isolated-vm";
import { applyAutoReturnAtOffset, transformAutoReturn } from "./auto-return.js";
import { exceedsJsonBracketDepth, isRecord } from "../utils/type-guards.js";
import { SANDBOX_SNAPSHOT_CODE } from "./sandbox-ivm-bootstrap.js";

export interface WarmIsolateEnv {
  ivmLib: typeof ivm;
  isolate: ivm.Isolate;
  context: ivm.Context;
  hasSnapshot: boolean;
}

export interface IsolateRunEnvelope {
  __isIsolateSuccess?: boolean;
  dataJson?: string;
  message?: string;
}

const snapshotCache = new WeakMap<
  typeof ivm,
  ivm.ExternalCopy<ArrayBuffer> | null
>();

export function getBootstrapSnapshot(
  ivmLib: typeof ivm,
): ivm.ExternalCopy<ArrayBuffer> | null {
  if (snapshotCache.has(ivmLib)) {
    return snapshotCache.get(ivmLib) ?? null;
  }
  if (typeof ivmLib.Isolate?.createSnapshot !== "function") {
    snapshotCache.set(ivmLib, null);
    return null;
  }
  try {
    const snap = ivmLib.Isolate.createSnapshot([
      { code: SANDBOX_SNAPSHOT_CODE },
    ]);
    snapshotCache.set(ivmLib, snap);
    return snap;
  } catch {
    snapshotCache.set(ivmLib, null);
    return null;
  }
}

export function disposeWarmIsolateEnv(env: WarmIsolateEnv): void {
  try {
    env.context.release();
  } catch {
    /* ignore */
  }
  try {
    if (!env.isolate.isDisposed) {
      env.isolate.dispose();
    }
  } catch {
    /* ignore */
  }
}

export async function prewarmIsolateEnv(
  ivmLib: typeof ivm,
  memoryLimitMb: number,
): Promise<WarmIsolateEnv | null> {
  let isolate: ivm.Isolate | undefined;
  try {
    const snapshot = getBootstrapSnapshot(ivmLib);
    isolate = new ivmLib.Isolate({
      memoryLimit: memoryLimitMb,
      ...(snapshot !== null ? { snapshot } : {}),
    });
    const context = await isolate.createContext();
    return {
      ivmLib,
      isolate,
      context,
      hasSnapshot: snapshot !== null,
    };
  } catch {
    if (isolate !== undefined && !isolate.isDisposed) {
      try {
        isolate.dispose();
      } catch {
        /* ignore */
      }
    }
    return null;
  }
}

export function releaseIsolateResources(
  refCleanup: ivm.Reference<unknown>[],
  script: ivm.Script | undefined,
  context: ivm.Context | undefined,
  isolate: ivm.Isolate,
): void {
  for (const ref of refCleanup) {
    try {
      ref.release();
    } catch {
      /* ignore */
    }
  }
  const releaseTarget = (handle: { release(): void } | undefined): void => {
    try {
      handle?.release();
    } catch {
      /* ignore */
    }
  };
  releaseTarget(script);
  releaseTarget(context);
  try {
    if (!isolate.isDisposed) {
      isolate.dispose();
    }
  } catch {
    /* ignore */
  }
}

export function buildIsolateWrappedCode(
  code: string,
  maxResultSize: number,
  autoReturnOffset?: number | null,
): string {
  const transformed =
    autoReturnOffset !== undefined
      ? applyAutoReturnAtOffset(code, autoReturnOffset)
      : transformAutoReturn(code);
  return `"use strict";
(async () => {
  "use strict";
  const __finalize = globalThis.__sandbox_finalize;
  const __finalizeError = globalThis.__sandbox_finalize_error;
  const Buffer = globalThis.Buffer;
  const TextEncoder = globalThis.TextEncoder;
  const TextDecoder = globalThis.TextDecoder;
  const atob = globalThis.atob;
  const btoa = globalThis.btoa;
  try {
    const __sandbox_result = await (async () => {
      "use strict";
      ${transformed}
    })();
    return __finalize(__sandbox_result, ${String(maxResultSize)});
  } catch (e) {
    return __finalizeError(e);
  }
})()`;
}

export async function runIsolateScriptWithTimeout(
  script: ivm.Script,
  context: ivm.Context,
  wallTimeoutMs: number,
  cpuTimeoutMs: number,
): Promise<IsolateRunEnvelope | undefined> {
  let timeoutTimer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutTimer = setTimeout(() => {
      reject(
        new Error(
          `Execution timeout: exceeded ${String(wallTimeoutMs)}ms limit`,
        ),
      );
    }, wallTimeoutMs);
    timeoutTimer.unref();
  });

  const scriptPromise = script.run(context, {
    timeout: cpuTimeoutMs,
    promise: true,
    copy: true,
  });
  // [SIDE-EFFECT]: Prevent UnhandledPromiseRejection if wall-clock timeout wins before isolate disposal rejects scriptPromise.
  scriptPromise.catch(() => undefined);

  try {
    const raw: unknown = await Promise.race([scriptPromise, timeoutPromise]);
    if (!isRecord(raw)) return undefined;
    const success = raw["__isIsolateSuccess"];
    const message = raw["message"];
    const dataJson = raw["dataJson"];
    return {
      ...(typeof success === "boolean" ? { __isIsolateSuccess: success } : {}),
      ...(typeof dataJson === "string" ? { dataJson } : {}),
      ...(typeof message === "string" ? { message } : {}),
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/Script execution timed out/i.test(msg)) {
      throw new Error(
        `Execution timeout: exceeded ${String(cpuTimeoutMs)}ms CPU limit`,
        { cause: err },
      );
    }
    throw err;
  } finally {
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
  }
}

export async function readIsolateMetricsSafely(
  isolate: ivm.Isolate,
): Promise<{ cpuTimeMs: number; memoryUsedMb: number }> {
  try {
    const cpuTimeMs = Math.round(Number(isolate.cpuTime) / 1e6);
    const heapStats = await isolate.getHeapStatistics();
    const memoryUsedMb =
      Math.round((heapStats.used_heap_size / (1024 * 1024)) * 100) / 100;
    return { cpuTimeMs, memoryUsedMb };
  } catch {
    return { cpuTimeMs: 0, memoryUsedMb: 0 };
  }
}

export interface ParsedIsolateResult {
  value: unknown;
  resultBytes?: number;
}

// [INVARIANT]: 16 KiB floor ensures the truncation metadata envelope itself is not rejected when callers pass a small maxResultSize.
const MAX_TRUNCATION_ENVELOPE_BYTES = 16_384;

// [INVARIANT]: Aligns with MAX_JSONB_DEPTH (64) so deep JSONB payloads pass while preventing V8 JSON.parse stack exhaustion on isolate IPC.
export const MAX_ISOLATE_JSON_DEPTH = 64;

/** Parse and revive JSON-encoded RPC arguments crossing from the isolate into host tool dispatch. */
export function parseRevivedRpcArgs(argsJson: string): unknown[] {
  if (
    argsJson !== "[]" &&
    exceedsJsonBracketDepth(argsJson, MAX_ISOLATE_JSON_DEPTH)
  ) {
    throw new Error(
      `RPC arguments exceed maximum JSON nesting depth (${String(MAX_ISOLATE_JSON_DEPTH)})`,
    );
  }
  const rawArgs: unknown = argsJson === "[]" ? [] : JSON.parse(argsJson);
  const parsedArgs: unknown[] = Array.isArray(rawArgs) ? rawArgs : [];
  const revived = argsJson.includes('"Buffer"')
    ? reviveBuffers(parsedArgs)
    : parsedArgs;
  return Array.isArray(revived) ? revived : [];
}

export function parseIsolateResultWithBytes(
  isolateRes: IsolateRunEnvelope | null | undefined,
  maxResultSize?: number,
): ParsedIsolateResult {
  if (isolateRes?.__isIsolateSuccess === false) {
    throw new Error(isolateRes.message ?? "Unknown isolate error");
  }
  if (isolateRes?.__isIsolateSuccess === true) {
    if (isolateRes.dataJson !== undefined) {
      const resultBytes = Buffer.byteLength(isolateRes.dataJson, "utf8");
      if (
        maxResultSize !== undefined &&
        resultBytes > Math.max(maxResultSize, MAX_TRUNCATION_ENVELOPE_BYTES)
      ) {
        throw new Error(
          `Sandbox result exceeds byte limit (${String(resultBytes)} > ${String(maxResultSize)})`,
        );
      }
      if (exceedsJsonBracketDepth(isolateRes.dataJson, MAX_ISOLATE_JSON_DEPTH)) {
        throw new Error(
          `Sandbox result exceeds maximum JSON nesting depth (${String(MAX_ISOLATE_JSON_DEPTH)})`,
        );
      }
      return {
        value: JSON.parse(isolateRes.dataJson) as unknown,
        resultBytes,
      };
    }
    return { value: undefined };
  }
  throw new Error("Invalid isolate execution response");
}

export function rpcResultReplacer(_k: string, v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Error) return { name: v.name, message: v.message };
  return v;
}

// [INVARIANT]: Depth cap (32) prevents stack exhaustion; must stay synced with sandbox-ivm-revive.ts.
const MAX_REVIVE_DEPTH = 32;

function cloneRecordWithoutKey(
  record: Record<string, unknown>,
  skipKey: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k in record) {
    if (k !== "__proto__" && k !== skipKey && Object.hasOwn(record, k)) {
      out[k] = record[k];
    }
  }
  return out;
}

export function reviveBuffers(obj: unknown, depth = 0): unknown {
  if (depth >= MAX_REVIVE_DEPTH || obj === null || typeof obj !== "object") {
    return obj;
  }
  if (Array.isArray(obj)) {
    let cloned: unknown[] | null = null;
    for (let i = 0; i < obj.length; i++) {
      const item: unknown = obj[i];
      const next = reviveBuffers(item, depth + 1);
      if (next !== item) {
        cloned ??= obj.slice();
        cloned[i] = next;
      }
    }
    return cloned ?? obj;
  }
  if (!isRecord(obj)) return obj;
  const bufData = obj["data"];
  if (obj["type"] === "Buffer" && Array.isArray(bufData)) {
    const bytes: number[] = [];
    let allBytes = true;
    for (const b of bufData as unknown[]) {
      if (typeof b !== "number" || !Number.isInteger(b) || b < 0 || b > 255) {
        allBytes = false;
        break;
      }
      bytes.push(b);
    }
    if (allBytes) return Buffer.from(bytes);
  }
  let revived: Record<string, unknown> | null = null;
  for (const k in obj) {
    if (k === "__proto__" || !Object.hasOwn(obj, k)) continue;
    const orig = obj[k];
    const next = reviveBuffers(orig, depth + 1);
    if (next !== orig) {
      revived ??= cloneRecordWithoutKey(obj, k);
      revived[k] = next;
    }
  }
  return revived ?? obj;
}
