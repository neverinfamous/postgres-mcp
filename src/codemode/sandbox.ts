/**
 * postgres-mcp - Code Mode Sandbox
 *
 * Sandboxed execution environment using Node.js vm module with:
 * - V8 `codeGeneration: { strings: false, wasm: false }` (blocks Function/eval at engine level)
 * - Zero host-realm constructors injected (uses isolated VM realm built-ins with frozen prototypes)
 * - Null-prototype closure-captured host bridges for `console` and `pg.*` RPC so user code
 *   cannot traverse `.constructor` or Promise prototypes back to the host Node.js realm.
 */

import vm from "node:vm";
import { logger } from "../utils/logger.js";
import {
  DEFAULT_SANDBOX_OPTIONS,
  DEFAULT_POOL_OPTIONS,
  type SandboxOptions,
  type PoolOptions,
  type SandboxResult,
  type ExecutionMetrics,
} from "./types.js";
import { transformAutoReturn } from "./auto-return.js";

const SCRIPT_CACHE_MAX = 50;
const IIFE_PREFIX = "\n(async () => {\n";
const IIFE_SUFFIX = "\n})();\n";

const BOOTSTRAP_REALM_SCRIPT = `(function(hostLog) {
  "use strict";
  const formatVal = (a) => {
    try {
      return typeof a === "object" && a !== null ? JSON.stringify(a) : String(a);
    } catch {
      return String(a);
    }
  };
  const joinArgs = (args) => {
    let out = "";
    for (let i = 0; i < args.length; i++) {
      if (i > 0) out += " ";
      out += formatVal(args[i]);
    }
    return out;
  };
  const g = globalThis;
  g.console = Object.freeze({
    log: (...args) => { hostLog(joinArgs(args)); },
    warn: (...args) => { hostLog("[WARN] " + joinArgs(args)); },
    error: (...args) => { hostLog("[ERROR] " + joinArgs(args)); },
    info: (...args) => { hostLog("[INFO] " + joinArgs(args)); },
    debug: (...args) => { hostLog("[DEBUG] " + joinArgs(args)); },
  });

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
    if (B && (typeof B === "function" || typeof B === "object")) {
      if (B.prototype) {
        try { Object.freeze(B.prototype); } catch {}
      }
      try { Object.freeze(B); } catch {}
    }
  }

  g.require = undefined;
  g.process = undefined;
  g.global = undefined;
  g.__dirname = undefined;
  g.__filename = undefined;
  g.module = undefined;
  g.exports = undefined;
  g.setTimeout = undefined;
  g.setInterval = undefined;
  g.setImmediate = undefined;
  g.Proxy = undefined;
  g.globalThis = undefined;
})`;

const BIND_PG_SURFACE_SCRIPT = `(function(hostDispatch, shapeJson) {
  "use strict";
  const shape = JSON.parse(shapeJson);
  const pgSurface = {};

  const makeRealmMethod = (group, method) => (...args) => {
    const res = hostDispatch(group, method, args);
    if (res !== null && (typeof res === "object" || typeof res === "function") && typeof res.then === "function") {
      return new Promise((resolve, reject) => {
        res.then(resolve, (err) => {
          const msg = err && typeof err.message === "string" ? err.message : String(err);
          reject(new Error(msg));
        });
      });
    }
    return res;
  };

  const groups = shape.groups;
  const groupKeys = Object.keys(groups);
  for (let i = 0; i < groupKeys.length; i++) {
    const g = groupKeys[i];
    const methods = groups[g];
    const grpObj = {};
    for (let j = 0; j < methods.length; j++) {
      const m = methods[j];
      grpObj[m] = makeRealmMethod(g, m);
    }
    pgSurface[g] = grpObj;
  }

  const topLevel = shape.topLevel;
  for (let i = 0; i < topLevel.length; i++) {
    const t = topLevel[i];
    pgSurface[t] = makeRealmMethod("_top", t);
  }

  return pgSurface;
})`;

type BindPgFn = (
  hostDispatch: (group: string, method: string, args: unknown[]) => unknown,
  shapeJson: string,
) => unknown;

function isCallable(
  val: unknown,
): val is (...args: unknown[]) => unknown {
  return typeof val === "function";
}

function collectBindingsShape(apiBindings: Record<string, unknown>): {
  groupsShape: Record<string, string[]>;
  topLevelShape: string[];
} {
  const groupsShape: Record<string, string[]> = {};
  const topLevelShape: string[] = [];
  for (const [key, val] of Object.entries(apiBindings)) {
    if (typeof val === "function") topLevelShape.push(key);
    else if (typeof val === "object" && val !== null) {
      groupsShape[key] = Object.entries(val)
        .filter(([, mVal]) => typeof mVal === "function")
        .map(([mKey]) => mKey);
    }
  }
  return { groupsShape, topLevelShape };
}

