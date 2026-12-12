/**
 * postgres-mcp - Worker Sandbox (worker_threads)
 *
 * Production-grade sandboxed execution using `node:worker_threads`.
 * Provides true V8 isolate boundary with resource limits,
 * hard timeouts, and MessagePort RPC bridge.
 */

import {
  Worker,
  MessageChannel,
  type ResourceLimits,
} from "node:worker_threads";
import * as crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import * as path from "node:path";
import {
  DEFAULT_SANDBOX_OPTIONS,
  DEFAULT_POOL_OPTIONS,
  type SandboxOptions,
  type PoolOptions,
  type SandboxResult,
  type RpcRequest,
  type RpcResponse,
} from "./types.js";
import { isRecord } from "../utils/type-guards.js";

function serializeWorkerBindings(
  apiBindings: Record<string, unknown>,
): Record<string, string[]> {
  const methodList: Record<string, string[]> = {};
  const topLevel: string[] = [];

  for (const [key, value] of Object.entries(apiBindings)) {
    if (typeof value === "function") {
      topLevel.push(key);
    } else if (isRecord(value)) {
      const methods = Object.entries(value)
        .filter(([, methodValue]) => typeof methodValue === "function")
        .map(([methodName]) => methodName);
      if (methods.length > 0) methodList[key] = methods;
    }
  }
  if (topLevel.length > 0) methodList["_topLevel"] = topLevel;
  return methodList;
}

function resolveMaxResultSize(): number {
  const raw = process.env["CODE_MODE_MAX_RESULT_SIZE"]
    ? parseInt(process.env["CODE_MODE_MAX_RESULT_SIZE"], 10)
    : 100 * 1024;
  if (Number.isNaN(raw) || raw <= 0) return 100 * 1024;
  return Math.min(raw, 50 * 1024 * 1024);
}

function isAsyncCallable(
  val: unknown,
): val is (...args: unknown[]) => Promise<unknown> {
  return typeof val === "function";
}

function attachWorkerHandlers(
  worker: Worker,
  hostPort: MessagePort,
  timeoutHandle: NodeJS.Timeout,
  startTime: number,
  startRss: number,
  resolve: (result: SandboxResult) => void,
): void {
  worker.on("message", (msg: SandboxResult) => {
    clearTimeout(timeoutHandle);
    hostPort.close();
    const endTime = performance.now();
    const endRss = process.memoryUsage.rss();
    msg.metrics = {
      wallTimeMs: Math.round(endTime - startTime),
      cpuTimeMs: msg.metrics.cpuTimeMs,
      memoryUsedMb: Math.round((endRss - startRss) / 1024 / 1024),
    };
    resolve(msg);
  });

  worker.on("error", (err: Error) => {
    clearTimeout(timeoutHandle);
    hostPort.close();
    resolve({
      success: false,
      error: err.message,
      stack: err.stack,
      metrics: {
        wallTimeMs: Math.round(performance.now() - startTime),
        cpuTimeMs: 0,
        memoryUsedMb: Math.round(
          (process.memoryUsage.rss() - startRss) / 1024 / 1024,
        ),
      },
    });
  });

  worker.on("exit", (exitCode) => {
    clearTimeout(timeoutHandle);
    hostPort.close();
    if (exitCode !== 0) {
      resolve({
        success: false,
        error: `Worker exited with code ${String(exitCode)} (likely timeout or OOM)`,
        metrics: {
          wallTimeMs: Math.round(performance.now() - startTime),
          cpuTimeMs: 0,
          memoryUsedMb: Math.round(
            (process.memoryUsage.rss() - startRss) / 1024 / 1024,
          ),
        },
      });
    }
  });
}

// =============================================================================
// Worker Script Path Resolution
// =============================================================================

/**
 * Resolve the worker script path relative to this module.
 * The worker-script.ts compiles to worker-script.js in the dist/ directory.
 */
function getWorkerScriptPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.join(currentDir, "worker-script.js");
}

// =============================================================================
// Worker Sandbox
// =============================================================================

/**
 * Worker-thread sandbox for secure code execution.
 * Each execution spawns a fresh worker for clean state.
 */
export class WorkerSandbox {
  private readonly options: Required<SandboxOptions>;

  constructor(options?: SandboxOptions) {
    this.options = { ...DEFAULT_SANDBOX_OPTIONS, ...options };
  }

