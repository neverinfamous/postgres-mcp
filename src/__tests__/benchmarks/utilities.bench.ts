/**
 * postgres-mcp - Utility Functions Performance Benchmarks
 *
 * Measures overhead of hot-path utilities: identifier sanitization,
 * WHERE clause validation, and SQL query validation.
 *
 * Run: pnpm run bench
 */

import { describe, test, vi } from "vitest";
import {
  validateIdentifier,
  sanitizeIdentifier,
  quoteIdentifier,
  sanitizeTableName,
  createColumnList,
  needsQuoting,
  generateIndexName,
} from "../../utils/identifiers.js";
import {
  validateWhereClause,
  sanitizeWhereClause,
} from "../../utils/where-clause.js";
import { tokenizePgSql } from "../../utils/pg-sql-lexer.js";
import {
  classifySqlForRead,
  classifySqlForWrite,
} from "../../utils/pg-sql-classifier.js";
import { redactPgSqlLiterals } from "../../utils/pg-sql-redactor.js";
import { sanitizePgFtsQuery } from "../../adapters/postgresql/tools/text/fts-helpers.js";
import {
  getCached,
  setCache,
  invalidateTableCache,
  type CacheEntry,
} from "../../adapters/postgresql/adapter-cache.js";

// Suppress logger output
vi.mock("../../utils/logger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    notice: vi.fn(),
    critical: vi.fn(),
    alert: vi.fn(),
    emergency: vi.fn(),
    setLevel: vi.fn(),
    setMcpServer: vi.fn(),
  },
}));

