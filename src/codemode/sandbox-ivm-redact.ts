/**
 * postgres-mcp - V8 Isolate Escaped-Quote Linear Secret Redactor
 *
 * [INVARIANT]: Single-pass O(N) scanner for JSON-escaped (`\"...\"`) secrets
 * inside `JSON.stringify()` isolate previews. Eliminates exponential ReDoS
 * and backslash-run delimiter ambiguity; uses only pinned intrinsics captured
 * before user code runs (`callRegexExec`, `callCharCodeAt`, `callStrIndexOf`, `strSlice`).
 */

export const SANDBOX_ESC_REDACT_JS = `
  const scanEscapedQuoteEnd = (s, start) => {
    let i = start;
    const len = s.length;
    while (i < len) {
      if (callCharCodeAt(s, i) === 92) {
        let j = i;
        while (j < len && callCharCodeAt(s, j) === 92) j++;
        if (j < len && callCharCodeAt(s, j) === 34) {
          // [INVARIANT]: & 3 === 1 matches JSON-escaped closing quotes (1, 5, 9... backslashes), excluding escaped quote runs (3, 7...).
          if (((j - i) & 3) === 1) return j + 1;
          i = j + 1;
          continue;
        }
        i = j;
        continue;
      }
      i++;
    }
    return len;
  };
  const redactEscapedByPrefix = (s, re, skipMatch) => {
    if (callStrIndexOf(s, '\\\\"') === -1) return s;
    let out = "";
    let last = 0;
    re.lastIndex = 0;
    let m;
    while ((m = callRegexExec(re, s)) !== null) {
      if (m.index < last) continue;
      const valStart = m.index + m[0].length;
      out += strSlice(s, last, m.index);
      if (skipMatch !== null && skipMatch(m)) {
        out += m[0];
        last = valStart;
      } else {
        const end = scanEscapedQuoteEnd(s, valStart);
        const closed = end <= s.length && end >= 2 && callCharCodeAt(s, end - 1) === 34 && callCharCodeAt(s, end - 2) === 92;
        out += m[0] + "[REDACTED]" + (closed ? '\\\\"' : "");
        last = end;
      }
      re.lastIndex = last;
    }
    return last === 0 ? s : out + strSlice(s, last);
  };
`;
