import { describe, expect, it } from "vitest";
import { tokenizePgSql } from "../../utils/pg-sql-lexer.js";
import { tryConsumeQualifiedCompositeCast } from "../scope-regtype-targets.js";

describe("tryConsumeQualifiedCompositeCast 3-part catalog.schema.type fail-closed", () => {
  const noopScan = () => ({ ok: true, count: 0 });

  it("fails closed on ::catalog.schema.type", () => {
    const tokens = tokenizePgSql("SELECT NULL::mydb.secret.my_type");
    const targets: { schema: string; table: string }[] = [];
    const colonsIdx = tokens.findIndex((t) => t.kind === "op" && t.raw === ":");
    const res = tryConsumeQualifiedCompositeCast(tokens, colonsIdx, targets, null, noopScan);
    expect(res.matched).toBe(true);
    expect(res.ok).toBe(false);
    expect(targets).toHaveLength(0);
  });

  it("fails closed on CAST(NULL AS catalog.schema.type)", () => {
    const tokens = tokenizePgSql("SELECT CAST(NULL AS mydb.secret.my_type)");
    const targets: { schema: string; table: string }[] = [];
    const castIdx = tokens.findIndex((t) => t.kind === "word" && t.lower === "cast");
    const lparenIdx = tokens.findIndex((t) => t.kind === "lparen");
    const rparenIdx = tokens.findIndex((t) => t.kind === "rparen");
    const rparenMap = new Int32Array(tokens.length).fill(-1);
    rparenMap[lparenIdx] = rparenIdx;
    const res = tryConsumeQualifiedCompositeCast(tokens, castIdx, targets, rparenMap, noopScan);
    expect(res.matched).toBe(true);
    expect(res.ok).toBe(false);
    expect(targets).toHaveLength(0);
  });

  it("fails closed on catalog.schema.type 'foo' typed literal", () => {
    const tokens = tokenizePgSql("SELECT mydb.secret.my_type 'foo'");
    const targets: { schema: string; table: string }[] = [];
    const schemaIdx = tokens.findIndex((t) => t.kind === "word" && t.lower === "secret");
    const res = tryConsumeQualifiedCompositeCast(tokens, schemaIdx, targets, null, noopScan);
    expect(res.matched).toBe(true);
    expect(res.ok).toBe(false);
    expect(targets).toHaveLength(0);
  });

  it("fails closed on catalog.schema.type[] 'foo' typed literal", () => {
    const tokens = tokenizePgSql("SELECT mydb.secret.my_type[] 'foo'");
    const targets: { schema: string; table: string }[] = [];
    const schemaIdx = tokens.findIndex((t) => t.kind === "word" && t.lower === "secret");
    const res = tryConsumeQualifiedCompositeCast(tokens, schemaIdx, targets, null, noopScan);
    expect(res.matched).toBe(true);
    expect(res.ok).toBe(false);
    expect(targets).toHaveLength(0);
  });

  it("allows pg_catalog.int4 '1' without adding a target", () => {
    const tokens = tokenizePgSql("SELECT pg_catalog.int4 '1'");
    const targets: { schema: string; table: string }[] = [];
    const schemaIdx = tokens.findIndex((t) => t.kind === "word" && t.lower === "pg_catalog");
    const res = tryConsumeQualifiedCompositeCast(tokens, schemaIdx, targets, null, noopScan);
    expect(res.matched).toBe(true);
    expect(res.ok).toBe(true);
    expect(targets).toHaveLength(0);
  });

  it("extracts 2-part secret.my_type 'foo' typed literal", () => {
    const tokens = tokenizePgSql("SELECT secret.my_type 'foo'");
    const targets: { schema: string; table: string }[] = [];
    const schemaIdx = tokens.findIndex((t) => t.kind === "word" && t.lower === "secret");
    const res = tryConsumeQualifiedCompositeCast(tokens, schemaIdx, targets, null, noopScan);
    expect(res.matched).toBe(true);
    expect(res.ok).toBe(true);
    expect(targets).toEqual([{ schema: "secret", table: "my_type" }]);
  });
});
