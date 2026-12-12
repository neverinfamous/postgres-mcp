/**
 * postgres-mcp - Tool Scope Map
 *
 * Builds a reverse lookup from tool name to required OAuth scope
 * by inverting TOOL_GROUPS × TOOL_GROUP_SCOPES. Computed once at
 * module load for O(1) per-call lookup.
 */

import { TOOL_GROUPS } from "../filtering/tool-constants.js";
import { isToolGroup } from "../filtering/tool-filter.js";
import { TOOL_GROUP_SCOPES, TOOL_SCOPE_OVERRIDES } from "./scopes.js";
import type { StandardScope } from "./scopes.js";

/**
 * Map from tool name to required minimum scope.
 * Built by inverting TOOL_GROUPS (group → tools[]) and
 * TOOL_GROUP_SCOPES (group → scope), then applying per-tool overrides.
 */
const toolScopeMap = new Map<string, StandardScope>();

// Build the reverse map at module load
for (const [group, tools] of Object.entries(TOOL_GROUPS)) {
  if (!isToolGroup(group)) continue;
  const scope = TOOL_GROUP_SCOPES[group];
  if (scope) {
    for (const toolName of tools) {
      toolScopeMap.set(toolName, scope);
    }
  }
}

// Apply per-tool overrides (e.g., core write/destructive tools)
for (const [toolName, scope] of Object.entries(TOOL_SCOPE_OVERRIDES)) {
  if (scope) {
    toolScopeMap.set(toolName, scope);
  }
}

/**
 * Get the required scope for a tool by name.
 *
 * @param toolName - The MCP tool name (e.g., "pg_read_query")
 * @returns The required scope, or "read" as a safe default for unknown tools
 */
export function getRequiredScope(toolName: string): StandardScope {
  return toolScopeMap.get(toolName) ?? "read";
}

/**
 * Get the full tool-to-scope map (for testing/debugging).
 */
export function getToolScopeMap(): ReadonlyMap<string, StandardScope> {
  return toolScopeMap;
}
