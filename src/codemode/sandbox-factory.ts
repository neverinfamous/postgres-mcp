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

/** Information about a sandbox mode */
export interface SandboxModeInfo {
  mode: SandboxMode;
  description: string;
  securityLevel: "production";
  isolation: string;
}

let defaultMode: SandboxMode = "isolate";

function assertIsolateMode(mode: unknown): asserts mode is SandboxMode {
  if (mode !== "isolate") {
    throw new ValidationError(
      `Unsupported sandbox mode: ${String(mode)}. Only 'isolate' (isolated-vm) is permitted for security.`,
    );
  }
}

export function setDefaultSandboxMode(mode: SandboxMode): void {
  assertIsolateMode(mode);
  defaultMode = mode;
}

export function getDefaultSandboxMode(): SandboxMode {
  return defaultMode;
}

export function getAvailableSandboxModes(): SandboxMode[] {
  return ["isolate"];
}

export function createSandbox(
  mode?: SandboxMode,
  options?: SandboxOptions,
): ISandbox {
  const resolvedMode: unknown = mode ?? defaultMode;
  assertIsolateMode(resolvedMode);
  return CodeModeSandbox.create(options);
}

export function createSandboxPool(
  mode?: SandboxMode,
  sandboxOptions?: SandboxOptions,
  poolOptions?: PoolOptions,
): ISandboxPool {
  const resolvedMode: unknown = mode ?? defaultMode;
  assertIsolateMode(resolvedMode);
  return new SandboxPool(poolOptions, sandboxOptions);
}

export function getSandboxModeInfo(mode?: SandboxMode): SandboxModeInfo {
  const resolvedMode: unknown = mode ?? defaultMode;
  assertIsolateMode(resolvedMode);
  return {
    mode: "isolate",
    description:
      "V8 C++ isolate sandbox using isolated-vm (single-use isolate per execution)",
    securityLevel: "production",
    isolation:
      "Dedicated V8 C++ heap with zero Node.js host bindings, strict AST validation, and hard memory/CPU caps",
  };
}
