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
  for (const key in source) {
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

function sameMapping(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => v === b[i]);
  }
  return false;
}

export function hasAliasSpecificMapping(
  aliasName: string,
  canonicalName: string,
  groupName?: string,
): boolean {
  const aliasPos = resolveGroupMap(POSITIONAL_PARAM_MAP, aliasName, groupName);
  const canonPos = resolveGroupMap(POSITIONAL_PARAM_MAP, canonicalName, groupName);
  if (aliasPos !== undefined && !sameMapping(aliasPos, canonPos)) return true;

  const aliasArr = resolveGroupMap(ARRAY_WRAP_MAP, aliasName, groupName);
  const canonArr = resolveGroupMap(ARRAY_WRAP_MAP, canonicalName, groupName);
  if (aliasArr !== undefined && aliasArr !== canonArr) return true;

  const aliasObj = resolveGroupMap(OBJECT_WRAP_MAP, aliasName, groupName);
  const canonObj = resolveGroupMap(OBJECT_WRAP_MAP, canonicalName, groupName);
  return aliasObj !== undefined && aliasObj !== canonObj;
}

function resolveGroupMap<T>(
  map: Record<string, T>,
  methodName: string,
  groupName?: string,
): T | undefined {
  if (groupName !== undefined) {
    const qualified = `${groupName}.${methodName}`;
    if (Object.hasOwn(map, qualified)) {
      return map[qualified];
    }
  }
  return Object.hasOwn(map, methodName) ? map[methodName] : undefined;
}

function normalizeSingleArg(
  methodName: string,
  arg: unknown,
  groupName?: string,
): unknown {
  if (isRecord(arg)) {
    const sanitized = sanitizeInputRecord(arg);
    const wrapConfig = resolveGroupMap(OBJECT_WRAP_MAP, methodName, groupName);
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
    const wrapKey = resolveGroupMap(ARRAY_WRAP_MAP, methodName, groupName);
    return wrapKey !== undefined ? { [wrapKey]: arg } : arg;
  }

  if (
    typeof arg === "string" ||
    typeof arg === "number" ||
    typeof arg === "boolean"
  ) {
    const paramMapping = resolveGroupMap(
      POSITIONAL_PARAM_MAP,
      methodName,
      groupName,
    );
    if (typeof paramMapping === "string") {
      return { [paramMapping]: arg };
    }
    if (Array.isArray(paramMapping) && paramMapping[0] !== undefined) {
      return { [paramMapping[0]]: arg };
    }
    if (typeof arg === "string") {
      return { sql: arg, query: arg, table: arg, name: arg };
    }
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
export function normalizeParams(
  methodName: string,
  args: unknown[],
  groupName?: string,
): unknown {
  if (args.length === 0) return undefined;
  if (args.length === 1) return normalizeSingleArg(methodName, args[0], groupName);

  if (Array.isArray(args[0])) {
    const wrapKey = resolveGroupMap(ARRAY_WRAP_MAP, methodName, groupName);
    if (wrapKey !== undefined) {
      return mergeTrailingOptions({ [wrapKey]: args[0] }, args);
    }
  }

  const paramMapping = resolveGroupMap(
    POSITIONAL_PARAM_MAP,
    methodName,
    groupName,
  );
  if (paramMapping === undefined) {
    if (!isRecord(args[0])) {
      return args[0];
    }
    const sanitized = sanitizeInputRecord(args[0]);
    const wrapConfig = resolveGroupMap(OBJECT_WRAP_MAP, methodName, groupName);
    if (wrapConfig !== undefined) {
      const hasExpectedKey = wrapConfig.skipKeys.some((key) =>
        Object.hasOwn(sanitized, key),
      );
      if (!hasExpectedKey) {
        return mergeTrailingOptions({ [wrapConfig.wrapKey]: sanitized }, args);
      }
    }
    return mergeTrailingOptions(sanitized, args);
  }

  if (typeof paramMapping === "string") {
    const val = isRecord(args[0]) ? sanitizeInputRecord(args[0]) : args[0];
    return mergeTrailingOptions({ [paramMapping]: val }, args);
  }

  const result: Record<string, unknown> = {};
  const lastArg = args[args.length - 1];
  const targetSlotAtLastArg = paramMapping[args.length - 1];
  const isObjectValueSlot =
    targetSlotAtLastArg !== undefined &&
    OBJECT_VALUE_SLOTS.has(targetSlotAtLastArg);

  // [INTENT]: Treat a trailing plain object in an OBJECT_VALUE_SLOTS position as a positional value unless it contains a paramMapping key.
  const lastArgIsOptionsObject =
    isRecord(lastArg) &&
    (args.length > paramMapping.length ||
      !isObjectValueSlot ||
      paramMapping.some((k) => Object.hasOwn(lastArg, k)));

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
