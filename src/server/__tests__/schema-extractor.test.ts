/**
 * postgres-mcp - Schema Extractor Unit Tests
 *
 * Covers extractJsonSchema (WeakMap memoization and failure caching) and
 * extractParameterSummary (all resolvePropertyType branches, required/description
 * handling, and Zod 4 Standard Schema integration).
 */

import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  extractJsonSchema,
  extractParameterSummary,
} from "../schema-extractor.js";

describe("extractJsonSchema", () => {
  it("returns null for null, undefined, primitives, and plain objects without ~standard", () => {
    expect(extractJsonSchema(null)).toBeNull();
    expect(extractJsonSchema(undefined)).toBeNull();
    expect(extractJsonSchema("str")).toBeNull();
    expect(extractJsonSchema(42)).toBeNull();
    expect(extractJsonSchema(true)).toBeNull();
    expect(extractJsonSchema({})).toBeNull();
    expect(extractJsonSchema({ type: "object" })).toBeNull();
  });

  it("extracts JSON Schema from a real Zod 4 schema", () => {
    const schema = z.object({ id: z.string() });
    const jsonSchema = extractJsonSchema(schema);
    expect(jsonSchema).not.toBeNull();
    expect(jsonSchema?.["type"]).toBe("object");
    expect(jsonSchema?.["properties"]).toMatchObject({
      id: { type: "string" },
    });
  });

  it("memoizes extracted schemas via WeakMap per object reference", () => {
    const output = { type: "object", properties: { a: { type: "string" } } };
    const input = vi.fn(() => output);
    const schema = { "~standard": { jsonSchema: { input } } };

    const first = extractJsonSchema(schema);
    const second = extractJsonSchema(schema);

    expect(first).toBe(output);
    expect(second).toBe(output);
    expect(input).toHaveBeenCalledTimes(1);
  });

  it("catches errors thrown by ~standard.jsonSchema.input() and memoizes the null failure", () => {
    const input = vi.fn(() => {
      throw new Error("conversion failed");
    });
    const schema = { "~standard": { jsonSchema: { input } } };

    expect(extractJsonSchema(schema)).toBeNull();
    expect(extractJsonSchema(schema)).toBeNull();
    expect(input).toHaveBeenCalledTimes(1);
  });
});

describe("extractParameterSummary", () => {
  it("returns empty array when properties is missing or not a record", () => {
    expect(extractParameterSummary({})).toEqual([]);
    expect(extractParameterSummary({ properties: null })).toEqual([]);
    expect(extractParameterSummary({ properties: [] })).toEqual([]);
    expect(extractParameterSummary({ properties: "invalid" })).toEqual([]);
  });

  it("skips non-record entries inside properties", () => {
    const summary = extractParameterSummary({
      properties: {
        bad: null,
        prim: "x",
        valid: { type: "string" },
      },
    });
    expect(summary).toEqual([
      { name: "valid", type: "string", required: false },
    ]);
  });

  it("resolves every resolvePropertyType branch accurately", () => {
    const summary = extractParameterSummary({
      properties: {
        anyOfProp: { anyOf: [{ type: "string" }, { type: "number" }] },
        oneOfProp: { oneOf: [{ type: "boolean" }, { type: "null" }] },
        allOfProp: { allOf: [{ type: "object" }, { required: ["id"] }] },
        constProp: { const: "fixed" },
        enumProp: { enum: ["a", "b"] },
        strProp: { type: "string" },
        intProp: { type: "integer" },
        boolProp: { type: "boolean" },
        strArrProp: { type: ["string", "null"] },
        badArrProp: { type: [1, 2] },
        emptyProp: {},
      },
    });

    const byName = new Map(summary.map((s) => [s.name, s.type]));
    expect(byName.get("anyOfProp")).toBe("union");
    expect(byName.get("oneOfProp")).toBe("union");
    expect(byName.get("allOfProp")).toBe("intersection");
    expect(byName.get("constProp")).toBe("literal");
    expect(byName.get("enumProp")).toBe("enum");
    expect(byName.get("strProp")).toBe("string");
    expect(byName.get("intProp")).toBe("integer");
    expect(byName.get("boolProp")).toBe("boolean");
    expect(byName.get("strArrProp")).toBe("string | null");
    expect(byName.get("badArrProp")).toBe("unknown");
    expect(byName.get("emptyProp")).toBe("unknown");
  });

  it("handles required arrays and ignores malformed non-string-array required values", () => {
    const withRequired = extractParameterSummary({
      properties: {
        a: { type: "string" },
        b: { type: "number" },
      },
      required: ["a"],
    });
    expect(withRequired).toEqual([
      { name: "a", type: "string", required: true },
      { name: "b", type: "number", required: false },
    ]);

    const withMalformed = extractParameterSummary({
      properties: {
        a: { type: "string" },
      },
      required: [123],
    });
    expect(withMalformed).toEqual([
      { name: "a", type: "string", required: false },
    ]);
  });

  it("preserves string descriptions and omits description key when absent or non-string", () => {
    const summary = extractParameterSummary({
      properties: {
        withDesc: { type: "string", description: "Table name" },
        noDesc: { type: "number" },
        badDesc: { type: "boolean", description: 42 },
      },
    });

    expect(summary[0]).toEqual({
      name: "withDesc",
      type: "string",
      required: false,
      description: "Table name",
    });
    expect(summary[1]).toEqual({
      name: "noDesc",
      type: "number",
      required: false,
    });
    expect("description" in (summary[1] ?? {})).toBe(false);
    expect("description" in (summary[2] ?? {})).toBe(false);
  });

  it("integrates end-to-end with a real Zod 4 schema", () => {
    const schema = z.object({
      query: z.string().describe("SQL"),
      mode: z.enum(["fast", "full"]).optional(),
      filter: z.union([z.string(), z.number()]).optional(),
    });

    const jsonSchema = extractJsonSchema(schema);
    expect(jsonSchema).not.toBeNull();
    const summary = extractParameterSummary(jsonSchema ?? {});
    expect(summary).toEqual([
      { name: "query", type: "string", required: true, description: "SQL" },
      { name: "mode", type: "enum", required: false },
      { name: "filter", type: "string | number", required: false },
    ]);
  });
});
