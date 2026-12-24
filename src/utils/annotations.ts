/**
 * Tool Annotations Presets
 *
 * Reusable annotation configurations for common tool behavior patterns.
 * Used by all tool definition files for consistency.
 */

import type { ToolAnnotations } from "../types/index.js";

// [INVARIANT] `readOnlyHint`/`destructiveHint` drive monotonic OAuth scope floors in `src/auth/scope-map.ts` (`destructiveHint: true` -> `admin`, `readOnlyHint !== true` -> `write`); all presets must explicitly declare `openWorldHint`.

/** Read-only query tools (SELECT, EXPLAIN, metadata retrieval) */
export const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
  sensitiveHint: false,
};

/** Read-only tools that access sensitive or privileged metadata */
export const READ_ONLY_SENSITIVE: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
  sensitiveHint: true,
};

/** Standard write tools (INSERT, UPDATE, CREATE) */
export const WRITE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
  sensitiveHint: false,
};

/** Destructive tools (DELETE, DROP, TRUNCATE) */
export const DESTRUCTIVE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
  sensitiveHint: false,
};

/** Idempotent tools (CREATE IF NOT EXISTS, upserts) */
export const IDEMPOTENT: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
  sensitiveHint: false,
};

/** Admin/maintenance tools (TERMINATE, RESET) */
export const ADMIN: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
  sensitiveHint: true,
};

/** Idempotent admin/maintenance tools (VACUUM, ANALYZE, REINDEX, CREATE EXTENSION IF NOT EXISTS) */
export const ADMIN_IDEMPOTENT: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
  sensitiveHint: true,
};

// =============================================================================
// Helper Functions
// =============================================================================

/**
 * Create annotations with a custom title
 */
export function withTitle(
  title: string,
  base: ToolAnnotations = READ_ONLY,
): ToolAnnotations {
  return { title, ...base };
}

/**
 * Create read-only annotations with title
 */
export function readOnly(title: string): ToolAnnotations {
  return { title, ...READ_ONLY };
}

/**
 * Create sensitive read-only annotations with title
 */
export function readOnlySensitive(title: string): ToolAnnotations {
  return { title, ...READ_ONLY_SENSITIVE };
}

/**
 * Create write annotations with title
 */
export function write(title: string): ToolAnnotations {
  return { title, ...WRITE };
}

/**
 * Create destructive annotations with title
 */
export function destructive(title: string): ToolAnnotations {
  return { title, ...DESTRUCTIVE };
}

/**
 * Create idempotent annotations with title
 */
export function idempotent(title: string): ToolAnnotations {
  return { title, ...IDEMPOTENT };
}

/**
 * Create admin annotations with title
 */
export function admin(title: string): ToolAnnotations {
  return { title, ...ADMIN };
}

/**
 * Create idempotent admin annotations with title
 */
export function adminIdempotent(title: string): ToolAnnotations {
  return { title, ...ADMIN_IDEMPOTENT };
}

/**
 * Create read-only annotations for external network APIs (`openWorldHint: true`)
 */
export function readOnlyOpenWorld(title: string): ToolAnnotations {
  return { title, ...READ_ONLY, openWorldHint: true };
}

/**
 * Create destructive admin annotations for external network APIs (`openWorldHint: true`)
 */
export function destructiveOpenWorld(title: string): ToolAnnotations {
  return { title, ...DESTRUCTIVE, openWorldHint: true, sensitiveHint: true };
}

/**
 * Create idempotent admin annotations for external network APIs (`openWorldHint: true`)
 */
export function adminIdempotentOpenWorld(title: string): ToolAnnotations {
  return { title, ...ADMIN_IDEMPOTENT, openWorldHint: true };
}
