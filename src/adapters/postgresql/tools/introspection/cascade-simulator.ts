/**
 * PostgreSQL Introspection Tools - Cascade Simulator
 *
 * Simulate the impact of DELETE, DROP, or TRUNCATE across foreign key cascades.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { ValidationError } from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import { fenceMetadataIdentifier } from "../../metadata-fencing.js";
import {
  CascadeSimulatorSchemaBase,
  CascadeSimulatorSchema,
  CascadeSimulatorOutputSchema,
} from "../../schemas/index.js";
import type { FkEdge, TableNode } from "./helpers.js";
import {
  fetchForeignKeys,
  fetchTableNodes,
  qualifiedName,
} from "./helpers.js";

interface AffectedEntry {
  table: string;
  schema: string;
  action: string;
  estimatedRows?: number | undefined;
  path: string[];
  depth: number;
}

interface QueueEntry {
  tableName: string;
  path: string[];
  depth: number;
}

interface CascadeStats {
  cascadeActions: number;
  blockingActions: number;
  setNullActions: number;
}

function assessCascadeSeverity(
  operation: string,
  stats: CascadeStats,
  maxDepth: number,
): "low" | "medium" | "high" | "critical" {
  if (stats.blockingActions > 0) {
    return operation === "DELETE" ? "high" : "critical";
  }
  if (operation !== "DELETE" && stats.cascadeActions > 0) {
    return "critical";
  }
  if (stats.cascadeActions > 5 || maxDepth > 3) {
    return "high";
  }
  if (stats.cascadeActions > 0) {
    return "medium";
  }
  return "low";
}

function processCascadeEdge(
  ref: FkEdge,
  current: QueueEntry,
  operation: string,
  tableMap: Map<string, TableNode>,
  visited: Set<string>,
  queue: QueueEntry[],
  affected: AffectedEntry[],
  stats: CascadeStats,
): void {
  const refQName = qualifiedName(ref.fromSchema, ref.fromTable);
  const isAlreadyVisited = visited.has(refQName);

  const action = operation === "DELETE" ? ref.onDelete : "CASCADE";
  const tableInfo = tableMap.get(refQName);
  const nextPath = [...current.path, refQName];
  const nextDepth = current.depth + 1;

  // [INVARIANT]: Already-visited CASCADE targets are still pushed and counted for multi-path visibility while skipping re-enqueue to prevent cycles.
  if (action === "CASCADE") {
    visited.add(refQName);
    stats.cascadeActions++;
    affected.push({
      table: ref.fromTable,
      schema: ref.fromSchema,
      action: "CASCADE",
      estimatedRows: tableInfo?.rowCount,
      path: nextPath,
      depth: nextDepth,
    });
    if (!isAlreadyVisited) {
      queue.push({ tableName: refQName, path: nextPath, depth: nextDepth });
    }
  } else if (action === "RESTRICT" || action === "NO ACTION") {
    stats.blockingActions++;
    affected.push({
      table: ref.fromTable,
      schema: ref.fromSchema,
      action,
      estimatedRows: tableInfo?.rowCount,
      path: nextPath,
      depth: nextDepth,
    });
  } else if (action === "SET NULL" || action === "SET DEFAULT") {
    stats.setNullActions++;
    affected.push({
      table: ref.fromTable,
      schema: ref.fromSchema,
      action,
      estimatedRows: tableInfo?.rowCount,
      path: nextPath,
      depth: nextDepth,
    });
  }
}

function fenceQName(qn: string, nonce: string): string {
  const idx = qn.indexOf(".");
  return idx === -1
    ? fenceMetadataIdentifier(qn, nonce)
    : `${fenceMetadataIdentifier(qn.slice(0, idx), nonce)}.${fenceMetadataIdentifier(qn.slice(idx + 1), nonce)}`;
}

function buildCascadeResponse(
  sourceQName: string,
  operation: string,
  affected: AffectedEntry[],
  stats: CascadeStats,
): Record<string, unknown> {
  const maxDepth = affected.reduce((max, a) => Math.max(max, a.depth), 0);
  const severity = assessCascadeSeverity(operation, stats, maxDepth);
  const nonce = createResponseFenceNonce();
  const fencedAffected = affected.map((a) => ({
    ...a,
    schema: fenceMetadataIdentifier(a.schema, nonce),
    table: fenceMetadataIdentifier(a.table, nonce),
    path: a.path.map((p) => fenceQName(p, nonce)),
  }));
  return {
    success: true,
    sourceTable: fenceQName(sourceQName, nonce),
    operation,
    ...(fencedAffected.length > 0 ? { affectedTables: fencedAffected } : {}),
    severity,
    stats: {
      totalTablesAffected: affected.length,
      cascadeActions: stats.cascadeActions,
      blockingActions: stats.blockingActions,
      setNullActions: stats.setNullActions,
      maxDepth,
    },
  };
}

async function handleCascadeSimulator(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = CascadeSimulatorSchema.parse(params);
    const schema =
      parsed.schema !== undefined && parsed.schema.trim() !== ""
        ? parsed.schema
        : "public";
    const operation = parsed.operation ?? "DELETE";
    const sourceQName = qualifiedName(schema, parsed.table);

    // [INVARIANT]: Pass undefined, false so cross-schema incoming FK cascades targeting parsed.schema are never dropped.
    const [fks, tables] = await Promise.all([
      fetchForeignKeys(adapter, undefined, false),
      fetchTableNodes(adapter, undefined, false),
    ]);

    const tableMap = new Map(
      tables.map((t) => [qualifiedName(t.schema, t.table), t]),
    );
    if (!tableMap.has(sourceQName)) {
      throw new ValidationError(
        `Table '${sourceQName}' does not exist. Use pg_list_tables to verify.`,
      );
    }

    const referencedBy = new Map<string, FkEdge[]>();
    for (const fk of fks) {
      const to = qualifiedName(fk.toSchema, fk.toTable);
      const existing = referencedBy.get(to) ?? [];
      existing.push(fk);
      referencedBy.set(to, existing);
    }

    const affected: AffectedEntry[] = [];
    const visited = new Set<string>([sourceQName]);
    const queue: QueueEntry[] = [
      { tableName: sourceQName, path: [sourceQName], depth: 0 },
    ];
    const stats: CascadeStats = {
      cascadeActions: 0,
      blockingActions: 0,
      setNullActions: 0,
    };

    let head = 0;
    while (head < queue.length) {
      const current = queue[head++];
      if (current === undefined) break;
      const refs = referencedBy.get(current.tableName) ?? [];
      for (const ref of refs) {
        processCascadeEdge(
          ref,
          current,
          operation,
          tableMap,
          visited,
          queue,
          affected,
          stats,
        );
      }
    }

    return buildCascadeResponse(sourceQName, operation, affected, stats);
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_cascade_simulator",
    });
  }
}

export function createCascadeSimulatorTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_cascade_simulator",
    description:
      "Simulate the impact of DELETE, DROP, or TRUNCATE on a table. Returns affected tables, estimated row counts, cascade paths, and severity assessment.",
    group: "introspection",
    inputSchema: CascadeSimulatorSchemaBase,
    outputSchema: CascadeSimulatorOutputSchema,
    annotations: readOnly("Cascade Simulator"),
    icons: getToolIcons("introspection", readOnly("Cascade Simulator")),
    handler: (params: unknown, _context: RequestContext) =>
      handleCascadeSimulator(adapter, params),
  };
}
