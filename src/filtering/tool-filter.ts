/**
 * postgres-mcp - Tool Filtering System
 *
 * Parses and applies tool filter rules from environment variables.
 * Compatible with db-mcp filtering syntax.
 *
 * Syntax:
 *   -group    → Disable all tools in a group
 *   +group    → Enable all tools in a group
 *   -tool     → Disable a specific tool
 *   +tool     → Enable a specific tool (after group disable)
 */

import type {
  ToolGroup,
  MetaGroup,
  ToolFilterConfig,
  ToolDefinition,
} from "../types/index.js";
import { ValidationError } from "../types/index.js";
import {
  SCOPES,
  TOOL_GROUP_SCOPES,
  TOOL_SCOPE_OVERRIDES,
} from "../auth/scopes.js";

/**
 * Cached list of all tool names
 * Lazy-initialized since TOOL_GROUPS is immutable
 */
let cachedAllToolNames: string[] | null = null;

/**
 * Reverse lookup map: tool name -> group
 * Lazy-initialized for O(1) tool group lookups
 */
let toolToGroupMap: Map<string, ToolGroup> | null = null;

/**
 * Canonical tool groups (`TOOL_GROUPS`) and meta-groups (`META_GROUPS`) re-exported from `tool-constants.ts`.
 */
export { TOOL_GROUPS, META_GROUPS } from "./tool-constants.js";
import { TOOL_GROUPS, META_GROUPS } from "./tool-constants.js";

/**
 * Get all tool names from all groups (cached)
 */
export function getAllToolNames(): string[] {
  if (cachedAllToolNames) {
    return cachedAllToolNames;
  }
  cachedAllToolNames = Object.values(TOOL_GROUPS).flat();
  return cachedAllToolNames;
}

/**
 * Get or initialize the tool-to-group reverse lookup map
 */
function getToolToGroupMap(): Map<string, ToolGroup> {
  if (toolToGroupMap) {
    return toolToGroupMap;
  }

  toolToGroupMap = new Map<string, ToolGroup>();
  for (const [group, tools] of Object.entries(TOOL_GROUPS)) {
    if (!isToolGroup(group)) continue;
    for (const tool of tools) {
      toolToGroupMap.set(tool, group);
    }
  }
  return toolToGroupMap;
}

/**
 * Get the group for a specific tool (O(1) lookup)
 */
export function getToolGroup(toolName: string): ToolGroup | undefined {
  return getToolToGroupMap().get(toolName);
}

/**
 * Derive the set of enabled ToolGroup names from a set of enabled tool names.
 * A group is considered enabled if at least one of its tools is in the set.
 */
export function getEnabledGroups(enabledTools: Set<string>): Set<ToolGroup> {
  const groups = new Set<ToolGroup>();
  for (const [group, tools] of Object.entries(TOOL_GROUPS)) {
    if (isToolGroup(group) && tools.some((tool) => enabledTools.has(tool))) {
      groups.add(group);
    }
  }
  return groups;
}

/**
 * Check if a name is a valid tool group
 */
export function isToolGroup(name: string): name is ToolGroup {
  return Object.hasOwn(TOOL_GROUPS, name);
}

/**
 * Check if a name is a valid workload meta-group
 */
export function isMetaGroup(name: string): name is MetaGroup {
  return Object.hasOwn(META_GROUPS, name);
}

let cachedReadonlyPresetTools: readonly string[] | null = null;
let cachedAllToolSet: ReadonlySet<string> | null = null;

function getReadonlyPresetTools(): readonly string[] {
  if (cachedReadonlyPresetTools !== null) {
    return cachedReadonlyPresetTools;
  }
  // [INVARIANT]: Static preset runs before runtime tool registration (and avoids
  // a circular import with `auth/scope-map.ts`); runtime OAuth enforcement always
  // applies the monotonic annotation floor via `scope-map.ts`.
  const readonlyTools: string[] = [];
  for (const [group, tools] of Object.entries(TOOL_GROUPS)) {
    if (!isToolGroup(group)) continue;
    const groupScope = TOOL_GROUP_SCOPES[group];
    for (const toolName of tools) {
      const effectiveScope = Object.hasOwn(TOOL_SCOPE_OVERRIDES, toolName)
        ? TOOL_SCOPE_OVERRIDES[toolName]
        : groupScope;
      if (effectiveScope === SCOPES.READ) {
        readonlyTools.push(toolName);
      }
    }
  }
  cachedReadonlyPresetTools = readonlyTools;
  return readonlyTools;
}

function resolveFilterTargets(
  target: string,
  allToolSet: ReadonlySet<string>,
): { targets: readonly string[]; isGroup: boolean; isReadonlyPreset: boolean } {
  if (isMetaGroup(target)) {
    const metaTools = META_GROUPS[target].flatMap((g) => TOOL_GROUPS[g]);
    return { targets: metaTools, isGroup: true, isReadonlyPreset: false };
  }
  if (target === "readonly") {
    return {
      targets: getReadonlyPresetTools(),
      isGroup: true,
      isReadonlyPreset: true,
    };
  }
  if (isToolGroup(target)) {
    return {
      targets: TOOL_GROUPS[target],
      isGroup: true,
      isReadonlyPreset: false,
    };
  }
  if (allToolSet.has(target)) {
    return { targets: [target], isGroup: false, isReadonlyPreset: false };
  }
  throw new ValidationError(
    `Unknown tool, group, or preset in tool filter: '${target}'`,
  );
}

