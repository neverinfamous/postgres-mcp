/**
 * Server Instructions & Filter-Awareness Tests
 *
 * Replaces the standalone test-filter-instructions.mjs and
 * test-instruction-levels.mjs scripts by testing parseToolFilter(),
 * getEnabledGroups(), and generateInstructions() directly in Vitest
 * without spawning child processes or requiring a database connection.
 */

import { describe, it, expect } from "vitest";
import {
  INSTRUCTIONS,
  CODE_MODE_INSTRUCTIONS,
  HELP_CONTENT,
  buildServerInstructions,
} from "../constants/server-instructions.js";
import { parseToolFilter } from "../filtering/tool-filter.js";

describe("buildServerInstructions (A1 static slim architecture)", () => {
  it("includes static slim overview and Code Mode block when pg_execute_code is enabled", () => {
    const filter = parseToolFilter(undefined);
    const instructions = buildServerInstructions(filter.enabledTools);

    expect(instructions).toContain("## Quick Access");
    expect(instructions).toContain("postgres://help");
    expect(instructions).toContain("postgres://help/gotchas");
    expect(instructions).toContain("postgres://help/{group}");
    expect(instructions).toContain("postgres://table/{name}");
    expect(instructions).toContain("resources/subscribe");
    expect(instructions).toContain("skill://<name>/SKILL.md");
    expect(instructions).toContain(CODE_MODE_INSTRUCTIONS);
  });

  it("omits Code Mode block when codemode group is not enabled", () => {
    const coreOnly = parseToolFilter("core");
    const instructions = buildServerInstructions(coreOnly.enabledTools);

    expect(instructions).toBe(INSTRUCTIONS);
    expect(instructions).not.toContain("API: `pg_group_action`");
  });

  it("includes Code Mode block when codemode is explicitly combined with a whitelist", () => {
    const coreAndCodemode = parseToolFilter("core,codemode");
    const instructions = buildServerInstructions(coreAndCodemode.enabledTools);

    expect(instructions).toContain(INSTRUCTIONS);
    expect(instructions).toContain(CODE_MODE_INSTRUCTIONS);
  });

  it("omits Code Mode block when blacklisted via -codemode", () => {
    const blacklisted = parseToolFilter("-codemode");
    const instructions = buildServerInstructions(blacklisted.enabledTools);

    expect(instructions).toBe(INSTRUCTIONS);
  });

  it("keeps HELP_CONTENT populated with gotchas and all tool-group markdown references", () => {
    expect(HELP_CONTENT.has("gotchas")).toBe(true);
    expect((HELP_CONTENT.get("gotchas") ?? "").length).toBeGreaterThan(100);
    expect(HELP_CONTENT.has("core")).toBe(true);
    expect(HELP_CONTENT.has("jsonb")).toBe(true);
    expect(HELP_CONTENT.has("vector")).toBe(true);
  });
});
