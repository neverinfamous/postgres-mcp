/**
 * Mechanical E2E Tool Coverage Gate
 *
 * [INVARIANT]: Every tool registered in `TOOL_GROUPS` must be referenced in at
 * least one default Playwright `api` spec under `tests/e2e/*.spec.ts` (excluding
 * opt-in `ecosystem-live.spec.ts`), preventing silent regression below 100%.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { TOOL_GROUPS } from "../filtering/tool-constants.js";

const E2E_DIR = resolve(import.meta.dirname, "../../tests/e2e");
const EXCLUDED_SPECS = new Set(["ecosystem-live.spec.ts"]);

function readApiE2eCorpus(): { corpus: string; files: string[] } {
  const files = readdirSync(E2E_DIR)
    .filter((f) => f.endsWith(".spec.ts") && !EXCLUDED_SPECS.has(f))
    .sort();
  const corpus = files
    .map((f) => readFileSync(join(E2E_DIR, f), "utf8"))
    .join("\n");
  return { corpus, files };
}

describe("E2E tool coverage gate", () => {
  it("references 100% of TOOL_GROUPS tools across default tests/e2e/*.spec.ts", () => {
    const { corpus, files } = readApiE2eCorpus();
    expect(files.length).toBeGreaterThan(0);

    const allTools = Array.from(
      new Set(Object.values(TOOL_GROUPS).flat()),
    ).sort();
    const missing = allTools.filter((tool) => !corpus.includes(tool));

    expect(
      missing,
      `Uncovered tools in tests/e2e/*.spec.ts (${String(missing.length)}/${String(allTools.length)}): ${missing.join(", ")}`,
    ).toEqual([]);
  });

  it("contains zero test.skip() calls in default tests/e2e/*.spec.ts", () => {
    const { files } = readApiE2eCorpus();
    const skips: string[] = [];
    for (const file of files) {
      const content = readFileSync(join(E2E_DIR, file), "utf8");
      if (/\btest\.skip\s*\(/.test(content)) {
        skips.push(file);
      }
    }
    expect(skips, `test.skip() found in: ${skips.join(", ")}`).toEqual([]);
  });
});
