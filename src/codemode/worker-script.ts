/**
 * postgres-mcp - Worker Script (Worker Thread Entry Point)
 *
 * Runs inside `node:worker_threads`. Receives serialized API bindings,
 * builds an async Proxy API object (`pg.*`), and executes user code
 * within a secondary `vm.createContext` boundary.
 */

import { parentPort, workerData } from "node:worker_threads";
import * as vm from "node:vm";
import type { MessagePort } from "node:worker_threads";
import type {
  RpcRequest,
  RpcResponse,
  SandboxResult,
  ExecutionMetrics,
} from "./types.js";
import { transformAutoReturn } from "./auto-return.js";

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

const {
  code,
  methodList,
  timeoutMs,
  rpcPort: workerRpcPort,
} = workerData as WorkerInit;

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

async function executeCode(): Promise<SandboxResult> {
  const startCpu = process.cpuUsage();
  const startTime = performance.now();

  try {
    const pgApi = buildApiProxy(methodList);

    // Build sandbox context with nulled dangerous globals
    // Built-ins (JSON, Math, Promise, etc.) inherit from the worker's global scope
    const sandbox: Record<string, unknown> = {
      pg: pgApi,
      console: {
        log: (...args: unknown[]) => args,
        warn: (...args: unknown[]) => args,
        error: (...args: unknown[]) => args,
        info: (...args: unknown[]) => args,
        debug: (...args: unknown[]) => args,
      },
      // Nulled globals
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
      codeGeneration: {
        strings: false,
        wasm: false,
      },
    });

    // H-1 Remediation: Freeze built-in prototypes inside the sandbox
    // to prevent dynamic constructor chain escapes like:
    //   const c = 'con'+'structor'; Error()[c][c]('return process')()
    // By freezing prototypes, the `constructor` property becomes
    // non-configurable and returns a frozen function that cannot be
    // used to reach the real Function constructor.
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
        // Freeze Object.prototype to block __proto__ traversal
        try { Object.freeze(Object.prototype); } catch(e) {}
        // Freeze Function.prototype to block constructor chain
        try { Object.freeze(Function.prototype); } catch(e) {}
      })()`,
      context,
    );

    const wrappedCode = `(async () => { ${transformAutoReturn(code)} })()`;
    const script = new vm.Script(wrappedCode, {
      filename: "codemode-execution.js",
    });

    const resultPromise = script.runInContext(context, {
      timeout: timeoutMs,
    }) as Promise<unknown>;

    const result = await resultPromise;

    // Streaming egress boundary enforcement: abort serialization mid-flight
    // if the result exceeds maxResultSize. This prevents OOM from materializing
    // a multi-hundred-MB string before checking its length.
    const egressLimit = (workerData as WorkerInit).maxResultSize;
    try {
      let bytes = 0;
      const seen = new Set();

      JSON.stringify(
        result,
        (_key: string, value: unknown) => {
          if (typeof value === "object" && value !== null) {
            if (seen.has(value)) return "[Circular]";
            seen.add(value);
          }
          if (typeof value === "string") {
            bytes += Buffer.byteLength(value, "utf8") + 2; // include quotes
          } else if (
            typeof value === "number" ||
            typeof value === "boolean"
          ) {
            bytes += Buffer.byteLength(String(value), "utf8");
          } else {
            bytes += 5; // brackets/keys/null overhead
          }

          if (bytes > egressLimit) {
            throw new Error(`EgressLimitExceeded:${String(bytes)}`);
          }
          return value;
        },
      );
    } catch (err) {
      if (
        err instanceof Error &&
        err.message.startsWith("EgressLimitExceeded:")
      ) {
        const actualBytesStr = err.message.split(":")[1];
        const actualBytes =
          actualBytesStr !== undefined
            ? Number(actualBytesStr)
            : egressLimit + 1;
        const actualKb = (actualBytes / 1024).toFixed(1);
        const endTime = performance.now();
        const endCpu = process.cpuUsage(startCpu);
        return {
          success: false,
          error: `Output limit exceeded: Result serialization exceeded the ${String(Math.round(egressLimit / 1024))}KB boundary (actual: >${actualKb}KB). Aggregate or filter results to reduce payload size.`,
          metrics: {
            wallTimeMs: Math.round(endTime - startTime),
            cpuTimeMs: Math.round((endCpu.user + endCpu.system) / 1000),
            memoryUsedMb: 0,
          },
        };
      }
      // Non-egress serialization error — still return the result
    }

    const endTime = performance.now();
    const endCpu = process.cpuUsage(startCpu);
    const metrics: ExecutionMetrics = {
      wallTimeMs: Math.round(endTime - startTime),
      cpuTimeMs: Math.round((endCpu.user + endCpu.system) / 1000),
      memoryUsedMb: 0, // Measured on host side via RSS delta
    };

    return { success: true, result, metrics };
  } catch (err) {
    const endTime = performance.now();
    const endCpu = process.cpuUsage(startCpu);
    const error = err instanceof Error ? err : new Error(String(err));
    const metrics: ExecutionMetrics = {
      wallTimeMs: Math.round(endTime - startTime),
      cpuTimeMs: Math.round((endCpu.user + endCpu.system) / 1000),
      memoryUsedMb: 0,
    };

    return {
      success: false,
      error: error.message,
      stack: error.stack,
      metrics,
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
