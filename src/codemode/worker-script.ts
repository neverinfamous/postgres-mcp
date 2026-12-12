/**
 * postgres-mcp - Worker Script (Worker Thread Entry Point)
 *
 * Runs inside `node:worker_threads`. Receives serialized API bindings,
 * builds an async Proxy API object (`pg.*`), and executes user code
 * within a secondary `vm.createContext` boundary.
 */

import { parentPort, workerData, MessagePort } from "node:worker_threads";
import * as vm from "node:vm";
import type { RpcRequest, RpcResponse, SandboxResult } from "./types.js";
import { transformAutoReturn } from "./auto-return.js";
import { asNumber, asString, isRecord } from "../utils/type-guards.js";

// =============================================================================
// Worker Data
// =============================================================================

interface WorkerInit {
  code: string;
  methodList: Record<string, string[]>;
  timeoutMs: number;
  rpcPort: MessagePort;
  maxResultSize: number;
}

function parseWorkerInit(data: unknown): WorkerInit {
  if (!isRecord(data)) {
    throw new Error("Invalid workerData: expected object");
  }
  const port = data["rpcPort"];
  if (!(port instanceof MessagePort)) {
    throw new Error("Invalid workerData: missing rpcPort");
  }
  const rawMethods = data["methodList"];
  const methodList: Record<string, string[]> = {};
  if (isRecord(rawMethods)) {
    for (const [k, v] of Object.entries(rawMethods)) {
      if (Array.isArray(v)) {
        methodList[k] = v.filter((item): item is string => typeof item === "string");
      }
    }
  }
  return {
    code: asString(data["code"]),
    methodList,
    timeoutMs: asNumber(data["timeoutMs"], 30000),
    rpcPort: port,
    maxResultSize: asNumber(data["maxResultSize"], 100 * 1024),
  };
}

const workerInit = parseWorkerInit(workerData);
const {
  code,
  methodList,
  timeoutMs,
  rpcPort: workerRpcPort,
  maxResultSize: egressLimit,
} = workerInit;

// =============================================================================
// RPC Client (Worker Side)
// =============================================================================

let rpcPort: MessagePort | null = null;
let rpcIdCounter = 0;
const pendingRpcRequests = new Map<
  number,
  { resolve: (value: unknown) => void; reject: (reason: Error) => void }
>();

/**
 * Send an RPC request to the main thread and await the response.
 */
function rpcCall(
  group: string,
  method: string,
  args: unknown[],
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (!rpcPort) {
      reject(new Error("RPC port not initialized"));
      return;
    }

    const id = ++rpcIdCounter;
    pendingRpcRequests.set(id, { resolve, reject });

    const request: RpcRequest = { id, group, method, args };
    rpcPort.postMessage(request);
  });
}

// =============================================================================
// API Proxy Builder
// =============================================================================

/**
 * Build the `pg` API proxy object from the method list.
 * Each group becomes a namespace with async methods that call
 * back to the main thread via RPC.
 */
function buildApiProxy(
  methods: Record<string, string[]>,
): Record<string, unknown> {
  const api: Record<string, unknown> = {};

  for (const [group, methodNames] of Object.entries(methods)) {
    // _topLevel methods go directly on the api object (pg.readQuery, etc.)
    if (group === "_topLevel") {
      for (const methodName of methodNames) {
        api[methodName] = (...args: unknown[]) =>
          rpcCall("_topLevel", methodName, args);
      }
      continue;
    }

    const groupProxy: Record<string, (...args: unknown[]) => Promise<unknown>> =
      {};

    for (const methodName of methodNames) {
      groupProxy[methodName] = (...args: unknown[]) =>
        rpcCall(group, methodName, args);
    }

    // Per-group help()
    groupProxy["help"] = () =>
      Promise.resolve({
        group,
        methods: methodNames,
      });

    // Wrap in a Proxy so that calling an undefined method (e.g. a mutation
    // that was stripped in readonly mode) throws a rejected Promise instead of
    // silently returning { success: false } — this halts control flow in the
    // sandbox and surfaces a proper error to the caller.
    const groupProxyWrapped = new Proxy(groupProxy, {
      get(target, prop) {
        // Symbols (Symbol.toPrimitive, Symbol.iterator, etc.) — pass through
        if (typeof prop === "symbol") return undefined;
        const key = prop;
        if (key in target) return target[key];
        // `then` must return undefined so the Proxy is never treated as a
        // thenable. Without this, `return pg.core` would trigger Promise
        // resolution → `.then()` → immediate reject with a misleading error.
        if (key === "then") return undefined;
        // Unknown/stripped method — reject so the sandbox try/catch catches it
        const available = methodNames.join(", ") || "none";
        const reason =
          methodNames.length === 0
            ? `Operation '${key}' is not available — this group has no methods (read-only mode?). Available: ${available}.`
            : `Operation '${key}' is not found in group. Available: ${available}.`;
        return (..._args: unknown[]) => Promise.reject(new Error(reason));
      },
    });

    api[group] = groupProxyWrapped;
  }

  // Top-level help()
  api["help"] = () => {
    const groups = Object.keys(methods).filter((g) => g !== "_topLevel");
    let totalMethods = 0;
    for (const group of groups) {
      totalMethods += methods[group]?.length ?? 0;
    }
    return Promise.resolve({
      groups,
      totalMethods,
      usage: "Use pg.<group>.help() for group details. Example: pg.core.help()",
    });
  };

  return api;
}

// =============================================================================
// Execution
// =============================================================================

