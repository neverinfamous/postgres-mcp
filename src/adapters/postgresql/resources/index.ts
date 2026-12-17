/**
 * PostgreSQL MCP Resources
 *
 * Provides structured data access via URI patterns.
 * 22 resources total.
 */

import type { PostgresAdapter } from "../postgres-adapter.js";
import type { ResourceDefinition } from "../../../types/index.js";

// Core resources
import { createSchemaResource } from "./schema.js";
import { createTablesResource } from "./tables.js";
import { createSettingsResource } from "./settings.js";
import { createStatsResource } from "./stats.js";
import { createActivityResource } from "./activity.js";
import { createPoolResource } from "./pool.js";

// Observability resources
import { createCapabilitiesResource } from "./capabilities.js";
import { createPerformanceResource } from "./performance.js";
import { createHealthResource } from "./health.js";
import { createExtensionsResource } from "./extensions.js";
import { createIndexesResource } from "./indexes.js";
import { createReplicationResource } from "./replication.js";
import { createVacuumResource } from "./vacuum.js";
import { createLocksResource } from "./locks.js";

// Extension status resources
import { createCronResource } from "./cron.js";
import { createPartmanResource } from "./partman.js";
import { createKcacheResource } from "./kcache.js";
import { createVectorResource } from "./vector.js";
import { createPostgisResource } from "./postgis.js";
import { createCryptoResource } from "./crypto.js";

// Utility resources
import { createInsightsResource } from "./insights.js";

// Data resources
import { createDocstoreResource } from "./docstore.js";

/**
 * Get all PostgreSQL static resources (22 total; dynamic `postgres://table/{name}`
 * template is registered separately).
 */
export function getPostgresResources(
  adapter: PostgresAdapter,
): ResourceDefinition[] {
  return [
    // Core resources
    createSchemaResource(adapter),
    createTablesResource(adapter),
    createSettingsResource(adapter),
    createStatsResource(adapter),
    createActivityResource(adapter),
    createPoolResource(adapter),
    // Observability resources
    createCapabilitiesResource(adapter),
    createPerformanceResource(adapter),
    createHealthResource(adapter),
    createExtensionsResource(adapter),
    createIndexesResource(adapter),
    createReplicationResource(adapter),
    createVacuumResource(adapter),
    createLocksResource(adapter),
    // Extension status resources
    createCronResource(adapter),
    createPartmanResource(adapter),
    createKcacheResource(adapter),
    createVectorResource(adapter),
    createPostgisResource(adapter),
    createCryptoResource(adapter),
    // Utility resources
    createInsightsResource(),
    // Data resources
    createDocstoreResource(adapter),
  ];
}