function createHostDispatch(
  apiBindings: Record<string, unknown>,
): (group: string, method: string, args: unknown[]) => unknown {
  const dispatch = (group: string, method: string, args: unknown[]): unknown => {
    if (group === "_top") {
      const topFn = apiBindings[method];
      if (!isCallable(topFn)) throw new Error(`Method pg.${method} is not a function`);
      return topFn(...args);
    }
    const grp = apiBindings[group];
    const fn: unknown = typeof grp === "object" && grp !== null ? Reflect.get(grp, method) : undefined;
    if (!isCallable(fn)) throw new Error(`Method pg.${group}.${method} is not a function`);
    return fn(...args);
  };
  Object.setPrototypeOf(dispatch, null);
  return dispatch;
}

export class CodeModeSandbox {
  private readonly context: vm.Context;
  private readonly bindPgFn: BindPgFn;
  private readonly options: Required<SandboxOptions>;
  private disposed = false;
  private readonly logBuffer: string[];
  private readonly scriptCache = new Map<string, vm.Script>();

  private constructor(
    context: vm.Context,
    bindPgFn: BindPgFn,
    options: Required<SandboxOptions>,
    logBuffer: string[],
  ) {
    this.context = context;
    this.bindPgFn = bindPgFn;
    this.options = options;
    this.logBuffer = logBuffer;
  }

  static create(options?: SandboxOptions): CodeModeSandbox {
    const opts = { ...DEFAULT_SANDBOX_OPTIONS, ...options };
    const sharedLogBuffer: string[] = [];

    // Create an empty object so V8 populates isolated context-local intrinsics
    // rather than leaking host-realm Object/Function/Array/Promise constructors.
    const context = vm.createContext(
      {},
      {
        codeGeneration: {
          strings: false,
          wasm: false,
        },
      },
    );

    const rawBindPg: unknown = vm.runInContext(BIND_PG_SURFACE_SCRIPT, context);
    const rawBootstrap: unknown = vm.runInContext(
      BOOTSTRAP_REALM_SCRIPT,
      context,
    );
    if (typeof rawBindPg !== "function" || typeof rawBootstrap !== "function") {
      throw new Error("Failed to initialize sandbox bootstrap functions");
    }
    const bindPgFn: BindPgFn = (hostDispatch, shapeJson) => {
      const bound: unknown = Reflect.apply(rawBindPg, undefined, [
        hostDispatch,
        shapeJson,
      ]);
      return bound;
    };

    const hostLog = (msg: string): void => {
      sharedLogBuffer.push(msg);
    };
    Object.setPrototypeOf(hostLog, null);
    Reflect.apply(rawBootstrap, undefined, [hostLog]);

    return new CodeModeSandbox(context, bindPgFn, opts, sharedLogBuffer);
  }

  async execute(
    code: string,
    apiBindings: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<SandboxResult> {
    if (this.disposed) {
      return {
        success: false,
        error: "Sandbox has been disposed",
        metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
      };
    }

    const effectiveTimeout = timeoutMs ?? this.options.timeoutMs;
    const startTime = performance.now();
    const startRss = process.memoryUsage.rss();

    try {
      const { groupsShape, topLevelShape } = collectBindingsShape(apiBindings);
      const hostDispatch = createHostDispatch(apiBindings);

      this.context["pg"] = this.bindPgFn(
        hostDispatch,
        JSON.stringify({ groups: groupsShape, topLevel: topLevelShape }),
      );

      const wrappedCode = IIFE_PREFIX + transformAutoReturn(code) + IIFE_SUFFIX;
      const script = this.getOrCompileScript(wrappedCode);

      const rawPromise: unknown = script.runInContext(this.context, {
        timeout: effectiveTimeout,
        breakOnSigint: true,
      });
      const result: unknown = await rawPromise;

      const endTime = performance.now();
      const endRss = process.memoryUsage.rss();

      return {
        success: true,
        result,
        metrics: this.calculateMetrics(startTime, endTime, startRss, endRss),
      };
    } catch (error: unknown) {
      const endTime = performance.now();
      const endRss = process.memoryUsage.rss();

      const errorMessage =
        error instanceof Error ? error.message : String(error);
      const stack = error instanceof Error ? error.stack : undefined;

      if (errorMessage.includes("Script execution timed out")) {
        this.dispose();
        return {
          success: false,
          error: `Execution timeout: exceeded ${String(effectiveTimeout)}ms limit`,
          stack,
          metrics: this.calculateMetrics(startTime, endTime, startRss, endRss),
        };
      }

      return {
        success: false,
        error: errorMessage,
        stack,
        metrics: this.calculateMetrics(startTime, endTime, startRss, endRss),
      };
    }
  }

  private getOrCompileScript(wrappedCode: string): vm.Script {
    const cached = this.scriptCache.get(wrappedCode);
    if (cached) {
      this.scriptCache.delete(wrappedCode);
      this.scriptCache.set(wrappedCode, cached);
      return cached;
    }

    const script = new vm.Script(wrappedCode, {
      filename: "codemode-script.js",
    });

    if (this.scriptCache.size >= SCRIPT_CACHE_MAX) {
      const oldest = this.scriptCache.keys().next().value;
      if (oldest !== undefined) {
        this.scriptCache.delete(oldest);
      }
    }

    this.scriptCache.set(wrappedCode, script);
    return script;
  }

  private calculateMetrics(
    startTime: number,
    endTime: number,
    startRss: number,
    endRss: number,
  ): ExecutionMetrics {
    return {
      wallTimeMs: Math.round(endTime - startTime),
      cpuTimeMs: Math.round(endTime - startTime),
      memoryUsedMb:
        Math.round(((endRss - startRss) / (1024 * 1024)) * 100) / 100,
    };
  }

  getConsoleOutput(): string[] {
    return [...this.logBuffer];
  }

  clearConsoleOutput(): void {
    this.logBuffer.length = 0;
  }

  isHealthy(): boolean {
    return !this.disposed;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.scriptCache.clear();
    this.logBuffer.length = 0;
  }
}

export class SandboxPool {
  private readonly options: Required<PoolOptions>;
  private readonly sandboxOptions: Required<SandboxOptions>;
  private readonly available: CodeModeSandbox[] = [];
  private readonly inUse = new Set<CodeModeSandbox>();
  private disposed = false;
  private cleanupInterval: NodeJS.Timeout | null = null;

