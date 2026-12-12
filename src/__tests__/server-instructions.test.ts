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
  generateInstructions,
  type InstructionLevel,
} from "../constants/server-instructions.js";
import { getEnabledGroups, parseToolFilter } from "../filtering/tool-filter.js";

const SECTIONS = {
  CORE: "## Quick Access",
  CODE_MODE: "API: `pg_group_action`",
  HELP_GROUPS: "postgres://help/{group}",
  ACTIVE_TOOLS: "## Active Tools",
} as const;

type SectionKey = keyof typeof SECTIONS;

interface MatrixCase {
  label: string;
  filter?: string | undefined;
  level?: InstructionLevel | undefined;
  expect: Record<SectionKey, boolean>;
  helpExcludes?: readonly string[];
}

function buildInstructions(
  filter?: string,
  level: InstructionLevel = "standard",
): string {
  const filterConfig = parseToolFilter(filter);
  const enabledGroups = getEnabledGroups(filterConfig.enabledTools);
  return generateInstructions(
    enabledGroups,
    level,
    filterConfig.enabledTools.size,
  );
}

const MATRIX_CASES: readonly MatrixCase[] = [
  {
    label: "full (all groups, standard level)",
    expect: {
      CORE: true,
      CODE_MODE: true,
      HELP_GROUPS: true,
      ACTIVE_TOOLS: false,
    },
  },
  {
    label: "full (all groups, essential level)",
    level: "essential",
    expect: {
      CORE: true,
      CODE_MODE: true,
      HELP_GROUPS: false,
      ACTIVE_TOOLS: false,
    },
  },
  {
    label: "full (all groups, full level)",
    level: "full",
    expect: {
      CORE: true,
      CODE_MODE: true,
      HELP_GROUPS: true,
      ACTIVE_TOOLS: true,
    },
  },
  {
    label: "core only (no silent codemode auto-injection)",
    filter: "core",
    expect: {
      CORE: true,
      CODE_MODE: false,
      HELP_GROUPS: false,
      ACTIVE_TOOLS: false,
    },
  },
  {
    label: "core + explicit codemode",
    filter: "core,codemode",
    expect: {
      CORE: true,
      CODE_MODE: true,
      HELP_GROUPS: false,
      ACTIVE_TOOLS: false,
    },
  },
  {
    label: "multiple groups (core,transactions,jsonb,schema,codemode)",
    filter: "core,transactions,jsonb,schema,codemode",
    expect: {
      CORE: true,
      CODE_MODE: true,
      HELP_GROUPS: true,
      ACTIVE_TOOLS: false,
    },
  },
  {
    label: "multiple groups + full level",
    filter: "core,transactions,jsonb,schema,codemode",
    level: "full",
    expect: {
      CORE: true,
      CODE_MODE: true,
      HELP_GROUPS: true,
      ACTIVE_TOOLS: true,
    },
  },
  {
    label: "blacklist -codemode (no code mode)",
    filter: "-codemode",
    expect: {
      CORE: true,
      CODE_MODE: false,
      HELP_GROUPS: true,
      ACTIVE_TOOLS: false,
    },
  },
  {
    label: "blacklist -vector,-postgis (groups absent from help)",
    filter: "-vector,-postgis",
    expect: {
      CORE: true,
      CODE_MODE: true,
      HELP_GROUPS: true,
      ACTIVE_TOOLS: false,
    },
    helpExcludes: ["vector", "postgis"],
  },
];

describe("Server Instructions — Filter × Level Matrix", () => {
  for (const tc of MATRIX_CASES) {
    it(tc.label, () => {
      const instructions = buildInstructions(tc.filter, tc.level ?? "standard");
      const sectionKeys = Object.keys(SECTIONS) as SectionKey[];
      for (const key of sectionKeys) {
        expect(
          instructions.includes(SECTIONS[key]),
          `Section ${key} (${SECTIONS[key]}) expected ${String(tc.expect[key])}`,
        ).toBe(tc.expect[key]);
      }

      if (tc.helpExcludes) {
        const helpLine = instructions
          .split("\n")
          .find((line) => line.includes(SECTIONS.HELP_GROUPS));
        expect(helpLine).toBeDefined();
        for (const group of tc.helpExcludes) {
          expect(helpLine).not.toContain(group);
        }
      }
    });
  }
});

describe("Server Instructions — Length & Level Invariants", () => {
  it("shortens instructions when filtered to core while keeping always-present sections", () => {
    const allGroups = buildInstructions();
    const coreOnly = buildInstructions("core");

    expect(coreOnly.length).toBeLessThan(allGroups.length);
    expect(coreOnly).toContain("Quick Access");
    expect(coreOnly).toContain("Built-in Tools");
    expect(coreOnly).toContain("## Code Mode");
    expect(allGroups).toContain("## Code Mode");
  });

  it("shortens instructions for multi-group filter while keeping Code Mode", () => {
    const allGroups = buildInstructions();
    const starter = buildInstructions(
      "core,transactions,jsonb,schema,codemode",
    );

    expect(starter.length).toBeLessThan(allGroups.length);
    expect(starter).toContain("## Code Mode");
  });

  it("orders instruction length monotonically: essential <= standard <= full", () => {
    const essential = buildInstructions(undefined, "essential");
    const standard = buildInstructions(undefined, "standard");
    const full = buildInstructions(undefined, "full");

    expect(essential.length).toBeLessThanOrEqual(standard.length);
    expect(standard.length).toBeLessThanOrEqual(full.length);
  });
});
