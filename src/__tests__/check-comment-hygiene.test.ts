import { describe, it, expect } from "vitest";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  isGeneratedInstructionFile,
  scanCommentHygieneInText,
} from "../../scripts/check-comment-hygiene.ts";
import { checkFileLengths } from "../../scripts/run-checks.ts";

describe("scripts/check-comment-hygiene.ts", () => {
  it("flags refactor archaeology, inline audit tokens, and path leaks with 1-indexed lines", () => {
    const sample = [
      "/** header",
      " * helper extracted from `security.ts`",
      " */",
      "export const a = 1;",
      "// split from foo.ts",
      "// Pass 2 note",
      "// PERF-H1 marker",
      "// (A1) partition marker",
      "// C:\\Users\\alice\\repo",
      "// /mnt/c/Users/alice",
      "// CMS-07 automation",
      "// P123 marker",
      "// SP1 marker",
      "// (`A1`) marker",
      "// audit-2026-12-27-pass1.test.ts",
      "// <= 500 lines",
    ].join("\n");

    const hits = scanCommentHygieneInText("src/example.ts", sample);
    expect(hits.map((h) => [h.kind, h.line])).toEqual([
      ["INLINE_AUDIT_ID", 1],
      ["INLINE_AUDIT_ID", 5],
      ["INLINE_AUDIT_ID", 6],
      ["INLINE_AUDIT_ID", 7],
      ["INLINE_AUDIT_ID", 8],
      ["PATH_LEAK", 9],
      ["PATH_LEAK", 10],
      ["PATH_LEAK", 11],
      ["INLINE_AUDIT_ID", 12],
      ["INLINE_AUDIT_ID", 13],
      ["INLINE_AUDIT_ID", 14],
      ["INLINE_AUDIT_ID", 15],
      ["INLINE_AUDIT_ID", 16],
    ]);
  });

  it("ignores identical text inside strings, template literals, and regex literals", () => {
    const sample = [
      'export const s1 = "extracted from foo.ts";',
      "export const s2 = `C:\\\\Users\\\\alice\\\\repo CMS-07`;",
      "export const r1 = /split from foo\\.ts/;",
      "export const n = 1;",
    ].join("\n");

    expect(scanCommentHygieneInText("src/literals.ts", sample)).toEqual([]);
  });

  it("honors exemptions and skips generated instruction files", () => {
    const sample = [
      "// (P95) latency budget",
      "// (t1) alias join",
      "// extracted from header",
      "// SCAN_OK 500-line ceiling",
    ].join("\n");

    expect(scanCommentHygieneInText("src/exempt.ts", sample)).toEqual([]);
    expect(isGeneratedInstructionFile("src/constants/server-instructions.ts")).toBe(true);
    expect(isGeneratedInstructionFile("src/constants/server-instructions-data-1.ts")).toBe(true);
    expect(isGeneratedInstructionFile("src/constants/other.ts")).toBe(false);
    expect(
      scanCommentHygieneInText(
        "src/constants/server-instructions-data-1.ts",
        "// extracted from foo.ts\nexport const x = 1;",
      ),
    ).toEqual([]);
  });

  it("fails checkFileLengths on an isolated fixture with a comment hygiene violation", () => {
    const tmpDir = path.join(os.tmpdir(), `pg-mcp-ch-${crypto.randomUUID()}`);
    try {
      const srcDir = path.join(tmpDir, "src");
      fs.mkdirSync(srcDir, { recursive: true });
      fs.writeFileSync(
        path.join(srcDir, "bad.ts"),
        "// extracted from `legacy.ts`\nexport const v = 1;\n",
        "utf-8",
      );
      const res = checkFileLengths(tmpDir);
      expect(res.ok).toBe(false);
      expect(res.commentViolations).toHaveLength(1);
      expect(res.commentViolations[0]?.kind).toBe("INLINE_AUDIT_ID");
      expect(res.commentViolations[0]?.line).toBe(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reports zero comment hygiene violations across the live repository", () => {
    const res = checkFileLengths(process.cwd());
    expect(res.ok).toBe(true);
    expect(res.commentViolations).toEqual([]);
  }, 15_000);
});
