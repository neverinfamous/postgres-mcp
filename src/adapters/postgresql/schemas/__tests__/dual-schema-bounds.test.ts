/**
 * Regression tests for dual-schema registration vs. handler validation parity.
 *
 * Ensures MCP-registered *SchemaBase schemas accept wrong-type/out-of-range
 * scalar inputs so handlers can return structured VALIDATION_ERROR payloads
 * instead of leaking raw SDK -32602 errors.
 */

import { describe, expect, it } from "vitest";
import {
  EmbedSchema,
  EmbedSchemaBase,
  HybridSearchSchema,
  HybridSearchSchemaBase,
  VectorClusterSchema,
  VectorClusterSchemaBase,
  VectorCreateIndexSchema,
  VectorCreateIndexSchemaBase,
  VectorDimensionReduceSchema,
  VectorDimensionReduceSchemaBase,
} from "../vector/input.js";
import { RoleListSchema, RoleListSchemaBase } from "../roles.js";
import {
  BloatRiskInput,
  ConnectionSpikeInput,
} from "../performance-input-extra.js";
import {
  GeometryColumnSchema,
  GeometryColumnSchemaBase,
} from "../postgis/basic.js";
import {
  ListViewsSchema,
  ListViewsSchemaBase,
} from "../schema-mgmt-list.js";
import { createRoleListTool } from "../../tools/roles/management.js";
import {
  createMockPostgresAdapter,
  createMockRequestContext,
} from "../../../../__tests__/mocks/index.js";
import type { PostgresAdapter } from "../../postgres-adapter.js";

describe("dual-schema registration vs. handler bounds", () => {
  it("relaxes all 16 vector *SchemaBase numeric fields to accept raw strings", () => {
    expect(
      VectorCreateIndexSchemaBase.safeParse({
        lists: "abc",
        m: "abc",
        efConstruction: "abc",
        ef_construction: "abc",
      }).success,
    ).toBe(true);
    expect(
      VectorCreateIndexSchema.safeParse({
        table: "t",
        column: "c",
        lists: "abc",
      }).success,
    ).toBe(false);

    expect(
      HybridSearchSchemaBase.safeParse({
        vectorWeight: "abc",
        limit: "abc",
      }).success,
    ).toBe(true);
    expect(
      HybridSearchSchema.safeParse({
        table: "t",
        vectorWeight: "abc",
      }).success,
    ).toBe(false);

    expect(
      VectorClusterSchemaBase.safeParse({
        k: "abc",
        clusters: "abc",
        iterations: "abc",
        sampleSize: "abc",
      }).success,
    ).toBe(true);
    expect(
      VectorClusterSchema.safeParse({
        table: "t",
        column: "c",
        k: "abc",
      }).success,
    ).toBe(false);

    expect(
      VectorDimensionReduceSchemaBase.safeParse({
        limit: "abc",
        targetDimensions: "abc",
        target_dimensions: "abc",
        dimensions: "abc",
        seed: "abc",
      }).success,
    ).toBe(true);
    expect(
      VectorDimensionReduceSchema.safeParse({
        targetDimensions: 4,
        seed: "abc",
      }).success,
    ).toBe(false);

    expect(EmbedSchemaBase.safeParse({ dimensions: "abc" }).success).toBe(true);
    expect(EmbedSchema.safeParse({ text: "hi", dimensions: "abc" }).success).toBe(
      false,
    );
  });

  it("relaxes RoleListSchemaBase.limit and returns structured VALIDATION_ERROR from handler", async () => {
    const mcpSchema = RoleListSchemaBase.partial();
    for (const badLimit of [0, -1, 1001, "abc"]) {
      expect(mcpSchema.safeParse({ limit: badLimit }).success).toBe(true);
      expect(RoleListSchema.safeParse({ limit: badLimit }).success).toBe(false);
    }

    const mockAdapter = createMockPostgresAdapter();
    const tool = createRoleListTool(mockAdapter as unknown as PostgresAdapter);
    const ctx = createMockRequestContext();

    const resZero = (await tool.handler({ limit: 0 }, ctx)) as {
      success: boolean;
      code: string;
    };
    expect(resZero.success).toBe(false);
    expect(resZero.code).toBe("VALIDATION_ERROR");

    const resStr = (await tool.handler({ limit: "abc" }, ctx)) as {
      success: boolean;
      code: string;
    };
    expect(resStr.success).toBe(false);
    expect(resStr.code).toBe("VALIDATION_ERROR");
  });

  it("aligns BloatRiskInput minRows max and ConnectionSpikeInput warningPercent min", () => {
    const bloatRes = BloatRiskInput.safeParse({ minRows: 1_000_001 });
    expect(bloatRes.success).toBe(false);
    if (!bloatRes.success) {
      expect(bloatRes.error.issues[0]?.message).toBe(
        "minRows must be between 0 and 1000000",
      );
    }

    const spikeRes = ConnectionSpikeInput.safeParse({ warningPercent: -5 });
    expect(spikeRes.success).toBe(false);
    if (!spikeRes.success) {
      expect(spikeRes.error.issues[0]?.message).toBe(
        "warningPercent must be between 10 and 100",
      );
    }
  });

  it("relaxes GeometryColumnSchemaBase.srid and aligns ListViewsSchema.truncateDefinition cap to 4096", () => {
    expect(GeometryColumnSchemaBase.safeParse({ srid: "abc" }).success).toBe(
      true,
    );
    expect(
      GeometryColumnSchema.safeParse({
        table: "t",
        column: "g",
        srid: "abc",
      }).success,
    ).toBe(false);

    expect(
      ListViewsSchemaBase.safeParse({ truncateDefinition: 5000 }).success,
    ).toBe(true);
    expect(
      ListViewsSchema.safeParse({ truncateDefinition: 4096 }).success,
    ).toBe(true);
    expect(
      ListViewsSchema.safeParse({ truncateDefinition: 0 }).success,
    ).toBe(true);
    expect(
      ListViewsSchema.safeParse({ truncateDefinition: 4097 }).success,
    ).toBe(false);
  });
});
