/**
 * postgres-mcp - Code Mode Parameter Normalization
 *
 * Normalizes positional arguments to named parameter objects with
 * prototype-pollution guards (`Object.hasOwn`, forbidden `__proto__`/
 * `constructor`/`prototype` keys) and object-slot-aware trailing options.
 */

import {
  POSITIONAL_PARAM_MAP,
  ARRAY_WRAP_MAP,
  OBJECT_WRAP_MAP,
} from "./maps.js";
import { isRecord } from "../../utils/type-guards.js";

const FORBIDDEN_OPTION_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Positional parameter names whose value itself is an arbitrary JSON/filter object. */
const OBJECT_VALUE_SLOTS = new Set([
  "data",
  "value",
  "vars",
  "base",
  "overlay",
  "doc1",
  "doc2",
  "json",
  "filter",
  "documents",
]);

function safeAssignRecord(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): Record<string, unknown> {
  for (const key of Object.keys(source)) {
    if (!FORBIDDEN_OPTION_KEYS.has(key) && Object.hasOwn(source, key)) {
      target[key] = source[key];
    }
  }
  return target;
}

function sanitizeInputRecord(
  source: Record<string, unknown>,
): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  return safeAssignRecord(clean, source);
}

function normalizeSingleArg(methodName: string, arg: unknown): unknown {
  if (isRecord(arg)) {
    const sanitized = sanitizeInputRecord(arg);
    const wrapConfig = Object.hasOwn(OBJECT_WRAP_MAP, methodName)
      ? OBJECT_WRAP_MAP[methodName]
      : undefined;
    if (wrapConfig !== undefined) {
      const hasExpectedKey = wrapConfig.skipKeys.some((key) =>
        Object.hasOwn(sanitized, key),
      );
      if (!hasExpectedKey) {
        return { [wrapConfig.wrapKey]: sanitized };
      }
    }
    return sanitized;
  }

  if (Array.isArray(arg)) {
    const wrapKey = Object.hasOwn(ARRAY_WRAP_MAP, methodName)
      ? ARRAY_WRAP_MAP[methodName]
      : undefined;
    return wrapKey !== undefined ? { [wrapKey]: arg } : arg;
  }

  if (typeof arg === "string") {
    const paramMapping = Object.hasOwn(POSITIONAL_PARAM_MAP, methodName)
      ? POSITIONAL_PARAM_MAP[methodName]
      : undefined;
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
      safeAssignRecord(target, lastArg);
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
    const wrapKey = Object.hasOwn(ARRAY_WRAP_MAP, methodName)
      ? ARRAY_WRAP_MAP[methodName]
      : undefined;
    if (wrapKey !== undefined) {
      return mergeTrailingOptions({ [wrapKey]: args[0] }, args);
    }
  }

  const paramMapping = Object.hasOwn(POSITIONAL_PARAM_MAP, methodName)
    ? POSITIONAL_PARAM_MAP[methodName]
    : undefined;
  if (paramMapping === undefined) {
    return isRecord(args[0]) ? sanitizeInputRecord(args[0]) : args[0];
  }

  if (typeof paramMapping === "string") {
    return mergeTrailingOptions({ [paramMapping]: args[0] }, args);
  }

  const result: Record<string, unknown> = {};
  const lastArg = args[args.length - 1];
  const targetSlotAtLastArg = paramMapping[args.length - 1];
  const isObjectValueSlot =
    targetSlotAtLastArg !== undefined &&
    OBJECT_VALUE_SLOTS.has(targetSlotAtLastArg);

  const lastArgIsOptionsObject =
    isRecord(lastArg) &&
    (args.length > paramMapping.length ||
      !isObjectValueSlot ||
      Object.keys(lastArg).some((k) => paramMapping.includes(k)));

  const argsToMap = lastArgIsOptionsObject ? args.length - 1 : args.length;
  for (let i = 0; i < paramMapping.length && i < argsToMap; i++) {
    const key = paramMapping[i];
    if (key !== undefined && !FORBIDDEN_OPTION_KEYS.has(key)) {
      const val = args[i];
      result[key] = isRecord(val) ? sanitizeInputRecord(val) : val;
    }
  }

  if (lastArgIsOptionsObject && isRecord(lastArg)) {
    safeAssignRecord(result, lastArg);
  }

  return result;
}
