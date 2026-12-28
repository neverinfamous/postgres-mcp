/**
 * PostgreSQL Introspection Tools - Graph Analysis
 *
 * Dependency graph and topological sort tools. Re-exports createCascadeSimulatorTool from ./cascade-simulator.js.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import { isRecord } from "../../../../utils/type-guards.js";
import { fenceMetadataIdentifier } from "../../metadata-fencing.js";
import {
  DependencyGraphSchemaBase,
  DependencyGraphSchema,
  TopologicalSortSchemaBase,
  TopologicalSortSchema,
  DependencyGraphOutputSchema,
  TopologicalSortOutputSchema,
} from "../../schemas/index.js";
import type { FkEdge, TableNode } from "./helpers.js";
import {
  fetchForeignKeys,
  fetchTableNodes,
  qualifiedName,
  checkSchemaExists,
} from "./helpers.js";
import {
  detectCycles,
  topologicalSort,
  calculateMaxDepth,
} from "./algorithms.js";

export {
  parseArrayColumn,
  qualifiedName,
  checkSchemaExists,
  checkTableExists,
  fetchForeignKeys,
  fetchTableNodes,
} from "./helpers.js";
export type { FkEdge, TableNode } from "./helpers.js";
export {
  detectCycles,
  topologicalSort,
  calculateMaxDepth,
} from "./algorithms.js";
export { createCascadeSimulatorTool } from "./cascade-simulator.js";

// [INTENT]: Edges run dependent -> referenced (from -> to), opposite of buildTopoStructures' "create" direction (createAdj), matching its "drop" adjacency; rootTables have no outgoing FKs and leafTables have no incoming FKs.
function buildAdjacencyAndNodes(
  tables: TableNode[],
  fks: FkEdge[],
): {
  adjacency: Map<string, string[]>;
  allNodes: Set<string>;
  rootTables: string[];
  leafTables: string[];
} {
  const adjacency = new Map<string, string[]>();
  const allNodes = new Set<string>();
  const dependents = new Set<string>();

  for (const t of tables) {
    allNodes.add(qualifiedName(t.schema, t.table));
  }
  for (const fk of fks) {
    const from = qualifiedName(fk.fromSchema, fk.fromTable);
    const to = qualifiedName(fk.toSchema, fk.toTable);
    allNodes.add(from);
    allNodes.add(to);
    const existing = adjacency.get(from) ?? [];
    existing.push(to);
    adjacency.set(from, existing);
    dependents.add(to);
  }

  const rootTables = [...allNodes]
    .filter((n) => (adjacency.get(n)?.length ?? 0) === 0)
    .sort();
  const leafTables = [...allNodes].filter((n) => !dependents.has(n)).sort();
  return { adjacency, allNodes, rootTables, leafTables };
}

function buildGraphEdges(
  fks: FkEdge[],
  activeNodes: Set<string>,
  compact: boolean | undefined,
): Record<string, unknown>[] {
  const finalEdges = fks.filter(
    (fk) =>
      activeNodes.has(qualifiedName(fk.fromSchema, fk.fromTable)) &&
      activeNodes.has(qualifiedName(fk.toSchema, fk.toTable)),
  );
  if (compact) {
    return finalEdges.map((fk) => ({
      from: qualifiedName(fk.fromSchema, fk.fromTable),
      to: qualifiedName(fk.toSchema, fk.toTable),
    }));
  }
  return finalEdges.map((fk) => ({
    from: qualifiedName(fk.fromSchema, fk.fromTable),
    to: qualifiedName(fk.toSchema, fk.toTable),
    constraint: fk.constraintName,
    columns: fk.fromColumns.map((col, i) => ({
      from: col,
      to: fk.toColumns[i] ?? col,
    })),
    onDelete: fk.onDelete,
    onUpdate: fk.onUpdate,
  }));
}

function fenceGraphQName(qn: string, nonce: string): string {
  const idx = qn.indexOf(".");
  return idx === -1
    ? fenceMetadataIdentifier(qn, nonce)
    : `${fenceMetadataIdentifier(qn.slice(0, idx), nonce)}.${fenceMetadataIdentifier(qn.slice(idx + 1), nonce)}`;
}

function buildFencedGraphEdges(
  fks: FkEdge[],
  activeNodes: Set<string>,
  compact: boolean | undefined,
  nonce: string,
): Record<string, unknown>[] {
  return buildGraphEdges(fks, activeNodes, compact).map((e) => ({
    ...e,
    from: fenceGraphQName(typeof e["from"] === "string" ? e["from"] : "", nonce),
    to: fenceGraphQName(typeof e["to"] === "string" ? e["to"] : "", nonce),
    ...(typeof e["constraint"] === "string"
      ? { constraint: fenceMetadataIdentifier(e["constraint"], nonce) }
      : {}),
    ...(Array.isArray(e["columns"])
      ? {
          columns: e["columns"].map((c: unknown) => {
            if (typeof c === "string") {
              return fenceMetadataIdentifier(c, nonce);
            }
            if (isRecord(c)) {
              return {
                ...c,
                ...(typeof c["from"] === "string"
                  ? { from: fenceMetadataIdentifier(c["from"], nonce) }
                  : {}),
                ...(typeof c["to"] === "string"
                  ? { to: fenceMetadataIdentifier(c["to"], nonce) }
                  : {}),
              };
            }
            return c;
          }),
        }
      : {}),
  }));
}

async function handleDependencyGraph(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = DependencyGraphSchema.parse(params);
    await checkSchemaExists(adapter, parsed.schema);

    const includeRowCounts =
      parsed.includeRowCounts !== false && !parsed.compact;
    const [fks, tables] = await Promise.all([
      fetchForeignKeys(adapter, parsed.schema, parsed.excludeExtensionSchemas),
      fetchTableNodes(
        adapter,
        parsed.schema,
        parsed.excludeExtensionSchemas,
        includeRowCounts,
      ),
    ]);

    const tableMap = new Map(
      tables.map((t) => [qualifiedName(t.schema, t.table), t]),
    );
    const { adjacency, allNodes, rootTables, leafTables } =
      buildAdjacencyAndNodes(tables, fks);
    const cycles = detectCycles(adjacency);
    const maxDepth = calculateMaxDepth(adjacency, leafTables);

    const limit = Math.min(Math.max(parsed.limit ?? 100, 1), 500);
    let finalNodes = [...allNodes].sort();
    const isTruncated = finalNodes.length > limit;
    if (isTruncated) {
      finalNodes = finalNodes.slice(0, limit);
    }
    const activeNodes = new Set(finalNodes);

    const nonce = createResponseFenceNonce();
    const nodes = finalNodes.map((name) => {
      const info = tableMap.get(name);
      const dotIdx = name.indexOf(".");
      const schemaPart = dotIdx === -1 ? "public" : name.slice(0, dotIdx);
      const tablePart = dotIdx === -1 ? name : name.slice(dotIdx + 1);
      return {
        table: fenceMetadataIdentifier(tablePart, nonce),
        schema: fenceMetadataIdentifier(schemaPart, nonce),
        ...(includeRowCounts && info
          ? { rowCount: info.rowCount, sizeBytes: info.sizeBytes }
          : {}),
      };
    });
    const edges = buildFencedGraphEdges(fks, activeNodes, parsed.compact, nonce);
    const fencedCycles = cycles.map((c) => c.map((n) => fenceGraphQName(n, nonce)));

    return {
      success: true,
      ...(nodes.length > 0 ? { nodes } : {}),
      ...(edges.length > 0 ? { edges } : {}),
      ...(fencedCycles.length > 0 ? { circularDependencies: fencedCycles } : {}),
      stats: {
        totalTables: allNodes.size,
        totalRelationships: fks.length,
        maxDepth,
        ...(parsed.compact
          ? {}
          : {
              ...(rootTables.length > 0
                ? { rootTables: rootTables.map((n) => fenceGraphQName(n, nonce)) }
                : {}),
              ...(leafTables.length > 0
                ? { leafTables: leafTables.map((n) => fenceGraphQName(n, nonce)) }
                : {}),
            }),
      },
      hint: isTruncated
        ? `Result truncated to ${String(limit)} nodes. Use 'schema' filter to narrow the graph.`
        : undefined,
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_dependency_graph" });
  }
}

export function createDependencyGraphTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_dependency_graph",
    description:
      "Get the full foreign key dependency graph with row counts and circular dependency detection. Agent-optimized structured output.",
    group: "introspection",
    inputSchema: DependencyGraphSchemaBase,
    outputSchema: DependencyGraphOutputSchema,
    annotations: readOnly("Dependency Graph"),
    icons: getToolIcons("introspection", readOnly("Dependency Graph")),
    handler: (params: unknown, _context: RequestContext) =>
      handleDependencyGraph(adapter, params),
  };
}

function computeDependencyLevels(
  createOrder: string[],
  dependsOn: Map<string, Set<string>>,
): Map<string, number> {
  const levelMap = new Map<string, number>();
  for (const node of createOrder) {
    const deps = dependsOn.get(node);
    if (!deps || deps.size === 0) {
      levelMap.set(node, 0);
      continue;
    }
    let maxParentLevel = 0;
    for (const dep of deps) {
      const parentLevel = levelMap.get(dep) ?? 0;
      if (parentLevel >= maxParentLevel) {
        maxParentLevel = parentLevel + 1;
      }
    }
    levelMap.set(node, maxParentLevel);
  }
  return levelMap;
}

function buildTopoStructures(
  tables: TableNode[],
  fks: FkEdge[],
  direction: string,
): {
  adjacency: Map<string, string[]>;
  allNodes: Set<string>;
  dependsOn: Map<string, Set<string>>;
  createAdj: Map<string, string[]>;
} {
  const adjacency = new Map<string, string[]>();
  const allNodes = new Set<string>();
  const dependsOn = new Map<string, Set<string>>();
  const createAdj = new Map<string, string[]>();

  for (const t of tables) {
    allNodes.add(qualifiedName(t.schema, t.table));
  }
  for (const fk of fks) {
    const from = qualifiedName(fk.fromSchema, fk.fromTable);
    const to = qualifiedName(fk.toSchema, fk.toTable);
    allNodes.add(from);
    allNodes.add(to);
    // [INVARIANT]: Skip self-referencing FKs so single-table hierarchies do not falsely register as DDL cycles.
    if (from === to) continue;

    const deps = dependsOn.get(from) ?? new Set<string>();
    deps.add(to);
    dependsOn.set(from, deps);

    if (direction === "create") {
      const existing = adjacency.get(to) ?? [];
      existing.push(from);
      adjacency.set(to, existing);
    } else {
      const existing = adjacency.get(from) ?? [];
      existing.push(to);
      adjacency.set(from, existing);

      const createExisting = createAdj.get(to) ?? [];
      createExisting.push(from);
      createAdj.set(to, createExisting);
    }
  }
  return { adjacency, allNodes, dependsOn, createAdj };
}

async function handleTopologicalSort(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = TopologicalSortSchema.parse(params);
    await checkSchemaExists(adapter, parsed.schema);

    const direction = parsed.direction ?? "create";
    const [fks, tables] = await Promise.all([
      fetchForeignKeys(adapter, parsed.schema, parsed.excludeExtensionSchemas),
      fetchTableNodes(adapter, parsed.schema, parsed.excludeExtensionSchemas),
    ]);

    const { adjacency, allNodes, dependsOn, createAdj } = buildTopoStructures(
      tables,
      fks,
      direction,
    );
    const sorted = topologicalSort(adjacency, allNodes);
    const cycles = sorted === null ? detectCycles(adjacency) : [];

    let levelMap = new Map<string, number>();
    if (sorted) {
      const createOrder =
        direction === "create"
          ? sorted
          : (topologicalSort(createAdj, allNodes) ?? [...allNodes].sort());
      levelMap = computeDependencyLevels(createOrder, dependsOn);
    }

    const nonce = createResponseFenceNonce();
    const order = (sorted ?? [...allNodes].sort()).map((name) => {
      const dotIdx = name.indexOf(".");
      const schemaPart = dotIdx === -1 ? "public" : name.slice(0, dotIdx);
      const tablePart = dotIdx === -1 ? name : name.slice(dotIdx + 1);
      const nodeDeps = dependsOn.get(name);
      return {
        table: fenceMetadataIdentifier(tablePart, nonce),
        schema: fenceMetadataIdentifier(schemaPart, nonce),
        level: levelMap.get(name) ?? 0,
        ...(nodeDeps && nodeDeps.size > 0
          ? { dependencies: [...nodeDeps].sort().map((d) => fenceGraphQName(d, nonce)) }
          : {}),
      };
    });

    return {
      success: true,
      ...(order.length > 0 ? { order } : {}),
      direction,
      hasCycles: sorted === null,
      ...(cycles.length > 0 ? { cycles: cycles.map((c) => c.map((n) => fenceGraphQName(n, nonce))) } : {}),
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_topological_sort" });
  }
}

export function createTopologicalSortTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_topological_sort",
    description:
      "Get tables in safe DDL execution order. 'create' direction: dependencies first (for CREATE TABLE). 'drop' direction: dependents first (for DROP TABLE).",
    group: "introspection",
    inputSchema: TopologicalSortSchemaBase,
    outputSchema: TopologicalSortOutputSchema,
    annotations: readOnly("Topological Sort"),
    icons: getToolIcons("introspection", readOnly("Topological Sort")),
    handler: (params: unknown, _context: RequestContext) =>
      handleTopologicalSort(adapter, params),
  };
}
