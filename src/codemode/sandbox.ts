/**
 * postgres-mcp - Code Mode Sandbox (`isolated-vm`)
 *
 * [BOUNDARY]: In-process V8 isolate sandbox via `isolated-vm`.
 * Every `execute()` runs in a fresh, single-use V8 C++ isolate with zero shared
 * JS heap, zero host realm constructors, pre-execution `acorn` AST validation,
 * and unconditional isolate disposal in `finally`.
 */

import ivm from "isolated-vm";
import { logger } from "../utils/logger.js";
import {
  DEFAULT_SANDBOX_OPTIONS,
  DEFAULT_POOL_OPTIONS,
  DEFAULT_SECURITY_CONFIG,
  type SandboxOptions,
  type PoolOptions,
  type SandboxResult,
} from "./types.js";
import { validateAstAndExtractOffset } from "./ast-validator.js";
import { executePgIsolate } from "./sandbox-ivm.js";
import {
  disposeWarmIsolateEnv,
  prewarmIsolateEnv,
  type WarmIsolateEnv,
} from "./sandbox-ivm-runner.js";

function validateSandboxCodeInput(code: unknown): SandboxResult | null {
  if (typeof code !== "string") {
    return {
      success: false,
      error: "Code must be a string",
      metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
    };
  }
  // [BOUNDARY]: `code.length * 3` is a conservative UTF-8 byte upper bound that skips Buffer.byteLength on short strings before AST parsing.
  const maxCodeLen = DEFAULT_SECURITY_CONFIG.maxCodeLength;
  if (
    code.length > maxCodeLen ||
    (code.length * 3 > maxCodeLen &&
      Buffer.byteLength(code, "utf8") > maxCodeLen)
  ) {
    return {
      success: false,
      error: `Code exceeds maximum length of ${String(maxCodeLen)} bytes`,
      metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
    };
  }
  return null;
}

export class CodeModeSandbox {
  private readonly options: Required<SandboxOptions>;
  private disposed = false;
  private readonly logBuffer: string[] = [];
  private warmEnvPromise: Promise<WarmIsolateEnv | null> | null = null;
  private prewarmTimer: ReturnType<typeof setImmediate> | null = null;

  private constructor(options: Required<SandboxOptions>, deferPrewarm = false) {
    this.options = options;
    if (deferPrewarm) {
      this.prewarmTimer = setImmediate(() => {
        this.prewarmTimer = null;
        if (!this.disposed && this.warmEnvPromise === null) {
          this.warmEnvPromise = prewarmIsolateEnv(
            ivm,
            this.options.memoryLimitMb,
          );
        }
      });
      this.prewarmTimer.unref();
    } else {
      this.warmEnvPromise = prewarmIsolateEnv(ivm, this.options.memoryLimitMb);
    }
  }

  static create(
    options?: SandboxOptions,
    deferPrewarm = false,
  ): CodeModeSandbox {
    const opts = { ...DEFAULT_SANDBOX_OPTIONS, ...options };
    return new CodeModeSandbox(opts, deferPrewarm);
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

    const inputError = validateSandboxCodeInput(code);
    if (inputError !== null) {
      return inputError;
    }

    const { error: astError, autoReturnOffset } =
      validateAstAndExtractOffset(code);
    if (astError !== null) {
      return astError;
    }

    const rawTimeout =
      timeoutMs !== undefined && Number.isFinite(timeoutMs)
        ? timeoutMs
        : this.options.timeoutMs;
    const effectiveTimeout = Math.min(
      Math.max(1, rawTimeout),
      DEFAULT_SANDBOX_OPTIONS.timeoutMs,
    );
    if (this.prewarmTimer !== null) {
      clearImmediate(this.prewarmTimer);
      this.prewarmTimer = null;
    }
    const currentWarmPromise = this.warmEnvPromise;
    this.warmEnvPromise = null;

    const execRes = await executePgIsolate({
      ivmLib: ivm,
      code,
      apiBindings,
      effectiveTimeout,
      memoryLimitMb: this.options.memoryLimitMb,
      cpuLimitMs: this.options.cpuLimitMs,
      warmEnvPromise: currentWarmPromise,
      autoReturnOffset,
    });

    if (execRes.logs.length > 0) {
      this.logBuffer.push(...execRes.logs);
      if (this.logBuffer.length > 1000) {
        this.logBuffer.splice(0, this.logBuffer.length - 1000);
      }
    }

    if (!this.disposed && this.prewarmTimer === null) {
      this.prewarmTimer = setImmediate(() => {
        this.prewarmTimer = null;
        if (!this.disposed && this.warmEnvPromise === null) {
          this.warmEnvPromise = prewarmIsolateEnv(
            ivm,
            this.options.memoryLimitMb,
          );
        }
      });
      this.prewarmTimer.unref();
    }

    const { logs: _logs, ...sandboxResult } = execRes;
    return sandboxResult;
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
    this.logBuffer.length = 0;
    if (this.prewarmTimer !== null) {
      clearImmediate(this.prewarmTimer);
      this.prewarmTimer = null;
    }
    const pendingWarm = this.warmEnvPromise;
    this.warmEnvPromise = null;
    if (pendingWarm !== null) {
      void pendingWarm.then((env) => {
        if (env !== null) {
          disposeWarmIsolateEnv(env);
        }
      });
    }
  }
}

export class SandboxPool {
  private readonly options: Required<PoolOptions>;
  private readonly sandboxOptions: Required<SandboxOptions>;
  private readonly available: CodeModeSandbox[] = [];
  private readonly inUse = new Set<CodeModeSandbox>();
  private initialized = false;
  private disposed = false;
  private cleanupInterval: NodeJS.Timeout | null = null;

  constructor(poolOptions?: PoolOptions, sandboxOptions?: SandboxOptions) {
    this.options = { ...DEFAULT_POOL_OPTIONS, ...poolOptions };
    this.sandboxOptions = { ...DEFAULT_SANDBOX_OPTIONS, ...sandboxOptions };
  }

  initialize(): void {
    if (this.initialized || this.disposed) {
      return;
    }
    this.initialized = true;

    logger.info(
      `Initializing isolate sandbox pool with ${String(this.options.minInstances)} instances`,
      { module: "CODEMODE" as const },
    );

    for (let i = 0; i < this.options.minInstances; i++) {
      const sandbox = CodeModeSandbox.create(this.sandboxOptions, i > 0);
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
      const sandbox = this.available.shift();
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

  getActiveCount(): number {
    return this.inUse.size;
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
