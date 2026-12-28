/**
 * Extensions Resource
 *
 * Extension inventory with versions and installation recommendations.
 */

import type { PostgresAdapter } from "../postgres-adapter.js";
import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";
import { LOW_PRIORITY } from "../../../utils/resource-annotations.js";
import { asString } from "../../../utils/type-guards.js";
import { createResponseFenceNonce } from "../../../utils/log-sanitizer.js";
import {
  fenceMetadataComment,
  fenceMetadataIdentifier,
} from "../metadata-fencing.js";

interface ExtensionRecommendation {
  extension: string;
  priority: "HIGH" | "MEDIUM" | "OPTIONAL";
  sql: string;
  reason: string;
}

const CRITICAL_EXTENSIONS = ["pg_stat_statements", "hypopg"] as const;
const OPTIONAL_EXTENSIONS = [
  "vector",
  "postgis",
  "pg_trgm",
  "fuzzystrmatch",
] as const;

const OPTIONAL_REASON_MAP: Record<string, string> = {
  vector: "Enables AI-native semantic search",
  postgis: "Enables geospatial operations",
  pg_trgm: "Enables fuzzy text search",
  fuzzystrmatch: "Enables phonetic matching",
};

function buildExtensionRecommendations(
  installedNames: readonly string[],
): ExtensionRecommendation[] {
  const recommendations: ExtensionRecommendation[] = [];

  for (const extName of CRITICAL_EXTENSIONS) {
    if (!installedNames.includes(extName)) {
      recommendations.push({
        extension: extName,
        priority: extName === "pg_stat_statements" ? "HIGH" : "MEDIUM",
        sql: `CREATE EXTENSION IF NOT EXISTS ${extName};`,
        reason:
          extName === "pg_stat_statements"
            ? "Critical for performance monitoring"
            : "Enables risk-free index testing",
      });
    }
  }

  for (const extName of OPTIONAL_EXTENSIONS) {
    if (!installedNames.includes(extName)) {
      recommendations.push({
        extension: extName,
        priority: "OPTIONAL",
        sql: `CREATE EXTENSION IF NOT EXISTS ${extName};`,
        reason: OPTIONAL_REASON_MAP[extName] ?? "Adds useful functionality",
      });
    }
  }

  return recommendations;
}

function fenceExtensionRow(
  row: Record<string, unknown>,
  identKeys: readonly string[],
  commentKeys: readonly string[],
  nonce: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  for (const key of identKeys) {
    if (typeof out[key] === "string" && out[key] !== "") {
      out[key] = fenceMetadataIdentifier(out[key], nonce);
    }
  }
  for (const key of commentKeys) {
    if (typeof out[key] === "string" && out[key] !== "") {
      out[key] = fenceMetadataComment(out[key], nonce);
    }
  }
  return out;
}

export function createExtensionsResource(
  adapter: PostgresAdapter,
): ResourceDefinition {
  return {
    uri: "postgres://extensions",
    name: "Extensions Info",
    description:
      "Installed extensions with versions and installation recommendations",
    mimeType: "application/json",
    annotations: LOW_PRIORITY,
    ttlMs: 0,
    cacheScope: "private",
    handler: async (_uri: string, _context: RequestContext) => {
      const [installedResult, availableResult] = await Promise.all([
        adapter.executeQuery(`
                SELECT 
                    e.extname,
                    e.extversion,
                    e.extrelocatable,
                    n.nspname as schema,
                    LEFT(d.description, 8193) as description
                FROM pg_extension e
                LEFT JOIN pg_namespace n ON e.extnamespace = n.oid
                LEFT JOIN pg_description d ON d.objoid = e.oid AND d.classoid = 'pg_extension'::regclass AND d.objsubid = 0
                ORDER BY e.extname
            `),
        // [INVARIANT]: Keep this SQL IN (...) list synchronized with CRITICAL_EXTENSIONS and OPTIONAL_EXTENSIONS.
        adapter.executeQuery(`
                SELECT name, default_version, LEFT(comment, 8193) as comment
                FROM pg_available_extensions
                WHERE name NOT IN (SELECT extname FROM pg_extension)
                AND name IN ('hypopg', 'pg_stat_statements', 'vector', 'postgis', 'pg_trgm', 'fuzzystrmatch')
                ORDER BY name
            `),
      ]);
      const nonce = createResponseFenceNonce();
      const installed = (installedResult.rows ?? []).map((row) =>
        fenceExtensionRow(
          row,
          ["extname", "schema"],
          ["extversion", "description"],
          nonce,
        ),
      );
      const installedNames = (installedResult.rows ?? []).map(
        (e: Record<string, unknown>) => asString(e["extname"]),
      );
      const available = (availableResult.rows ?? []).map((row) =>
        fenceExtensionRow(row, ["name"], ["default_version", "comment"], nonce),
      );

      return {
        installedCount: installed.length,
        installedExtensions: installed,
        availableExtensions: available,
        recommendations: buildExtensionRecommendations(installedNames),
      };
    },
  };
}
