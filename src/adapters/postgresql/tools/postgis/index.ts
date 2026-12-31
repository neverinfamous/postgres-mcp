/**
 * PostgreSQL PostGIS Extension Tools
 *
 * Geospatial operations and spatial queries.
 * 15 tools total.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type { ToolDefinition } from "../../../../types/index.js";

import {
  createPostgisExtensionTool,
  createGeometryColumnTool,
  createSpatialIndexTool,
} from "./setup.js";

import {
  createPointInPolygonTool,
  createDistanceTool,
  createBufferTool,
  createIntersectionTool,
  createBoundingBoxTool,
} from "./query.js";

import { createGeocodeTool, createGeoTransformTool } from "./advanced.js";

import {
  createGeoIndexOptimizeTool,
  createGeoClusterTool,
} from "./spatial-analysis.js";

import {
  createGeometryBufferTool,
  createGeometryIntersectionTool,
  createGeometryTransformTool,
} from "./standalone.js";

export function getPostgisTools(adapter: PostgresAdapter): ToolDefinition[] {
  return [
    createPostgisExtensionTool(adapter),
    createGeometryColumnTool(adapter),
    createPointInPolygonTool(adapter),
    createDistanceTool(adapter),
    createBufferTool(adapter),
    createIntersectionTool(adapter),
    createBoundingBoxTool(adapter),
    createSpatialIndexTool(adapter),
    createGeocodeTool(adapter),
    createGeoTransformTool(adapter),
    createGeoIndexOptimizeTool(adapter),
    createGeoClusterTool(adapter),
    createGeometryBufferTool(adapter),
    createGeometryIntersectionTool(adapter),
    createGeometryTransformTool(adapter),
  ];
}

export {
  createPostgisExtensionTool,
  createGeometryColumnTool,
  createPointInPolygonTool,
  createDistanceTool,
  createBufferTool,
  createIntersectionTool,
  createBoundingBoxTool,
  createSpatialIndexTool,
  createGeocodeTool,
  createGeoTransformTool,
  createGeoIndexOptimizeTool,
  createGeoClusterTool,
  createGeometryBufferTool,
  createGeometryIntersectionTool,
  createGeometryTransformTool,
};
