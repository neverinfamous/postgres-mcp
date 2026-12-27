/**
 * postgres-mcp - Zod 4 Standard Schema (`~standard`) Parameter Extractor
 *
 * Extracts top-level JSON Schema parameter summaries from tool `inputSchema`s
 * using WeakMap memoization for `postgres://help/{group}` responses.
 */

import { isRecord } from "../utils/type-guards.js";

interface StandardSchemaLike {
  "~standard": {
    jsonSchema: {
      input: () => Record<string, unknown>;
    };
  };
}

function isStandardSchema(value: unknown): value is StandardSchemaLike {
  return value !== null && typeof value === "object" && "~standard" in value;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

const jsonSchemaCache = new WeakMap<object, Record<string, unknown> | null>();

export function extractJsonSchema(
  inputSchema: unknown,
): Record<string, unknown> | null {
  if (inputSchema == null || !isStandardSchema(inputSchema)) {
    return null;
  }
  const cached = jsonSchemaCache.get(inputSchema);
  if (cached !== undefined) {
    return cached;
  }
  try {
    const jsonSchema = inputSchema["~standard"].jsonSchema.input();
    jsonSchemaCache.set(inputSchema, jsonSchema);
    return jsonSchema;
  } catch {
    jsonSchemaCache.set(inputSchema, null);
    return null;
  }
}

export interface ParameterSummary {
  name: string;
  type: string;
  required: boolean;
  description?: string;
}

function resolvePropertyType(prop: Record<string, unknown>): string {
  if (prop["anyOf"] !== undefined) return "union";
  if (prop["oneOf"] !== undefined) return "union";
  if (prop["allOf"] !== undefined) return "intersection";
  if (prop["const"] !== undefined) return "literal";
  if (prop["enum"] !== undefined) return "enum";
  if (typeof prop["type"] === "string") return prop["type"];
  if (isStringArray(prop["type"])) return prop["type"].join(" | ");
  return "unknown";
}

export function extractParameterSummary(
  jsonSchema: Record<string, unknown>,
): ParameterSummary[] {
  const rawProps = jsonSchema["properties"];
  if (!isRecord(rawProps)) return [];

  const rawRequired = jsonSchema["required"];
  const requiredSet = new Set(isStringArray(rawRequired) ? rawRequired : []);

  const summaries: ParameterSummary[] = [];
  for (const [name, prop] of Object.entries(rawProps)) {
    if (!isRecord(prop)) continue;
    summaries.push({
      name,
      type: resolvePropertyType(prop),
      required: requiredSet.has(name),
      ...(typeof prop["description"] === "string"
        ? { description: prop["description"] }
        : {}),
    });
  }
  return summaries;
}
