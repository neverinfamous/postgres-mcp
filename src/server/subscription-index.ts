/**
 * postgres-mcp - Table Resource Subscription Indexing Helpers
 *
 * Parses `postgres://table/{name}` URIs, maintains O(1) qualified/unqualified
 * reverse indexes for DDL dispatch, and merges debounced schema-change targets.
 */

import type { DdlTableTarget, SchemaChangeEvent } from "../types/index.js";

const VALID_TABLE_URI_RE =
  /^postgres:\/\/table\/(?:([a-zA-Z_][a-zA-Z0-9_$]{0,62})\.)?([a-zA-Z_][a-zA-Z0-9_$]{0,62})$/;

export function parseTableResourceTarget(
  uri: string,
): { schema?: string; table: string } | null {
  const match = VALID_TABLE_URI_RE.exec(uri);
  if (!match) return null;
  const schema = match[1];
  const table = match[2];
  if (!table) return null;
  return schema !== undefined ? { schema, table } : { table };
}

export function mergePendingSchemaTargets(
  current: Map<string, DdlTableTarget> | "all" | null,
  event: SchemaChangeEvent,
): Map<string, DdlTableTarget> | "all" {
  if (event.targets === "all" || current === "all") {
    return "all";
  }
  const targetMap = current ?? new Map<string, DdlTableTarget>();
  for (const target of event.targets) {
    targetMap.set(
      `${target.schema.toLowerCase()}.${target.table.toLowerCase()}`,
      target,
    );
  }
  return targetMap;
}

export class TableSubscriptionIndex {
  /** Canonical schema.table -> Set of subscribed postgres://table/* URIs (for O(1) DDL dispatch) */
  private readonly qualified = new Map<string, Set<string>>();

  /** Lowercase table name -> Set of subscribed unqualified postgres://table/{name} URIs */
  private readonly unqualified = new Map<string, Set<string>>();

  public indexTableUri(uri: string): void {
    const parsed = parseTableResourceTarget(uri);
    if (parsed === null) return;
    const map = parsed.schema !== undefined ? this.qualified : this.unqualified;
    const key =
      parsed.schema !== undefined
        ? `${parsed.schema.toLowerCase()}.${parsed.table.toLowerCase()}`
        : parsed.table.toLowerCase();
    let uris = map.get(key);
    if (!uris) {
      uris = new Set<string>();
      map.set(key, uris);
    }
    uris.add(uri);
  }

  public unindexTableUri(uri: string): void {
    const parsed = parseTableResourceTarget(uri);
    if (parsed === null) return;
    const map = parsed.schema !== undefined ? this.qualified : this.unqualified;
    const key =
      parsed.schema !== undefined
        ? `${parsed.schema.toLowerCase()}.${parsed.table.toLowerCase()}`
        : parsed.table.toLowerCase();
    const uris = map.get(key);
    if (!uris) return;
    uris.delete(uri);
    if (uris.size === 0) {
      map.delete(key);
    }
  }

  public collectMatchingTableUris(
    event: SchemaChangeEvent,
    out: Set<string>,
  ): void {
    if (event.targets === "all") {
      for (const uris of this.qualified.values()) {
        for (const uri of uris) {
          out.add(uri);
        }
      }
      for (const uris of this.unqualified.values()) {
        for (const uri of uris) {
          out.add(uri);
        }
      }
      return;
    }

    for (const target of event.targets) {
      const key = `${target.schema.toLowerCase()}.${target.table.toLowerCase()}`;
      const qualifiedUris = this.qualified.get(key);
      if (qualifiedUris) {
        for (const uri of qualifiedUris) {
          out.add(uri);
        }
      }
      if (target.schema.toLowerCase() === "public") {
        const unqualifiedUris = this.unqualified.get(target.table.toLowerCase());
        if (unqualifiedUris) {
          for (const uri of unqualifiedUris) {
            out.add(uri);
          }
        }
      }
    }
  }

  public get hasSubscriptions(): boolean {
    return this.qualified.size > 0 || this.unqualified.size > 0;
  }

  public clear(): void {
    this.qualified.clear();
    this.unqualified.clear();
  }
}
