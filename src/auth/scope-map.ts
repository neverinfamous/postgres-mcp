/**
 * postgres-mcp - Annotation-Bounded Tool Scope Map
 *
 * [INVARIANT]: Computes a monotonic required OAuth scope for every tool:
 *   `maxScope(groupScope / overrideScope, tool.requiredScopes, annotationFloor)`
 * where `destructiveHint === true` -> `admin` and `readOnlyHint !== true` -> `write`.
 * This structurally eliminates `TOOL_SCOPE_OVERRIDES` omission vulnerabilities.
 */

import type { ToolDefinition } from "../types/index.js";
import { TOOL_GROUPS } from "../filtering/tool-constants.js";
import { isToolGroup } from "../filtering/tool-filter.js";
import { SCOPES, TOOL_GROUP_SCOPES, TOOL_SCOPE_OVERRIDES } from "./scopes.js";
import type { StandardScope } from "./scopes.js";

const SCOPE_RANK: Record<StandardScope, number> = {
  read: 0,
  write: 1,
  admin: 2,
  full: 3,
};

export function maxStandardScope(
  a: StandardScope,
  b: StandardScope,
): StandardScope {
  return SCOPE_RANK[a] >= SCOPE_RANK[b] ? a : b;
}

export function computeAnnotationScopeFloor(
  tool: Pick<ToolDefinition, "annotations" | "requiredScopes">,
): StandardScope {
  let floor: StandardScope = SCOPES.READ;
  if (tool.annotations?.destructiveHint === true) {
    floor = maxStandardScope(floor, SCOPES.ADMIN);
  } else if (tool.annotations?.readOnlyHint !== true) {
    floor = maxStandardScope(floor, SCOPES.WRITE);
  }
  if (tool.requiredScopes) {
    for (const s of tool.requiredScopes) {
      if (s === "admin" || s === "write" || s === "read") {
        floor = maxStandardScope(floor, s);
      } else {
        const raw: string = s;
        if (raw === "full") {
          floor = maxStandardScope(floor, SCOPES.FULL);
        }
      }
    }
  }
  return floor;
}

const toolScopeMap = new Map<string, StandardScope>();

for (const [group, tools] of Object.entries(TOOL_GROUPS)) {
  if (!isToolGroup(group)) continue;
  const scope = TOOL_GROUP_SCOPES[group];
  for (const toolName of tools) {
    toolScopeMap.set(toolName, scope);
  }
}

for (const [toolName, scope] of Object.entries(TOOL_SCOPE_OVERRIDES)) {
  if (scope) {
    toolScopeMap.set(toolName, scope);
  }
}

/**
 * Bind tool definitions into `toolScopeMap` so annotation floors (`readOnlyHint`,
 * `destructiveHint`, `requiredScopes`) monotonically raise any under-scoped entry.
 */
export function registerToolScopeMetadata(
  tools: readonly Pick<
    ToolDefinition,
    "name" | "annotations" | "requiredScopes"
  >[],
): void {
  for (const tool of tools) {
    const base = toolScopeMap.get(tool.name) ?? SCOPES.ADMIN;
    const floor = computeAnnotationScopeFloor(tool);
    toolScopeMap.set(tool.name, maxStandardScope(base, floor));
  }
}

export function resolveToolRequiredScope(
  tool: Pick<ToolDefinition, "name" | "annotations" | "requiredScopes">,
): StandardScope {
  const base = toolScopeMap.get(tool.name);
  const floor = computeAnnotationScopeFloor(tool);
  return base !== undefined ? maxStandardScope(base, floor) : maxStandardScope(SCOPES.ADMIN, floor);
}

export function getRequiredScope(toolName: string): StandardScope {
  return toolScopeMap.get(toolName) ?? SCOPES.ADMIN;
}

export function getToolScopeMap(): ReadonlyMap<string, StandardScope> {
  return toolScopeMap;
}
