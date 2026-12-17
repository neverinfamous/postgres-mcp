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
        priority: "HIGH",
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
    ttlMs: 300_000,
    cacheScope: "private",
    handler: async (_uri: string, _context: RequestContext) => {
      const [installedResult, availableResult] = await Promise.all([
        adapter.executeQuery(`
                SELECT 
                    e.extname,
                    e.extversion,
                    e.extrelocatable,
                    n.nspname as schema,
                    d.description
                FROM pg_extension e
                LEFT JOIN pg_namespace n ON e.extnamespace = n.oid
                LEFT JOIN pg_description d ON d.objoid = e.oid
                ORDER BY e.extname
            `),
        adapter.executeQuery(`
                SELECT name, default_version, comment
                FROM pg_available_extensions
                WHERE name NOT IN (SELECT extname FROM pg_extension)
                AND name IN ('hypopg', 'pg_stat_statements', 'vector', 'postgis', 'pg_trgm', 'fuzzystrmatch')
                ORDER BY name
            `),
      ]);
      const installed = installedResult.rows ?? [];
      const installedNames = installed.map((e: Record<string, unknown>) =>
        asString(e["extname"]),
      );
      const available = availableResult.rows ?? [];

      return {
        installedCount: installed.length,
        installedExtensions: installed,
        availableExtensions: available,
        recommendations: buildExtensionRecommendations(installedNames),
      };
    },
  };
}
