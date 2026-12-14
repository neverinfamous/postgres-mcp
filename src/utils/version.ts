/**
 * postgres-mcp - Package Version (SSoT)
 *
 * Reads the version from package.json at runtime so it never drifts.
 * Walks up ancestor directories so it works from both `src/utils/` and bundled `dist/`.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { asString, isRecord } from "./type-guards.js";

function findPackageJsonPath(startDir: string): string {
  let dir = startDir;
  for (let i = 0; i < 4; i++) {
    const candidate = resolve(dir, "package.json");
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(startDir, "../../package.json");
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgPath = findPackageJsonPath(__dirname);
const parsedPkg: unknown = JSON.parse(readFileSync(pkgPath, "utf-8"));

/** Package version sourced from package.json (single source of truth) */
export const VERSION: string = isRecord(parsedPkg)
  ? asString(parsedPkg["version"])
  : "";
