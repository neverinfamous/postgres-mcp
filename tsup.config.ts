import { readFileSync } from "node:fs";
import { defineConfig } from "tsup";

const pkgJson = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
) as { dependencies?: Record<string, string> };

export default defineConfig({
  entry: {
    index: "src/index.ts",
    cli: "src/cli.ts",
  },
  format: ["esm"],
  dts: false,
  clean: true,
  treeshake: false,
  splitting: true,
  sourcemap: false,
  minify: false,
  outDir: "dist",
  target: "es2022",
  external: Object.keys(pkgJson.dependencies ?? {}),
  tsconfig: "tsconfig.json",
});
