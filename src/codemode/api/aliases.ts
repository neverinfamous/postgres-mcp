/**
 * postgres-mcp - Code Mode Top-Level Aliases
 *
 * Data-driven top-level alias definitions barrel.
 */

import { TOP_LEVEL_ALIASES_PART_1, type TopLevelAlias } from "./aliases-part1.js";
import { TOP_LEVEL_ALIASES_PART_2 } from "./aliases-part2.js";

export type { TopLevelAlias };

export const TOP_LEVEL_ALIASES: readonly TopLevelAlias[] = [
  ...TOP_LEVEL_ALIASES_PART_1,
  ...TOP_LEVEL_ALIASES_PART_2,
];
