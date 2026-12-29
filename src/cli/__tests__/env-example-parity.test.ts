import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { OPTION_ENV_OVERRIDES } from "../config-file-schema.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

describe("OPTION_ENV_OVERRIDES / .env.example parity", () => {
  it("documents every live OPTION_ENV_OVERRIDES env var in .env.example", () => {
    const envExamplePath = path.join(REPO_ROOT, ".env.example");
    const envExample = fs.readFileSync(envExamplePath, "utf8");
    const vars = [...new Set(Object.values(OPTION_ENV_OVERRIDES).flat())].sort();

    expect(vars.length).toBeGreaterThan(0);

    const missing = vars.filter((name) => {
      const pattern = new RegExp(`\\b${escapeRegExp(name)}\\b`);
      return !pattern.test(envExample);
    });

    expect(missing).toEqual([]);
  });
});
