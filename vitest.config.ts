import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "vitest/config";
import swc from "unplugin-swc";

// [INVARIANT]: `unit` uses isolate:false; stateful tests not matched by FORK/THREAD_ISOLATION_RE must be listed here (runs in `isolated` with pool:"forks").
const EXTRA_ISOLATED_TESTS: readonly string[] = [
  "src/auth/__tests__/scope-map.test.ts",
];

const FORK_ISOLATION_RE =
  /\b(?:process\.chdir\b|isolated-vm|CodeModeSandbox|SandboxPool|sandbox-factory|SystemDb|better-sqlite3)/;
const THREAD_ISOLATION_RE =
  /\bvi\.(?:mock|doMock|resetModules|stubGlobal|stubEnv)\s*\(/;

function collectTestFiles(
  dir: string,
  rootDir: string,
  out: string[] = [],
): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTestFiles(fullPath, rootDir, out);
    } else if (entry.isFile() && entry.name.endsWith(".test.ts")) {
      out.push(path.relative(rootDir, fullPath).replace(/\\/g, "/"));
    }
  }
  return out;
}

const repoRoot = import.meta.dirname;
const allTestFiles = collectTestFiles(path.join(repoRoot, "src"), repoRoot);
const extraIsolatedSet = new Set(EXTRA_ISOLATED_TESTS);

const isolatedTestFiles: string[] = [];

for (const relPath of allTestFiles) {
  const source = fs.readFileSync(path.join(repoRoot, relPath), "utf8");
  if (
    extraIsolatedSet.has(relPath) ||
    FORK_ISOLATION_RE.test(source) ||
    THREAD_ISOLATION_RE.test(source)
  ) {
    isolatedTestFiles.push(relPath);
  }
}

const isolatedExcludes = [
  "**/node_modules/**",
  "**/dist/**",
  ...isolatedTestFiles,
];

export default defineConfig({
  plugins: [swc.vite()],
  esbuild: false,
  oxc: false,
  test: {
    maxWorkers: 4,
    fileParallelism: true,
    env: {
      LOG_LEVEL: "error",
    },
    reporters: ["default"],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/cypress/**",
      "**/.{idea,git,cache,output,temp}/**",
      "**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build,eslint,prettier}.config.*",
      "**/tests/e2e/**",
    ],
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "json-summary"],
      exclude: [
        "**/__tests__/**",
        "**/node_modules/**",
        "src/adapters/postgresql/schemas/index.ts",
        "src/types/index.ts",
      ],
    },
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          isolate: false,
          pool: "forks",
          setupFiles: ["./src/__tests__/vitest-setup.ts"],
          include: ["src/**/*.test.ts"],
          exclude: isolatedExcludes,
          benchmark: {
            include: [],
          },
        },
      },
      {
        extends: true,
        test: {
          name: "isolated",
          isolate: true,
          pool: "forks",
          setupFiles: ["./src/__tests__/vitest-setup.ts"],
          include: isolatedTestFiles,
          benchmark: {
            include: [],
          },
        },
      },
      {
        extends: true,
        test: {
          name: "benchmarks",
          // [BOUNDARY]: isolate: true + maxWorkers: 1 + fileParallelism: false prevent vi.mock/isolated-vm/SystemDb contention;
          // suppressExportGetterWarnings silences Vite SSR module-runner getter notices on barrel imports.
          isolate: true,
          pool: "forks",
          fileParallelism: false,
          maxWorkers: 1,
          testTimeout: 30_000,
          include: [],
          setupFiles: ["./src/__tests__/vitest-setup.ts"],
          benchmark: {
            include: ["src/__tests__/benchmarks/**/*.bench.ts"],
            exclude: ["**/dist/**"],
            reporters: ["default"],
            suppressExportGetterWarnings: true,
          },
        },
      },
    ],
  },
});
