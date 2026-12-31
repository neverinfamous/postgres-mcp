/**
 * Regression tests for the fresh full-repo code-quality audit fixes (H1-H4, M1-M12, L1-L8).
 */

import { describe, expect, it } from "vitest";
import { classifySqlForWrite } from "../utils/pg-sql-classifier.js";
import {
  FORBIDDEN_NON_ADMIN_WRITE_KEYWORDS,
  FORBIDDEN_READ_KEYWORDS,
} from "../utils/pg-sql-sets.js";
import { parseAllowedIoRoots } from "../utils/security-utils.js";
import { toNum } from "../utils/query-helpers.js";
import { parseToolFilter } from "../filtering/tool-filter.js";
import { computeAnnotationScopeFloor } from "../auth/scope-map.js";
import { formatOAuthError } from "../auth/transport-agnostic.js";
import {
  InvalidSignatureError,
  TokenExpiredError,
} from "../auth/errors.js";
import { OAuthResourceServer } from "../auth/oauth-resource-server.js";
import {
  JsonbExtractSchema,
  JsonbExtractSchemaBase,
} from "../adapters/postgresql/schemas/jsonb/basic.js";
import {
  PartmanCreateParentSchema,
  PartmanCreateParentSchemaBase,
} from "../adapters/postgresql/schemas/partman/input.js";
import {
  TextSearchSchemaBase,
} from "../adapters/postgresql/schemas/text-search.js";
import {
  ListPartitionsSchema,
  ListPartitionsSchemaBase,
} from "../adapters/postgresql/schemas/partitioning/list.js";
import { hasAliasSpecificMapping } from "../codemode/api/normalize.js";

describe("code-quality audit regressions", () => {
  it("H1: classifySqlForWrite enforces leading DML-verb allowlist and blocks ANALYSE", () => {
    expect(FORBIDDEN_READ_KEYWORDS.has("ANALYSE")).toBe(true);
    expect(FORBIDDEN_NON_ADMIN_WRITE_KEYWORDS.has("ANALYSE")).toBe(true);
    expect(() =>
      classifySqlForWrite("ANALYSE", { restrictToDml: true }),
    ).toThrow(/admin scope/i);
    expect(() =>
      classifySqlForWrite("LOCK TABLE public.users IN ACCESS EXCLUSIVE MODE", {
        restrictToDml: true,
      }),
    ).toThrow(/admin scope/i);
    expect(() =>
      classifySqlForWrite("REFRESH MATERIALIZED VIEW public.mv", {
        restrictToDml: true,
      }),
    ).toThrow(/admin scope/i);
    expect(() =>
      classifySqlForWrite("COMMENT ON TABLE public.users IS 'x'", {
        restrictToDml: true,
      }),
    ).toThrow(/admin scope/i);
    expect(() =>
      classifySqlForWrite("INSERT INTO public.users (id) VALUES (1)", {
        restrictToDml: true,
      }),
    ).not.toThrow();
  });

  it("H3/H4: JSONB, Partman, Text, and Partition schemas enforce strict numeric bounds and declare aliases", () => {
    expect("name" in JsonbExtractSchemaBase.shape).toBe(true);
    expect("col" in TextSearchSchemaBase.shape).toBe(true);
    expect("value" in TextSearchSchemaBase.shape).toBe(true);
    expect("partitionInterval" in PartmanCreateParentSchemaBase.shape).toBe(
      true,
    );
    expect(
      JsonbExtractSchema.safeParse({
        table: "t",
        column: "c",
        path: "a",
        limit: 1e12,
      }).success,
    ).toBe(false);
    expect(
      JsonbExtractSchema.safeParse({
        table: "t",
        column: "c",
        path: "a",
        limit: "0x10",
      }).success,
    ).toBe(false);
    expect(
      PartmanCreateParentSchema.safeParse({ premake: 99999 }).success,
    ).toBe(false);
    expect(
      ListPartitionsSchemaBase.shape.limit.safeParse("10").success,
    ).toBe(true);
    expect(
      ListPartitionsSchema.safeParse({ table: "t", limit: "0x10" }).success,
    ).toBe(false);
  });

  it("M2: maps-params group-qualifies jsonb and transactions aliases to avoid collisions", () => {
    expect(hasAliasSpecificMapping("insert", "docAdd", "docstore")).toBe(false);
    expect(hasAliasSpecificMapping("delete", "docRemove", "docstore")).toBe(
      false,
    );
    expect(hasAliasSpecificMapping("execute", "apply", "migration")).toBe(
      false,
    );
    expect(hasAliasSpecificMapping("lag", "lagLead", "stats")).toBe(false);
  });

  it("L1: scope pattern matching, tool-filter -all rule, OAuth error mapping, parseAllowedIoRoots, toNum", () => {
    const rs = new OAuthResourceServer({
      resource: "https://example.test",
      authorizationServers: ["https://auth.example.test"],
      scopesSupported: ["read", "write", "admin", "full"],
    });
    expect(rs.isScopeSupported("db:")).toBe(false);
    expect(rs.isScopeSupported("table:onlyone")).toBe(false);
    expect(rs.isScopeSupported("db:mydb")).toBe(true);
    expect(rs.isScopeSupported("table:public:users")).toBe(true);

    const parsedFilter = parseToolFilter("-all,+core");
    expect(parsedFilter.rules.some((r) => r.target === "all")).toBe(true);

    expect(formatOAuthError(new TokenExpiredError()).status).toBe(401);
    expect(formatOAuthError(new InvalidSignatureError()).status).toBe(401);

    expect(
      computeAnnotationScopeFloor({
        annotations: { readOnlyHint: true },
        requiredScopes: ["full"],
      }),
    ).toBe("full");

    expect(() => parseAllowedIoRoots("[]")).toThrow();
    expect(toNum("")).toBeNull();
    expect(toNum("abc")).toBeNull();
    expect(toNum("42")).toBe(42);
  });
});
