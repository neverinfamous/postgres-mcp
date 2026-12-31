import { describe, expect, it } from "vitest";
import { splitSqlStatements } from "../pg-sql-splitter.js";

describe("splitSqlStatements", () => {
  it("does not misclassify typed literals ending in e/E as E'...' escape strings", () => {
    const sql = "SELECT name'foo\\'; SELECT 'a;b';";
    expect(splitSqlStatements(sql)).toEqual([
      "SELECT name'foo\\';",
      "SELECT 'a;b';",
    ]);
  });

  it("still treats standalone E'...' escape strings as backslash-escaped", () => {
    const sql = "SELECT E'it\\'s;ok'; SELECT 1;";
    expect(splitSqlStatements(sql)).toEqual([
      "SELECT E'it\\'s;ok';",
      "SELECT 1;",
    ]);
  });

  it("does not treat '$' inside an identifier as a dollar-quote opener", () => {
    const sql = "INSERT INTO t VALUES (a$tag$); INSERT INTO t VALUES (2);";
    expect(splitSqlStatements(sql)).toEqual([
      "INSERT INTO t VALUES (a$tag$);",
      "INSERT INTO t VALUES (2);",
    ]);
  });

  it("still treats standalone dollar-quoted strings as quoted spans", () => {
    const sql = "SELECT $tag$a;b$tag$; SELECT 1;";
    expect(splitSqlStatements(sql)).toEqual([
      "SELECT $tag$a;b$tag$;",
      "SELECT 1;",
    ]);
  });
});