function createSandboxContext(pgApi: Record<string, unknown>): vm.Context {
  const sandbox: Record<string, unknown> = {
    pg: pgApi,
    console: {
      log: (...args: unknown[]) => args,
      warn: (...args: unknown[]) => args,
      error: (...args: unknown[]) => args,
      info: (...args: unknown[]) => args,
      debug: (...args: unknown[]) => args,
    },
    setTimeout: undefined,
    setInterval: undefined,
    setImmediate: undefined,
    process: undefined,
    require: undefined,
    __dirname: undefined,
    __filename: undefined,
    global: undefined,
    globalThis: undefined,
    Proxy: undefined,
  };

  const context = vm.createContext(sandbox, {
    name: "codemode-worker-sandbox",
    codeGeneration: { strings: false, wasm: false },
  });

  vm.runInContext(
    `(function() {
      "use strict";
      const builtins = [
        Object, Function, Array, String, Number, Boolean, RegExp,
        Error, TypeError, RangeError, ReferenceError, SyntaxError,
        URIError, EvalError, Map, Set, WeakMap, WeakSet,
        Promise, Date, ArrayBuffer, DataView,
        Int8Array, Uint8Array, Uint8ClampedArray,
        Int16Array, Uint16Array, Int32Array, Uint32Array,
        Float32Array, Float64Array, BigInt64Array, BigUint64Array,
        JSON, Math,
      ];
      for (const B of builtins) {
        if (B && typeof B === "function" && B.prototype) {
          try { Object.freeze(B.prototype); } catch(e) {}
        }
        try { Object.freeze(B); } catch(e) {}
      }
      try { Object.freeze(Object.prototype); } catch(e) {}
      try { Object.freeze(Function.prototype); } catch(e) {}
    })()`,
    context,
  );
  return context;
}

function checkEgressLimit(result: unknown, limit: number): string | null {
  try {
    let bytes = 0;
    const seen = new Set<object>();
    JSON.stringify(result, (_key: string, value: unknown) => {
      if (typeof value === "object" && value !== null) {
        if (seen.has(value)) return "[Circular]";
        seen.add(value);
      }
      if (typeof value === "string") {
        bytes += Buffer.byteLength(value, "utf8") + 2;
      } else if (typeof value === "number" || typeof value === "boolean") {
        bytes += Buffer.byteLength(String(value), "utf8");
      } else {
        bytes += 5;
      }
      if (bytes > limit) throw new Error(`EgressLimitExceeded:${String(bytes)}`);
      return value;
    });
    return null;
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("EgressLimitExceeded:")) {
      const actualBytesStr = err.message.split(":")[1];
      const actualBytes =
        actualBytesStr !== undefined ? Number(actualBytesStr) : limit + 1;
      return `Output limit exceeded: Result serialization exceeded the ${String(Math.round(limit / 1024))}KB boundary (actual: >${(actualBytes / 1024).toFixed(1)}KB). Aggregate or filter results to reduce payload size.`;
    }
    return null;
  }
}

async function executeCode(): Promise<SandboxResult> {
  const startCpu = process.cpuUsage();
  const startTime = performance.now();

  try {
    const context = createSandboxContext(buildApiProxy(methodList));
    const wrappedCode = `(async () => { ${transformAutoReturn(code)} })()`;
    const script = new vm.Script(wrappedCode, {
      filename: "codemode-execution.js",
    });

    const rawResult: unknown = script.runInContext(context, {
      timeout: timeoutMs,
    });
    const result: unknown = await rawResult;

    const egressError = checkEgressLimit(result, egressLimit);
    if (egressError !== null) {
      const endCpu = process.cpuUsage(startCpu);
      return {
        success: false,
        error: egressError,
        metrics: {
          wallTimeMs: Math.round(performance.now() - startTime),
          cpuTimeMs: Math.round((endCpu.user + endCpu.system) / 1000),
          memoryUsedMb: 0,
        },
      };
    }

    const endCpu = process.cpuUsage(startCpu);
    return {
      success: true,
      result,
      metrics: {
        wallTimeMs: Math.round(performance.now() - startTime),
        cpuTimeMs: Math.round((endCpu.user + endCpu.system) / 1000),
        memoryUsedMb: 0,
      },
    };
  } catch (err) {
    const endCpu = process.cpuUsage(startCpu);
    const error = err instanceof Error ? err : new Error(String(err));
    return {
      success: false,
      error: error.message,
      stack: error.stack,
      metrics: {
        wallTimeMs: Math.round(performance.now() - startTime),
        cpuTimeMs: Math.round((endCpu.user + endCpu.system) / 1000),
        memoryUsedMb: 0,
      },
    };
  }
}

// =============================================================================
// Startup — Port from workerData, execute immediately
// =============================================================================

// Initialize RPC port from workerData (transferred via constructor)
rpcPort = workerRpcPort;
rpcPort.ref(); // Keep event loop alive while RPC is active

// Listen for RPC responses from the main thread
rpcPort.on("message", (response: RpcResponse) => {
  const pending = pendingRpcRequests.get(response.id);
  if (pending) {
    pendingRpcRequests.delete(response.id);
    if (response.error) {
      pending.reject(new Error(response.error));
    } else {
      pending.resolve(response.result);
    }
  }
});

// Execute code and send result back to the host via parentPort
void executeCode().then((result) => {
  // Close the RPC port before sending result (allows worker to exit)
  rpcPort?.unref();
  rpcPort?.close();
  parentPort?.postMessage(result);
});
