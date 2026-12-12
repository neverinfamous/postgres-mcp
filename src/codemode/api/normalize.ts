/**
 * postgres-mcp - Code Mode Parameter Normalization
 *
 * Normalizes positional arguments to named parameter objects.
 * Handles single positional args, multi positional args,
 * array wrapping, and object wrapping.
 */

import {
  POSITIONAL_PARAM_MAP,
  ARRAY_WRAP_MAP,
  OBJECT_WRAP_MAP,
} from "./maps.js";
import { isRecord } from "../../utils/type-guards.js";

function normalizeSingleArg(methodName: string, arg: unknown): unknown {
  if (isRecord(arg)) {
    const wrapConfig = OBJECT_WRAP_MAP[methodName];
    if (wrapConfig !== undefined) {
      const hasExpectedKey = wrapConfig.skipKeys.some((key) => key in arg);
      if (!hasExpectedKey) {
        return { [wrapConfig.wrapKey]: arg };
      }
    }
    return arg;
  }

  if (Array.isArray(arg)) {
    const wrapKey = ARRAY_WRAP_MAP[methodName];
    return wrapKey !== undefined ? { [wrapKey]: arg } : arg;
  }

  if (typeof arg === "string") {
    const paramMapping = POSITIONAL_PARAM_MAP[methodName];
    if (typeof paramMapping === "string") {
      return { [paramMapping]: arg };
    }
    if (Array.isArray(paramMapping) && paramMapping[0] !== undefined) {
      return { [paramMapping[0]]: arg };
    }
    return { sql: arg, query: arg, table: arg, name: arg };
  }

  return arg;
}

function mergeTrailingOptions(
  target: Record<string, unknown>,
  args: unknown[],
): Record<string, unknown> {
  if (args.length > 1) {
    const lastArg = args[args.length - 1];
    if (isRecord(lastArg)) {
      Object.assign(target, lastArg);
    }
  }
  return target;
}

/**
 * Normalize parameters to support positional arguments.
 * Handles both single positional args and multiple positional args.
 */
export function normalizeParams(methodName: string, args: unknown[]): unknown {
  if (args.length === 0) return undefined;
  if (args.length === 1) return normalizeSingleArg(methodName, args[0]);

  if (Array.isArray(args[0])) {
    const wrapKey = ARRAY_WRAP_MAP[methodName];
    if (wrapKey !== undefined) {
      return mergeTrailingOptions({ [wrapKey]: args[0] }, args);
    }
  }

  const paramMapping = POSITIONAL_PARAM_MAP[methodName];
  if (paramMapping === undefined) return args[0];

  if (typeof paramMapping === "string") {
    return mergeTrailingOptions({ [paramMapping]: args[0] }, args);
  }

  const result: Record<string, unknown> = {};
  const lastArg = args[args.length - 1];
  const lastArgIsOptionsObject =
    isRecord(lastArg) &&
    Object.keys(lastArg).some((k) => paramMapping.includes(k));

  const argsToMap = lastArgIsOptionsObject ? args.length - 1 : args.length;
  for (let i = 0; i < paramMapping.length && i < argsToMap; i++) {
    const key = paramMapping[i];
    if (key !== undefined) result[key] = args[i];
  }

  if (args.length > paramMapping.length || lastArgIsOptionsObject) {
    if (isRecord(lastArg)) Object.assign(result, lastArg);
  }

  return result;
}
