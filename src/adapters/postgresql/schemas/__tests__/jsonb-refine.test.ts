/**
 * Regression tests for JSONB schema `.refine()` deduplication.
 */

import { describe, expect, it } from "vitest";
import {
  JsonbKeysSchema,
  JsonbStripNullsSchema,
  JsonbTypeofSchema,
} from "../jsonb/basic-extra.js";
import { JsonbNormalizeSchema } from "../jsonb/advanced.js";
import { JsonbPathQuerySchema } from "../jsonb/basic.js";

const CASES = [
  {
    name: "JsonbTypeofSchema",
    schema: JsonbTypeofSchema,
    expectedMsg:
      "Either 'json' (raw string) or 'table' + 'column' (table mode) is required",
    extraValid: {},
  },
  {
    name: "JsonbKeysSchema",
    schema: JsonbKeysSchema,
    expectedMsg:
      "Either 'json' (raw string) or 'table' + 'column' (table mode) is required",
    extraValid: {},
  },
  {
    name: "JsonbStripNullsSchema",
    schema: JsonbStripNullsSchema,
    expectedMsg:
      "Either 'json' (raw json) or 'table' + 'column' (table mode) is required",
    extraValid: {},
  },
  {
    name: "JsonbNormalizeSchema",
    schema: JsonbNormalizeSchema,
    expectedMsg:
      "Either 'json' (raw string) or 'table' + 'column' (table mode) is required",
    extraValid: {},
  },
  {
    name: "JsonbPathQuerySchema",
    schema: JsonbPathQuerySchema,
    expectedMsg:
      "Either 'json' (raw string) or 'table' + 'column' (table mode) is required",
    extraValid: { path: "$" },
  },
] as const;

describe("JSONB schema combined refine deduplication", () => {
  for (const { name, schema, expectedMsg, extraValid } of CASES) {
    it(`${name} emits missing-source error once on {} and rejects partial table mode`, () => {
      const empty = schema.safeParse({});
      expect(empty.success).toBe(false);
      if (!empty.success) {
        const matches = empty.error.issues.filter(
          (issue) => issue.message === expectedMsg,
        );
        expect(matches).toHaveLength(1);
      }

      const tableOnly = schema.safeParse({ table: "test_docs", ...extraValid });
      expect(tableOnly.success).toBe(false);
      if (!tableOnly.success) {
        expect(
          tableOnly.error.issues.filter((i) => i.message === expectedMsg),
        ).toHaveLength(1);
      }

      const colOnly = schema.safeParse({ column: "data", ...extraValid });
      expect(colOnly.success).toBe(false);
      if (!colOnly.success) {
        expect(
          colOnly.error.issues.filter((i) => i.message === expectedMsg),
        ).toHaveLength(1);
      }

      const aliasValid = schema.safeParse({
        name: "test_docs",
        col: "data",
        ...extraValid,
      });
      expect(aliasValid.success).toBe(true);
    });
  }
});
