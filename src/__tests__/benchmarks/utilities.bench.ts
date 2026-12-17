/**
 * postgres-mcp - Utility Functions Performance Benchmarks
 *
 * Measures overhead of hot-path utilities: identifier sanitization,
 * WHERE clause validation, and SQL query validation.
 *
 * Run: npm run bench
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
// Inline SQL validation (replaces bench-helpers.ts)
// ---------------------------------------------------------------------------
const DANGEROUS_SQL_PATTERNS = [
  /;\s*(DROP|DELETE|UPDATE|INSERT|CREATE|ALTER|TRUNCATE|GRANT|REVOKE)/i,
  /--/,
  /\/\*/,
  /\bEXEC\b/i,
  /\bEXECUTE\b\s/i,
  /\bxp_\w+/i,
  /\bUNION\s+(ALL\s+)?SELECT\b/i,
  /\bINTO\s+(OUT|DUMP)FILE\b/i,
  /\bLOAD_FILE\s*\(/i,
];

const READ_ONLY_PATTERN =
  /^\s*(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE|GRANT|REVOKE|MERGE)\b/i;

function validateSql(sql: string, isReadOnly: boolean): void {
  if (!sql || typeof sql !== "string") {
    throw new Error("Query must be a non-empty string");
  }
  if (isReadOnly && READ_ONLY_PATTERN.test(sql)) {
    throw new Error("Write operation not allowed in read-only mode");
  }
  for (const pattern of DANGEROUS_SQL_PATTERNS) {
    if (pattern.test(sql)) {
      throw new Error(`Potentially dangerous SQL pattern detected`);
    }
  }
}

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

  test("createColumnList(10 columns)", async ({ bench }) => {
    await bench(
      "createColumnList(10 columns)",
      () => {
        createColumnList([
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
        ]);
      },
    ).run({ iterations: 3000, warmupIterations: 30 });
  });

  test("needsQuoting() x6 identifiers", async ({ bench }) => {
    await bench(
      "needsQuoting() x6 identifiers",
      () => {
        const ids = [
          "users",
          "UserProfile",
          "_private",
          "select",
          "normal_table",
          "create",
        ];
        for (const id of ids) needsQuoting(id);
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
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
        try {
          validateWhereClause("1=1; DROP TABLE users;--");
        } catch {
          // Expected
        }
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
  });
});

// ---------------------------------------------------------------------------
// 3. SQL Query Validation
// ---------------------------------------------------------------------------
describe("SQL Query Validation", () => {
  test("validateQuery(simple SELECT)", async ({ bench }) => {
    await bench(
      "validateQuery(simple SELECT)",
      () => {
        validateSql("SELECT * FROM users WHERE id = $1", true);
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
  });

  test("validateQuery(complex SELECT, ~160 chars)", async ({ bench }) => {
    await bench(
      "validateQuery(complex SELECT, ~160 chars)",
      () => {
        validateSql(
          "SELECT u.id, u.name, (SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id) as order_count FROM users u WHERE u.active = true ORDER BY u.created_at DESC LIMIT 50",
          true,
        );
      },
    ).run({ iterations: 3000, warmupIterations: 30 });
  });

  test("validateQuery(INSERT, write mode)", async ({ bench }) => {
    await bench(
      "validateQuery(INSERT, write mode)",
      () => {
        validateSql(
          "INSERT INTO users (name, email) VALUES ($1, $2) RETURNING id",
          false,
        );
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
  });
});

// ---------------------------------------------------------------------------
// 4. Metadata Cache Operations
// ---------------------------------------------------------------------------
describe("Metadata Cache Operations", () => {
  const cache = new Map<string, { data: unknown; timestamp: number }>();
  const TTL_MS = 30000;
  cache.set("schema", {
    data: { tables: ["users", "orders"] },
    timestamp: Date.now(),
  });
  cache.set("tables", {
    data: [{ name: "users" }, { name: "orders" }],
    timestamp: Date.now(),
  });

  test("cache hit + miss pattern", async ({ bench }) => {
    await bench(
      "cache hit + miss pattern",
      () => {
        const entry = cache.get("schema");
        if (entry && Date.now() - entry.timestamp <= TTL_MS) {
          void entry.data;
        }
        cache.get("nonexistent");
      },
    ).run({ iterations: 10000, warmupIterations: 100 });
  });

  test("cache set + delete pattern", async ({ bench }) => {
    await bench(
      "cache set + delete pattern",
      () => {
        cache.set("key", { data: "value", timestamp: Date.now() });
        cache.delete("key");
      },
    ).run({ iterations: 10000, warmupIterations: 100 });
  });
});
