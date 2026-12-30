/**
 * Regression tests for standardized PostGIS TABLE_NOT_FOUND error category.
 */

import { describe, expect, it, vi } from "vitest";
import { getPostgisTools } from "../index.js";
import type { PostgresAdapter } from "../../../postgres-adapter.js";
import {
  createMockPostgresAdapter,
  createMockRequestContext,
} from "../../../../../__tests__/mocks/index.js";

describe("PostGIS TABLE_NOT_FOUND category standardization", () => {
  const cases = [
    {
      tool: "pg_geometry_column",
      params: { table: "missing_tbl", column: "geom" },
    },
    {
      tool: "pg_spatial_index",
      params: { table: "missing_tbl", column: "geom" },
    },
    {
      tool: "pg_geo_index_optimize",
      params: { table: "missing_tbl" },
    },
    {
      tool: "pg_distance",
      params: { table: "missing_tbl", point: { lat: 0, lng: 0 } },
    },
    {
      tool: "pg_geo_transform",
      params: {
        table: "missing_tbl",
        column: "geom",
        toSrid: 3857,
      },
    },
  ] as const;

  for (const { tool: toolName, params } of cases) {
    it(`${toolName} returns category: "resource" on TABLE_NOT_FOUND`, async () => {
      const mockAdapter = createMockPostgresAdapter();
      vi.mocked(mockAdapter.executeQuery).mockResolvedValue({ rows: [] });
      const tool = getPostgisTools(mockAdapter as unknown as PostgresAdapter).find(
        (t) => t.name === toolName,
      );
      if (!tool) throw new Error(`Tool ${toolName} not found`);

      const res = (await tool.handler(
        params,
        createMockRequestContext(),
      )) as Record<string, unknown>;
      expect(res["success"]).toBe(false);
      expect(res["code"]).toBe("TABLE_NOT_FOUND");
      expect(res["category"]).toBe("resource");
    });
  }
});