  constructor(poolOptions?: PoolOptions, sandboxOptions?: SandboxOptions) {
    this.options = { ...DEFAULT_POOL_OPTIONS, ...poolOptions };
    this.sandboxOptions = { ...DEFAULT_SANDBOX_OPTIONS, ...sandboxOptions };
  }

  initialize(): void {
    logger.info(
      `Initializing sandbox pool with ${String(this.options.minInstances)} instances`,
      { module: "CODEMODE" as const },
    );

    for (let i = 0; i < this.options.minInstances; i++) {
      const sandbox = CodeModeSandbox.create(this.sandboxOptions);
      this.available.push(sandbox);
    }

    this.cleanupInterval = setInterval(() => {
      this.cleanup();
    }, this.options.idleTimeoutMs);
    this.cleanupInterval.unref();
  }

  acquire(): CodeModeSandbox {
    if (this.disposed) {
      throw new Error("Pool has been disposed");
    }

    while (this.available.length > 0) {
      const sandbox = this.available.pop();
      if (sandbox?.isHealthy()) {
        this.inUse.add(sandbox);
        return sandbox;
      }
      sandbox?.dispose();
    }

    const totalCount = this.inUse.size;
    if (totalCount < this.options.maxInstances) {
      const sandbox = CodeModeSandbox.create(this.sandboxOptions);
      this.inUse.add(sandbox);
      return sandbox;
    }

    throw new Error(
      `Sandbox pool exhausted (max: ${String(this.options.maxInstances)})`,
    );
  }

  release(sandbox: CodeModeSandbox): void {
    if (!this.inUse.has(sandbox)) {
      return;
    }

    this.inUse.delete(sandbox);

    if (this.disposed) {
      sandbox.dispose();
      return;
    }

    if (
      sandbox.isHealthy() &&
      this.available.length < this.options.maxInstances
    ) {
      sandbox.clearConsoleOutput();
      this.available.push(sandbox);
    } else {
      sandbox.dispose();
    }
  }

  async execute(
    code: string,
    apiBindings: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<SandboxResult> {
    const sandbox = this.acquire();
    try {
      return await sandbox.execute(code, apiBindings, timeoutMs);
    } finally {
      this.release(sandbox);
    }
  }

  private cleanup(): void {
    const healthy: CodeModeSandbox[] = [];
    for (const sandbox of this.available) {
      if (sandbox.isHealthy()) {
        healthy.push(sandbox);
      } else {
        sandbox.dispose();
      }
    }
    this.available.length = 0;
    this.available.push(...healthy);

    while (this.available.length > this.options.minInstances) {
      const sandbox = this.available.pop();
      sandbox?.dispose();
    }
  }

  getStats(): { available: number; inUse: number; max: number } {
    return {
      available: this.available.length,
      inUse: this.inUse.size,
      max: this.options.maxInstances,
    };
  }

  dispose(): void {
    if (this.disposed) return;

    this.disposed = true;

    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }

    for (const sandbox of this.available) {
      sandbox.dispose();
    }
    this.available.length = 0;

    for (const sandbox of this.inUse) {
      sandbox.dispose();
    }
    this.inUse.clear();

    logger.info("Sandbox pool disposed", { module: "CODEMODE" as const });
  }
}
