/**
 * postgres-mcp - AST Comment Hygiene Checker
 *
 * [INTENT]: Self-contained, native-Node TypeScript checker flagging ephemeral
 * inline audit/refactor IDs and host-local path leaks inside code comments.
 * [BOUNDARY]: Pure in-memory AST analyzer (zero filesystem or subprocess I/O);
 * skips generated instruction chunk modules.
 */

import ts from "typescript";

export interface CommentHygieneViolation {
  readonly kind: "INLINE_AUDIT_ID" | "PATH_LEAK";
  readonly file: string;
  readonly line: number;
  readonly detail: string;
}

const GENERATED_INSTRUCTIONS_RE =
  /^src\/constants\/server-instructions(?:-data-\d+)?\.ts$/;

const INLINE_AUDIT_ID_RE =
  /\((?:[A-Z]\d+|[A-Z]-[A-Z]\d+)\)|\(`(?:[A-Z]\d+|[A-Z]-[A-Z]\d+)`\)|\b(?:PERF|SEC|CQ)-[CHML]?\d+\b|\bP\d{2,4}\b|\b(?:F|SP|SK|AP|AG|FR)\d{1,3}\b|\bPass\s+\d+\b|audit-\d{4}-\d{2}-\d{2}-pass\d+\.test\.\w+|audit-pass\d+[\w-]*\.test\.\w+|(?:<=|<)\s*\d+\s*(?:L\b|lines\b)|(?:Extracted|Separated)\s+from\s+`?(?:[\w./-]+\/[\w.-]+|[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs))`?|\bsplit\s+(?:from|out\s+of|to\s+keep)\b|\bsplit\s+threshold\b|\b500-line\s+ceiling\b|\b450-line\s+watch\s+threshold\b/gi;

const PERCENTILE_RE = /^\(?(?:[Pp](?:10|25|50|75|90|95|99)|p(?:0|100))\)?$/;
const SQL_ALIAS_RE = /^\([a-z]\d\)$/;
const DOMAIN_EXTRACT_RE =
  /^extracted\s+from\s+(?:prefix|constraints|header|stdin|json|yaml|markdown|file|path|arg|line|text|output|stdout)/i;
const PATH_LEAK_RE =
  /C:\\{1,2}Users\\|\/mnt\/c\/Users|~\/\.gemini\/config|\bCMS-\d{2}\b/;

// [INVARIANT]: Derived directly from rule regexes so pre-filtering cannot drop valid violations.
const CANDIDATE_RE = new RegExp(
  `${INLINE_AUDIT_ID_RE.source}|${PATH_LEAK_RE.source}`,
  "i",
);

export function isGeneratedInstructionFile(relPath: string): boolean {
  return GENERATED_INSTRUCTIONS_RE.test(relPath.replace(/\\/g, "/"));
}

function normalizeCommentText(raw: string): string {
  return raw
    .replace(/^\/\*\*?|\*\/$/g, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:\/\/|\*)\s?/, ""))
    .join("\n")
    .trim();
}

function collectUniqueCommentRanges(
  sf: ts.SourceFile,
  text: string,
): ts.CommentRange[] {
  const seen = new Set<string>();
  const ranges: ts.CommentRange[] = [];

  const record = (list: readonly ts.CommentRange[] | undefined): void => {
    if (!list) return;
    for (const r of list) {
      const key = `${String(r.pos)}:${String(r.end)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      ranges.push(r);
    }
  };

  const stack: ts.Node[] = [sf];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (node.kind !== ts.SyntaxKind.JsxText) {
      record(ts.getLeadingCommentRanges(text, node.pos));
      record(ts.getTrailingCommentRanges(text, node.end));
    }
    const children = node.getChildren(sf);
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child) stack.push(child);
    }
  }

  record(ts.getLeadingCommentRanges(text, sf.end));
  ranges.sort((a, b) => a.pos - b.pos);
  return ranges;
}

export function scanCommentHygieneInText(
  relPath: string,
  text: string,
): CommentHygieneViolation[] {
  const normalizedPath = relPath.replace(/\\/g, "/");
  if (isGeneratedInstructionFile(normalizedPath) || !CANDIDATE_RE.test(text)) {
    return [];
  }

  const sf = ts.createSourceFile(
    normalizedPath,
    text,
    ts.ScriptTarget.Latest,
    true,
  );
  const ranges = collectUniqueCommentRanges(sf, text);
  const violations: CommentHygieneViolation[] = [];

  for (const range of ranges) {
    const raw = text.slice(range.pos, range.end);
    const normalized = normalizeCommentText(raw);
    const line = sf.getLineAndCharacterOfPosition(range.pos).line + 1;

    INLINE_AUDIT_ID_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = INLINE_AUDIT_ID_RE.exec(normalized)) !== null) {
      const tok = match[0];
      if (
        PERCENTILE_RE.test(tok) ||
        SQL_ALIAS_RE.test(tok) ||
        DOMAIN_EXTRACT_RE.test(tok) ||
        (/^500-line\s+ceiling$/i.test(tok) && normalized.includes("SCAN_OK"))
      ) {
        continue;
      }
      violations.push({
        kind: "INLINE_AUDIT_ID",
        file: normalizedPath,
        line,
        detail: tok,
      });
      break;
    }

    const leak = PATH_LEAK_RE.exec(normalized);
    if (leak !== null) {
      violations.push({
        kind: "PATH_LEAK",
        file: normalizedPath,
        line,
        detail: leak[0],
      });
    }
  }

  return violations;
}
