import { defineConfig } from "@playwright/test";

export default defineConfig({
  timeout: 60000, // Mitigation for erratic CI pipeline and environment startup lags
  testDir: "./tests/e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: 4,
  globalSetup: "./tests/e2e/global-setup.ts",
  globalTeardown: "./tests/e2e/global-teardown.ts",
  outputDir: ".test-output/playwright-artifacts",
  reporter: [["list"], ["json", { outputFile: ".test-output/playwright-results.json" }]],
  use: {
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "api",
      testIgnore: /ecosystem-live\.spec\.ts/,
    },
    {
      name: "ecosystem",
      testMatch: /ecosystem-live\.spec\.ts/,
      workers: 1,
    },
  ],
});