// ---------------------------------------------------------------------------
// 1. Identifier Sanitization
// ---------------------------------------------------------------------------
describe("Identifier Sanitization", () => {
  test('validateIdentifier("users")', async ({ bench }) => {
    await bench(
      'validateIdentifier("users")',
      () => {
        validateIdentifier("users");
      },
    ).run({ iterations: 10000, warmupIterations: 100 });
  });

  test('sanitizeIdentifier("user_profiles")', async ({ bench }) => {
    await bench(
      'sanitizeIdentifier("user_profiles")',
      () => {
        sanitizeIdentifier("user_profiles");
      },
    ).run({ iterations: 10000, warmupIterations: 100 });
  });

  test('quoteIdentifier("outer") — reserved keyword', async ({ bench }) => {
    await bench(
      'quoteIdentifier("outer") — reserved keyword',
      () => {
        quoteIdentifier("outer");
      },
    ).run({ iterations: 10000, warmupIterations: 100 });
  });

  test('sanitizeTableName("users", "public")', async ({ bench }) => {
    await bench(
      'sanitizeTableName("users", "public")',
      () => {
        sanitizeTableName("users", "public");
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
  });

  const columns10 = [
    "id",
    "name",
    "email",
    "created_at",
    "updated_at",
    "status",
    "role",
    "bio",
    "avatar",
    "score",
  ];
  const quotingIds = [
    "users",
    "UserProfile",
    "_private",
    "select",
    "normal_table",
    "create",
  ];

  test("createColumnList(10 columns)", async ({ bench }) => {
    await bench("createColumnList(10 columns)", () => {
      return createColumnList(columns10);
    }).run({ iterations: 3000, warmupIterations: 30 });
  });

  test("needsQuoting() x6 identifiers", async ({ bench }) => {
    await bench("needsQuoting() x6 identifiers", () => {
      let last = false;
      for (const id of quotingIds) last = needsQuoting(id);
      return last;
    }).run({ iterations: 5000, warmupIterations: 50 });
  });

  test("generateIndexName()", async ({ bench }) => {
    await bench(
      "generateIndexName()",
      () => {
        generateIndexName("users", ["email", "status"]);
      },
    ).run({ iterations: 3000, warmupIterations: 30 });
  });
});

// ---------------------------------------------------------------------------
// 2. WHERE Clause Validation
// ---------------------------------------------------------------------------
describe("WHERE Clause Validation", () => {
  test("validateWhereClause(simple)", async ({ bench }) => {
    await bench(
      "validateWhereClause(simple)",
      () => {
        validateWhereClause("price > 10");
      },
    ).run({ iterations: 10000, warmupIterations: 100 });
  });

  test("validateWhereClause(complex, ~110 chars)", async ({ bench }) => {
    await bench(
      "validateWhereClause(complex, ~110 chars)",
      () => {
        validateWhereClause(
          "status = 'active' AND created_at > '2025-01-01' AND (role = 'admin' OR role = 'moderator') AND deleted_at IS NULL",
        );
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
  });

  test("sanitizeWhereClause()", async ({ bench }) => {
    await bench(
      "sanitizeWhereClause()",
      () => {
        sanitizeWhereClause("id = $1 AND active = true");
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
  });

  test("validateWhereClause(blocked — early rejection)", async ({ bench }) => {
    await bench(
      "validateWhereClause(blocked — early rejection)",
      () => {
        let threw = false;
        try {
          validateWhereClause("1=1; DROP TABLE users;--");
        } catch {
          threw = true;
        }
        if (!threw) throw new Error("Expected validateWhereClause to throw");
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
  });
});

// ---------------------------------------------------------------------------
// 3. SQL Lexer, Classifier & Redactor (Production Hot Paths)
// ---------------------------------------------------------------------------
describe("SQL Lexer, Classifier & Redactor", () => {
  const simpleSelect = "SELECT id, name, email FROM users WHERE id = $1";
  const complexCte = `WITH recent AS (
    SELECT user_id, COUNT(*) AS cnt
    FROM orders
    WHERE note = $tag$hello 'world'$tag$ AND created_at >= '2026-01-01'
    GROUP BY user_id
  )
  SELECT u.id, u.name, r.cnt FROM users u JOIN recent r ON r.user_id = u.id ORDER BY r.cnt DESC LIMIT 50`;
  const mutatingCte =
    "WITH del AS (DELETE FROM temp_items RETURNING id) SELECT * FROM del";
  const writeInsert =
    "INSERT INTO users (name, email) VALUES ('Alice', 'alice@example.com') RETURNING id";
  const literalSql =
    "SELECT * FROM orders WHERE account_id = 42 AND status = 'paid' AND token = 'secret-abc'";

  test("tokenizePgSql(simple SELECT)", async ({ bench }) => {
    await bench("tokenizePgSql(simple SELECT)", () => {
      tokenizePgSql(simpleSelect);
    }).run({ iterations: 5000, warmupIterations: 50 });
  });

  test("tokenizePgSql(CTE + dollar-quoted string)", async ({ bench }) => {
    await bench("tokenizePgSql(CTE + dollar-quoted string)", () => {
      tokenizePgSql(complexCte);
    }).run({ iterations: 3000, warmupIterations: 30 });
  });

  test("classifySqlForRead(safe SELECT)", async ({ bench }) => {
    await bench("classifySqlForRead(safe SELECT)", () => {
      classifySqlForRead(simpleSelect);
    }).run({ iterations: 5000, warmupIterations: 50 });
  });

  test("classifySqlForRead(mutating CTE rejection)", async ({ bench }) => {
    await bench("classifySqlForRead(mutating CTE rejection)", () => {
      let threw = false;
      try {
        classifySqlForRead(mutatingCte);
      } catch {
        threw = true;
      }
      if (!threw) throw new Error("Expected classifySqlForRead to throw");
    }).run({ iterations: 3000, warmupIterations: 30 });
  });

  test("classifySqlForWrite(INSERT, restrictToDml)", async ({ bench }) => {
    await bench("classifySqlForWrite(INSERT, restrictToDml)", () => {
      classifySqlForWrite(writeInsert, { restrictToDml: true });
    }).run({ iterations: 5000, warmupIterations: 50 });
  });

  test("redactPgSqlLiterals(literals)", async ({ bench }) => {
    await bench("redactPgSqlLiterals(literals)", () => {
      redactPgSqlLiterals(literalSql);
    }).run({ iterations: 5000, warmupIterations: 50 });
  });
});

// ---------------------------------------------------------------------------
// 4. Full-Text Search Query Sanitization
// ---------------------------------------------------------------------------
describe("FTS Query Sanitization", () => {
  test("sanitizePgFtsQuery(clean query)", async ({ bench }) => {
    await bench("sanitizePgFtsQuery(clean query)", () => {
      sanitizePgFtsQuery("postgresql & vector | search");
    }).run({ iterations: 5000, warmupIterations: 50 });
  });

  test("sanitizePgFtsQuery(dangling operators + unclosed quotes)", async ({
    bench,
  }) => {
    await bench(
      "sanitizePgFtsQuery(dangling operators + unclosed quotes)",
      () => {
        sanitizePgFtsQuery('AND "postgresql (vector OR & | !');
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
  });
});

// ---------------------------------------------------------------------------
// 5. Metadata Cache Operations (adapter-cache.ts)
// ---------------------------------------------------------------------------
describe("Metadata Cache Operations", () => {
  const cache = new Map<string, CacheEntry>();
  const TTL_MS = 30000;
  setCache(cache, "describe:public.users", { tables: ["users", "orders"] });

  test("getCached() hit + miss", async ({ bench }) => {
    await bench(
      "getCached() hit + miss",
      () => {
        void getCached(cache, "describe:public.users", TTL_MS);
        void getCached(cache, "describe:public.nonexistent", TTL_MS);
      },
    ).run({ iterations: 10000, warmupIterations: 100 });
  });

  test("setCache() + invalidateTableCache()", async ({ bench }) => {
    await bench(
      "setCache() + invalidateTableCache()",
      () => {
        setCache(cache, "describe:public.temp", { columns: ["id"] });
        invalidateTableCache(cache, "temp", "public");
      },
    ).run({ iterations: 10000, warmupIterations: 100 });
  });
});