/** Apply a single parsed filter token (+group, -group, +tool, -tool, starter, readonly, all). */
function applyFilterPart(
  part: string,
  allTools: readonly string[],
  allToolSet: ReadonlySet<string>,
  enabledTools: Set<string>,
  rules: ToolFilterConfig["rules"],
): boolean {
  let isInclude = true;
  let isExclude = false;
  let target = part;

  if (part.startsWith("+")) {
    isInclude = true;
    target = part.substring(1);
  } else if (part.startsWith("-")) {
    isInclude = false;
    isExclude = true;
    target = part.substring(1);
  }

  if (target === "all") {
    rules.push({
      type: isInclude ? "include" : "exclude",
      target: "all",
      isGroup: true,
    });
    if (isExclude) {
      enabledTools.clear();
    } else {
      for (const tool of allTools) enabledTools.add(tool);
    }
    return false;
  }

  const resolved = resolveFilterTargets(target, allToolSet);
  rules.push({
    type: isInclude ? "include" : "exclude",
    target,
    isGroup: resolved.isGroup,
  });

  for (const tool of resolved.targets) {
    if (isExclude) {
      enabledTools.delete(tool);
    } else {
      enabledTools.add(tool);
    }
  }
  return isInclude && resolved.isReadonlyPreset;
}

/**
 * Parse a tool filter string into structured rules.
 *
 * Fail-closed guarantees:
 * - Unknown tool, group, or preset names throw `ValidationError`.
 * - Whitelist filters NEVER auto-inject `pg_execute_code` unless `codemode` or `+pg_execute_code` is explicitly requested.
 * - `readonly` preset enables only read-only tools and sets `forceReadonlyCodeMode: true`.
 */
export function parseToolFilter(
  filterString: string | undefined,
): ToolFilterConfig {
  const allTools = getAllToolNames();
  cachedAllToolSet ??= new Set<string>(allTools);
  const allToolSet = cachedAllToolSet;

  if (!filterString || filterString.trim() === "") {
    return { raw: "", rules: [], enabledTools: new Set<string>(allTools) };
  }
  if (filterString.length > 16_384) {
    throw new ValidationError(
      "Tool filter string exceeds maximum length (16384 characters)",
    );
  }

  const rules: ToolFilterConfig["rules"] = [];
  const parts = filterString
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p);
  if (parts.length > 512) {
    throw new ValidationError(
      "Tool filter exceeds maximum rule count (512 rules)",
    );
  }

  const firstPart = parts[0];
  if (!firstPart) {
    return {
      raw: filterString,
      rules: [],
      enabledTools: new Set<string>(allTools),
    };
  }

  const startsWithExclude = firstPart.startsWith("-");
  const enabledTools = startsWithExclude
    ? new Set<string>(allTools)
    : new Set<string>();

  let forceReadonlyCodeMode = false;
  for (const part of parts) {
    if (part) {
      const enabledReadonly = applyFilterPart(
        part,
        allTools,
        allToolSet,
        enabledTools,
        rules,
      );
      if (enabledReadonly) {
        forceReadonlyCodeMode = true;
      }
    }
  }

  return {
    raw: filterString,
    rules,
    enabledTools,
    ...(forceReadonlyCodeMode ? { forceReadonlyCodeMode: true } : {}),
  };
}

/**
 * Filter a list of tool definitions based on filter configuration
 */
export function filterTools(
  tools: ToolDefinition[],
  config: ToolFilterConfig,
): ToolDefinition[] {
  return tools.filter((tool) => config.enabledTools.has(tool.name));
}

function nonEmptyEnv(name: string): string | undefined {
  const value = process.env[name];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/**
 * Get the tool filter from env (`POSTGRES_TOOL_FILTER` > `MCP_TOOL_FILTER`).
 */
export function getToolFilterFromEnv(): ToolFilterConfig {
  const filterString =
    nonEmptyEnv("POSTGRES_TOOL_FILTER") ?? nonEmptyEnv("MCP_TOOL_FILTER");
  return parseToolFilter(filterString);
}

/**
 * Generate a summary of the current filter configuration
 */
export function getFilterSummary(config: ToolFilterConfig): string {
  const allTools = getAllToolNames();
  const enabledCount = config.enabledTools.size;
  const disabledCount = allTools.length - enabledCount;

  const lines: string[] = [
    `Tool Filter Summary:`,
    `  Total tools: ${String(allTools.length)}`,
    `  Enabled: ${String(enabledCount)}`,
    `  Disabled: ${String(disabledCount)}`,
  ];

  if (config.rules.length > 0) {
    lines.push(`  Rules applied:`);
    for (const rule of config.rules) {
      const prefix = rule.type === "include" ? "+" : "-";
      const type = rule.isGroup ? "group" : "tool";
      lines.push(`    ${prefix}${rule.target} (${type})`);
    }
  }

  lines.push(`  By group:`);
  for (const [group, tools] of Object.entries(TOOL_GROUPS)) {
    const enabled = tools.filter((t) => config.enabledTools.has(t)).length;
    lines.push(`    ${group}: ${String(enabled)}/${String(tools.length)}`);
  }

  return lines.join("\n");
}
