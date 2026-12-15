/**
 * PostgreSQL Insights Resource (`postgres://insights`, `S10`)
 *
 * [INTENT]: Exposes the active principal's per-principal insights memo
 * recorded via `pg_append_insight`.
 * [BOUNDARY]: Strictly pull-only (`ttlMs: 0`, `cacheScope: "private"`,
 * non-subscribable) so cached responses and `resources/subscribe` broadcasts
 * can never leak across authenticated principals.
 */

import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";
import { ASSISTANT_FOCUSED } from "../../../utils/resource-annotations.js";
import { insightsManager } from "../../../utils/insights-manager.js";

export function createInsightsResource(): ResourceDefinition {
  return {
    uri: "postgres://insights",
    name: "Business Insights Memo",
    description:
      "Per-principal memo of business insights discovered during database analysis. Populated via pg_append_insight.",
    mimeType: "text/plain",
    annotations: ASSISTANT_FOCUSED,
    ttlMs: 0,
    cacheScope: "private",
    handler: async (_uri: string, _context: RequestContext) => {
      const memo = await Promise.resolve(insightsManager.synthesizeMemo());
      return memo;
    },
  };
}
