/**
 * postgres-mcp - SSoT Verifier Markdown Formatter & Safe Report Writer
 *
 * [INTENT]: Cohesive formatting and bounded symlink-safe output helpers split
 * from `scripts/verify-ssot.ts` to keep both modules well below the 500-line cap.
 * [BOUNDARY]: Native-Node TypeScript type-stripping compatible (no enums/param props).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { TOOL_GROUPS } from "../src/filtering/tool-constants.ts";
import type { VerifySsotReport } from "./verify-ssot.ts";

export function formatSsotMarkdown(report: VerifySsotReport): string {
  const lines: string[] = [
    "# postgres-mcp SSoT Inventory", "",
    `- **Status:** ${report.ok ? "PASS" : "DRIFT"}`,
    `- **Canonical Tools:** ${String(report.totalTools)} across ${String(report.groups)} groups (${String(report.groups - 1)} non-codemode / ${String(report.totalTools - 1)} in \`pg.help()\`)`,
    `- **Meta Groups:** ${String(report.metaGroups)}`,
    `- **Prompts:** ${String(report.prompts)}`,
    `- **Resource URIs Scanned:** ${String(report.resources)}`,
    `- **Broken METHOD_ALIASES:** ${String(report.brokenAliases.length)}`, "",
    "## Tool Groups",
    ...Object.entries(TOOL_GROUPS).map(([group, tools]) => `- **${group}** (${String(tools.length)}): ${tools.map((t) => `\`${t}\``).join(", ")}`), "",
    "## Prompts", ...report.promptNames.map((p) => `- \`${p}\``), "",
    "## Resources", ...report.resourceUris.map((r) => `- \`${r}\``), "",
    "## Broken METHOD_ALIASES",
    ...(report.brokenAliases.length === 0 ? ["- None"] : report.brokenAliases.map((b) => `- ${b}`)), "",
    "## Suite Parity",
  ];

  for (const [suite, info] of Object.entries(report.suites)) {
    lines.push(`### \`${suite}\` (${String(info.fileCount)} files)`);
    lines.push(`- Missing tools: ${String(info.missingTools.length)}${info.missingTools.length > 0 ? ` -> ${info.missingTools.join(", ")}` : ""}`);
    lines.push(`- Stale counts: ${String(info.staleCounts.length)}${info.staleCounts.length > 0 ? ` -> ${info.staleCounts.map((s) => `${s.file}:${String(s.line)} (${s.match})`).join(", ")}` : ""}`);
  }

  lines.push("", "## Doc Parity");
  for (const [doc, info] of Object.entries(report.docs)) {
    const missingTag = info.missingFile ? "missingFile=true, " : "";
    lines.push(`- \`${doc}\`: ${missingTag}missing=${String(info.missingTools.length)}, staleCounts=${String(info.staleCounts.length)}`);
  }

  return lines.join("\n") + "\n";
}

const isEnoent = (err: unknown): boolean =>
  typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";

/**
 * [SIDE-EFFECT]: Creates parent directories and writes the Markdown report.
 * [BOUNDARY]: Rejects ancestor symlinks, target symlinks/non-regular files, and TOCTOU identity swaps (`O_NOFOLLOW` + `dev`/`ino` before `ftruncateSync`).
 */
export function writeReportSafely(resolvedOut: string, content: string): void {
  const dir = path.dirname(resolvedOut);
  const parsed = path.parse(dir);
  let cur = parsed.root;
  const rel = dir.slice(parsed.root.length);
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) {
        throw new Error(`Refusing to write --output beneath symlink directory: ${cur}`);
      }
    } catch (err: unknown) {
      if (isEnoent(err)) break;
      throw err;
    }
  }
  let pre: fs.BigIntStats | undefined;
  try {
    pre = fs.lstatSync(resolvedOut, { bigint: true });
    if (pre.isSymbolicLink() || !pre.isFile()) {
      throw new Error(`Refusing to write --output to symlink or non-regular file: ${resolvedOut}`);
    }
  } catch (err: unknown) {
    if (!isEnoent(err)) throw err;
  }
  fs.mkdirSync(dir, { recursive: true });
  const flags =
    fs.constants.O_WRONLY | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(resolvedOut, flags, 0o644);
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile() || (pre !== undefined && (st.dev !== pre.dev || st.ino !== pre.ino))) {
      throw new Error(`Refusing to write --output after target identity changed: ${resolvedOut}`);
    }
    fs.ftruncateSync(fd, 0);
    fs.writeFileSync(fd, content, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}
