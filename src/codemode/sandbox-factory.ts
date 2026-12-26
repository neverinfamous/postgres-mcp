/**
 * postgres-mcp - Sandbox Factory
 *
 * [BOUNDARY]: Enforces single-use V8 C++ isolate execution via `isolated-vm`.
 * Legacy `node:vm` and `node:worker_threads` modes are rejected fail-closed.
 */

import { CodeModeSandbox, SandboxPool } from "./sandbox.js";
import type { SandboxOptions, PoolOptions, SandboxResult } from "./types.js";
import { ValidationError } from "../types/index.js";

/** Available sandbox modes */
export type SandboxMode = "isolate";

/** Common sandbox interface */
export interface ISandbox {
  execute(
    code: string,
    bindings: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<SandboxResult>;
  dispose?: () => void;
}

/** Common pool interface */
export interface ISandboxPool {
  initialize?: () => void;
  execute(
    code: string,
    bindings: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<SandboxResult>;
  getActiveCount?: () => number;
  dispose?: () => void;
  readonly poolId?: string;
}

function assertIsolateMode(mode: unknown): asserts mode is SandboxMode {
  if (mode !== "isolate") {
    throw new ValidationError(
      `Unsupported sandbox mode: ${String(mode)}. Only 'isolate' (isolated-vm) is permitted for security.`,
    );
  }
}

export function createSandbox(
  mode?: SandboxMode,
  options?: SandboxOptions,
): ISandbox {
  const resolvedMode: unknown = mode ?? "isolate";
  assertIsolateMode(resolvedMode);
  return CodeModeSandbox.create(options);
}

export function createSandboxPool(
  mode?: SandboxMode,
  sandboxOptions?: SandboxOptions,
  poolOptions?: PoolOptions,
): ISandboxPool {
  const resolvedMode: unknown = mode ?? "isolate";
  assertIsolateMode(resolvedMode);
  return new SandboxPool(poolOptions, sandboxOptions);
}
