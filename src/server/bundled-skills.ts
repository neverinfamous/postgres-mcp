/**
 * postgres-mcp - Bundled SEP-2640 Agent Skills Loader
 *
 * [BOUNDARY]: Skills are static Markdown references served read-only via
 * `skills/list`, `skills/get`, and `skill://` resource reads. OAuth `read`
 * scope gating is enforced in `src/transports/http/rpc-scope-guard.ts` and
 * `src/auth/scope-enforcement.ts`.
 */

import { access } from "node:fs/promises";
import * as path from "node:path";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import { logger } from "../utils/logger.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";

/**
 * Resolves the bundled `skills/` directory relative to this module,
 * supporting both source (`src/server/`) and compiled (`dist/server/`) layouts
 * without synchronous filesystem syscalls.
 */
export async function resolveBundledSkillsDir(
  startDir: string = import.meta.dirname,
): Promise<string | undefined> {
  let dir = startDir;
  const checkLoop = async (remaining: number): Promise<string | undefined> => {
    if (remaining <= 0) return undefined;
    const candidate = path.join(dir, "skills");
    try {
      await access(path.join(candidate, "postgres", "SKILL.md"));
      return candidate;
    } catch {
      // Try next ancestor directory
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
    return checkLoop(remaining - 1);
  };
  return checkLoop(5);
}

/**
 * Loads the bundled SEP-2640 skill catalog from disk (callers should invoke once at startup and cache).
 * Returns `undefined` (never throws) if the directory is absent or unreadable.
 */
export async function loadBundledSkillCatalog(
  skillsDirOverride?: string,
): Promise<SkillCatalog | undefined> {
  const skillsDir = skillsDirOverride ?? (await resolveBundledSkillsDir());
  if (skillsDir === undefined) {
    logger.warning(
      "Bundled skills directory not found; skills are not served over MCP",
      { module: "SERVER" },
    );
    return undefined;
  }
  try {
    return await loadSkills(skillsDir, {
      onWarning: (warning) => {
        logger.warning(
          `Bundled skill catalog warning (${sanitizeLogText(warning.path)}): ${sanitizeLogText(warning.message)}`,
          { module: "SERVER" },
        );
      },
    });
  } catch (error: unknown) {
    logger.warning("Failed to load bundled skill catalog", {
      module: "SERVER",
      path: sanitizeLogText(skillsDir),
      error: sanitizeLogText(
        error instanceof Error ? error.message : String(error),
      ),
    });
    return undefined;
  }
}