  /**
   * Execute code in a worker thread with RPC bridge.
   *
   * @param code - JavaScript code to execute
   * @param apiBindings - Map of group → method record for RPC dispatch
   */
  async execute(
    code: string,
    apiBindings: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<SandboxResult> {
    const effectiveTimeout = timeoutMs ?? this.options.timeoutMs;
    const startTime = performance.now();
    const startRss = process.memoryUsage.rss();

    return new Promise<SandboxResult>((resolve) => {
      const methodList = serializeWorkerBindings(apiBindings);
      const { port1: hostPort, port2: workerPort } = new MessageChannel();
      const resourceLimits: ResourceLimits = {
        maxOldGenerationSizeMb: this.options.memoryLimitMb,
        maxYoungGenerationSizeMb: Math.max(
          8,
          Math.floor(this.options.memoryLimitMb / 8),
        ),
      };

      const worker = new Worker(getWorkerScriptPath(), {
        workerData: {
          code,
          methodList,
          timeoutMs: effectiveTimeout,
          rpcPort: workerPort,
          maxResultSize: resolveMaxResultSize(),
        },
        transferList: [workerPort],
        resourceLimits,
      });

      const timeoutHandle = setTimeout(() => {
        worker.terminate().catch(() => {
          // Worker already dead
        });
      }, effectiveTimeout + 1000);

      hostPort.on("message", (msg: RpcRequest) => {
        void handleRpcRequest(msg, apiBindings, hostPort, methodList);
      });

      attachWorkerHandlers(
        worker,
        hostPort,
        timeoutHandle,
        startTime,
        startRss,
        resolve,
      );
    });
  }
}

// =============================================================================
// RPC Handler (Main Thread)
// =============================================================================

/**
 * Handle an RPC request from the worker thread.
 * Looks up the method in apiBindings and sends the response back.
 */
async function handleRpcRequest(
  req: RpcRequest,
  apiBindings: Record<string, unknown>,
  hostPort: MessagePort,
  methodList: Record<string, string[]>,
): Promise<void> {
  const response: RpcResponse = { id: req.id };

  try {
    // RPC allowlist validation: verify the requested method was
    // in the serialized bindings sent to the worker. This prevents
    // a compromised worker from invoking arbitrary host methods.
    const allowedMethods = methodList[req.group];
    if (!allowedMethods?.includes(req.method)) {
      response.error = `Unauthorized method invocation: ${req.group}.${req.method}`;
      hostPort.postMessage(response);
      return;
    }

    // _topLevel methods are direct keys on apiBindings
    let target: unknown;
    if (req.group === "_topLevel") {
      target = apiBindings[req.method];
    } else {
      const groupApi = apiBindings[req.group];
      if (isRecord(groupApi)) {
        target = groupApi[req.method];
      }
    }

    if (isAsyncCallable(target)) {
      response.result = await target(...req.args);
    } else {
      response.error = `Unknown method: ${req.group}.${req.method}`;
    }
  } catch (err) {
    response.error = err instanceof Error ? err.message : String(err);
  }

  hostPort.postMessage(response);
}

// =============================================================================
// Worker Sandbox Pool
// =============================================================================

/**
 * Pool of worker-thread sandboxes for concurrent execution.
 * Creates a fresh worker for every execution to guarantee clean state.
 */
export class WorkerSandboxPool {
  private readonly options: Required<PoolOptions>;
  private readonly sandboxOptions: SandboxOptions;
  private activeCount = 0;

  constructor(sandboxOptions?: SandboxOptions, poolOptions?: PoolOptions) {
    this.sandboxOptions = sandboxOptions ?? {};
    this.options = { ...DEFAULT_POOL_OPTIONS, ...poolOptions };
  }

  /**
   * Execute code in a pooled worker sandbox.
   */
  async execute(
    code: string,
    apiBindings: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<SandboxResult> {
    if (this.activeCount >= this.options.maxInstances) {
      return {
        success: false,
        error: `Sandbox pool exhausted (max ${String(this.options.maxInstances)} concurrent executions)`,
        metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
      };
    }

    this.activeCount++;
    try {
      const sandbox = new WorkerSandbox(this.sandboxOptions);
      return await sandbox.execute(code, apiBindings, timeoutMs);
    } finally {
      this.activeCount--;
    }
  }

  /** Get the current active execution count */
  getActiveCount(): number {
    return this.activeCount;
  }

  /** Unique pool identifier */
  readonly poolId = crypto.randomUUID();
}
