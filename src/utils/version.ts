/**
 * postgres-mcp - Package Version (SSoT)
 *
 * Reads the version from package.json at runtime so it never drifts.
 * Uses createRequire because package.json lives outside tsconfig rootDir.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { asString, isRecord } from "./type-guards.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgPath = resolve(__dirname, "../../package.json");
const parsedPkg: unknown = JSON.parse(readFileSync(pkgPath, "utf-8"));

/** Package version sourced from package.json (single source of truth) */
export const VERSION: string = isRecord(parsedPkg)
  ? asString(parsedPkg["version"])
  : "";
