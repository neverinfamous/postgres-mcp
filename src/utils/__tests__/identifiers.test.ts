/**
 * Unit tests for identifier sanitization utility
 */

import { describe, it, expect, beforeAll } from "vitest";
import {
  validateIdentifier,
  sanitizeIdentifier,
  sanitizeTableName,
  sanitizeColumnRef,
  sanitizeIdentifiers,
  generateIndexName,
  makeBoundedCatalogIndexName,
  quoteIdentifier,
  InvalidIdentifierError,
} from "../../utils/identifiers.js";

describe("Identifier Sanitization", () => {
  describe("validateIdentifier", () => {
    it("should accept valid simple identifiers", () => {
      expect(() => validateIdentifier("users")).not.toThrow();
      expect(() => validateIdentifier("User")).not.toThrow();
      expect(() => validateIdentifier("_private")).not.toThrow();
      expect(() => validateIdentifier("table1")).not.toThrow();
      expect(() => validateIdentifier("my_table_name")).not.toThrow();
    });

    it("should accept valid identifiers with $", () => {
      expect(() => validateIdentifier("pg$temp")).not.toThrow();
      expect(() => validateIdentifier("table$1")).not.toThrow();
    });

    it("should reject identifiers starting with numbers", () => {
      expect(() => validateIdentifier("1table")).toThrow(
        InvalidIdentifierError,
      );
      expect(() => validateIdentifier("123")).toThrow(InvalidIdentifierError);
    });

    it("should reject identifiers with special characters", () => {
      expect(() => validateIdentifier("table-name")).toThrow(
        InvalidIdentifierError,
      );
      expect(() => validateIdentifier("table.name")).toThrow(
        InvalidIdentifierError,
      );
      expect(() => validateIdentifier("table;name")).toThrow(
        InvalidIdentifierError,
      );
      expect(() => validateIdentifier("table name")).toThrow(
        InvalidIdentifierError,
      );
      expect(() => validateIdentifier("table'name")).toThrow(
        InvalidIdentifierError,
      );
    });

    it("should reject SQL injection attempts", () => {
      expect(() => validateIdentifier('users"; DROP TABLE users;--')).toThrow(
        InvalidIdentifierError,
      );
      expect(() => validateIdentifier('users" OR "1"="1')).toThrow(
        InvalidIdentifierError,
      );
    });

    it("should reject empty strings", () => {
      expect(() => validateIdentifier("")).toThrow(InvalidIdentifierError);
    });

    it("should reject oversized identifiers (>63 chars)", () => {
      const longName = "a".repeat(64);
      expect(() => validateIdentifier(longName)).toThrow(
        InvalidIdentifierError,
      );
      expect(() => validateIdentifier("a".repeat(63))).not.toThrow();
    });
  });

  describe("sanitizeIdentifier", () => {
    it("should quote valid identifiers", () => {
      expect(sanitizeIdentifier("users")).toBe('"users"');
      expect(sanitizeIdentifier("MyTable")).toBe('"MyTable"');
      expect(sanitizeIdentifier("_private")).toBe('"_private"');
    });

    it("should throw for invalid identifiers", () => {
      expect(() => sanitizeIdentifier("table;drop")).toThrow(
        InvalidIdentifierError,
      );
      expect(() => sanitizeIdentifier("")).toThrow(InvalidIdentifierError);
      expect(() => sanitizeIdentifier("1table")).toThrow(
        InvalidIdentifierError,
      );
    });

    it("should prevent SQL injection via identifier", () => {
      // These should all throw
      expect(() => sanitizeIdentifier('users"; DROP TABLE users;--')).toThrow(
        InvalidIdentifierError,
      );
      expect(() => sanitizeIdentifier("a; SELECT * FROM passwords;--")).toThrow(
        InvalidIdentifierError,
      );
    });
  });

  describe("sanitizeTableName", () => {
    it("should quote simple table names", () => {
      expect(sanitizeTableName("users")).toBe('"users"');
      expect(sanitizeTableName("UserProfiles")).toBe('"UserProfiles"');
    });

    it("should handle schema-qualified names", () => {
      expect(sanitizeTableName("users", "public")).toBe('"public"."users"');
      expect(sanitizeTableName("accounts", "myschema")).toBe(
        '"myschema"."accounts"',
      );
    });

    it("should throw for invalid table names", () => {
      expect(() => sanitizeTableName("table;drop")).toThrow(
        InvalidIdentifierError,
      );
    });

    it("should throw for invalid schema names", () => {
      expect(() => sanitizeTableName("users", "bad;schema")).toThrow(
        InvalidIdentifierError,
      );
      expect(() => sanitizeTableName("users", "")).toThrow(
        InvalidIdentifierError,
      );
      expect(() => sanitizeTableName("users", "   ")).toThrow(
        InvalidIdentifierError,
      );
    });
  });

  describe("sanitizeColumnRef", () => {
    it("should handle simple column references", () => {
      expect(sanitizeColumnRef("id")).toBe('"id"');
      expect(sanitizeColumnRef("created_at")).toBe('"created_at"');
    });

    it("should handle column with table qualifier", () => {
      expect(sanitizeColumnRef("id", "users")).toBe('"users"."id"');
      expect(sanitizeColumnRef("balance", "accounts")).toBe(
        '"accounts"."balance"',
      );
    });

    it("should throw for invalid column names", () => {
      expect(() => sanitizeColumnRef("bad;column")).toThrow(
        InvalidIdentifierError,
      );
    });

    it("should throw for blank or whitespace table qualifiers", () => {
      expect(() => sanitizeColumnRef("id", "")).toThrow(InvalidIdentifierError);
      expect(() => sanitizeColumnRef("id", "   ")).toThrow(
        InvalidIdentifierError,
      );
    });
  });

  describe("sanitizeIdentifiers", () => {
    it("should sanitize array of identifiers", () => {
      const result = sanitizeIdentifiers(["id", "name", "email"]);
      expect(result).toEqual(['"id"', '"name"', '"email"']);
    });

    it("should throw if any identifier is invalid", () => {
      expect(() => sanitizeIdentifiers(["id", "bad;name", "email"])).toThrow(
        InvalidIdentifierError,
      );
    });

    it("should handle empty array", () => {
      expect(sanitizeIdentifiers([])).toEqual([]);
    });
  });

  describe("generateIndexName", () => {
    it("should generate valid index name", () => {
      const name = generateIndexName("users", "email");
      expect(name).toBe('"idx_users_email"');
    });

    it("should handle column array", () => {
      const name = generateIndexName("users", ["first_name", "last_name"]);
      expect(name).toBe('"idx_users_first_name_last_name"');
    });

    it("should truncate long names to 63 chars", () => {
      const longTable = "a".repeat(30);
      const longColumn = "b".repeat(30);
      const name = generateIndexName(longTable, longColumn);
      // The result includes quotes, but the inner identifier must be <= 63
      expect(name.length).toBeLessThanOrEqual(65); // 63 + 2 for quotes
    });

    it("should use custom prefix", () => {
      const name = generateIndexName("users", "email", "ix");
      expect(name).toBe('"ix_users_email"');
    });
  });

  describe("SQL injection prevention", () => {
    it("should prevent DROP TABLE injection via table name", () => {
      // Classic SQL injection attempt
      expect(() => sanitizeTableName('users"; DROP TABLE users;--')).toThrow(
        InvalidIdentifierError,
      );
    });

    it("should prevent UNION injection via column name", () => {
      expect(() =>
        sanitizeIdentifier("id UNION SELECT password FROM users--"),
      ).toThrow(InvalidIdentifierError);
    });

    it("should prevent comment injection", () => {
      expect(() => sanitizeIdentifier("id--")).toThrow(InvalidIdentifierError);
    });
  });

  describe("needsQuoting", () => {
    // Import the function
    let needsQuoting: (name: string) => boolean;

    beforeAll(async () => {
      const module = await import("../../utils/identifiers.js");
      needsQuoting = module.needsQuoting;
    });

    it("should return true for reserved keywords", () => {
      expect(needsQuoting("select")).toBe(true);
      expect(needsQuoting("table")).toBe(true);
      expect(needsQuoting("from")).toBe(true);
      expect(needsQuoting("where")).toBe(true);
      expect(needsQuoting("order")).toBe(true);
    });

    it("should return true for mixed case identifiers", () => {
      expect(needsQuoting("MyTable")).toBe(true);
      expect(needsQuoting("userID")).toBe(true);
      expect(needsQuoting("firstName")).toBe(true);
    });

    it("should return true for underscore-prefixed identifiers", () => {
      expect(needsQuoting("_private")).toBe(true);
      expect(needsQuoting("_internal")).toBe(true);
    });

    it("should return true for identifiers with dollar signs", () => {
      expect(needsQuoting("pg$temp")).toBe(true);
      expect(needsQuoting("data$1")).toBe(true);
    });

    it("should return false for simple lowercase identifiers", () => {
      expect(needsQuoting("users")).toBe(false);
      expect(needsQuoting("accounts")).toBe(false);
      expect(needsQuoting("created123")).toBe(false);
    });
  });

  describe("createColumnList", () => {
    let createColumnList: (columns: string[]) => string;

    beforeAll(async () => {
      const module = await import("../../utils/identifiers.js");
      createColumnList = module.createColumnList;
    });

    it("should create comma-separated list of quoted columns", () => {
      const result = createColumnList(["id", "name", "email"]);
      expect(result).toBe('"id", "name", "email"');
    });

    it("should handle single column", () => {
      const result = createColumnList(["id"]);
      expect(result).toBe('"id"');
    });

    it("should handle empty array", () => {
      const result = createColumnList([]);
      expect(result).toBe("");
    });
  });

  describe("sanitizeIndexName", () => {
    let sanitizeIndexName: (name: string) => string;

    beforeAll(async () => {
      const module = await import("../../utils/identifiers.js");
      sanitizeIndexName = module.sanitizeIndexName;
    });

    it("should quote valid index names", () => {
      expect(sanitizeIndexName("idx_users_email")).toBe('"idx_users_email"');
      expect(sanitizeIndexName("pk_users")).toBe('"pk_users"');
    });

    it("should throw for invalid index names", () => {
      expect(() => sanitizeIndexName("bad;index")).toThrow(
        InvalidIdentifierError,
      );
    });
  });

  describe("quoteIdentifier", () => {
    it("should quote simple identifiers", () => {
      expect(quoteIdentifier("my_savepoint")).toBe('"my_savepoint"');
      expect(quoteIdentifier("sp1")).toBe('"sp1"');
      expect(quoteIdentifier("nested_sp")).toBe('"nested_sp"');
    });

    it("should allow reserved keywords (critical for savepoint names)", () => {
      // This is the key difference from sanitizeIdentifier -
      // reserved keywords are perfectly valid when quoted
      expect(quoteIdentifier("outer")).toBe('"outer"');
      expect(quoteIdentifier("inner")).toBe('"inner"');
      expect(quoteIdentifier("select")).toBe('"select"');
      expect(quoteIdentifier("table")).toBe('"table"');
      expect(quoteIdentifier("from")).toBe('"from"');
      expect(quoteIdentifier("order")).toBe('"order"');
    });

    it("should allow mixed case identifiers", () => {
      expect(quoteIdentifier("MySavepoint")).toBe('"MySavepoint"');
      expect(quoteIdentifier("CamelCase")).toBe('"CamelCase"');
    });

    it("should allow underscore-prefixed identifiers", () => {
      expect(quoteIdentifier("_internal")).toBe('"_internal"');
      expect(quoteIdentifier("_sp")).toBe('"_sp"');
    });

    it("should allow dollar sign in identifiers", () => {
      expect(quoteIdentifier("sp$1")).toBe('"sp$1"');
      expect(quoteIdentifier("tx$main")).toBe('"tx$main"');
    });

    it("should reject empty identifiers", () => {
      expect(() => quoteIdentifier("")).toThrow(InvalidIdentifierError);
    });

    it("should reject oversized identifiers (>63 chars)", () => {
      const longName = "a".repeat(64);
      expect(() => quoteIdentifier(longName)).toThrow(InvalidIdentifierError);
      expect(() => quoteIdentifier("a".repeat(63))).not.toThrow();
    });

    it("should reject identifiers with invalid characters", () => {
      expect(() => quoteIdentifier("bad;name")).toThrow(InvalidIdentifierError);
      expect(() => quoteIdentifier("bad-name")).toThrow(InvalidIdentifierError);
      expect(() => quoteIdentifier("bad name")).toThrow(InvalidIdentifierError);
      expect(() => quoteIdentifier("bad'name")).toThrow(InvalidIdentifierError);
    });

    it("should reject SQL injection attempts", () => {
      expect(() => quoteIdentifier('sp"; DROP TABLE users;--')).toThrow(
        InvalidIdentifierError,
      );
      expect(() => quoteIdentifier("1starting_with_number")).toThrow(
        InvalidIdentifierError,
      );
    });

    it("should reject schema.table format (not applicable for savepoints)", () => {
      expect(() => quoteIdentifier("schema.savepoint")).toThrow(
        InvalidIdentifierError,
      );
    });
  });

  describe("makeBoundedCatalogIndexName", () => {
    it("truncates long UTF-8 names to <= 63 bytes without splitting code points and handles collisions", () => {
      const longBase = `idx_${"a".repeat(40)}_${"b".repeat(40)}_ivfflat`;
      const existing = new Set<string>();
      const first = makeBoundedCatalogIndexName(longBase, existing);
      expect(Buffer.byteLength(first, "utf8")).toBeLessThanOrEqual(63);

      existing.add(first);
      const second = makeBoundedCatalogIndexName(longBase, existing);
      expect(Buffer.byteLength(second, "utf8")).toBeLessThanOrEqual(63);
      expect(second).not.toBe(first);
      expect(second.endsWith("_1")).toBe(true);

      // Multi-byte UTF-8 characters (4-byte emoji) must never produce lone surrogates
      const emojiBase = `idx_${"🚀".repeat(20)}_gist`;
      const boundedEmoji = makeBoundedCatalogIndexName(emojiBase, new Set());
      expect(Buffer.byteLength(boundedEmoji, "utf8")).toBeLessThanOrEqual(63);
      expect(boundedEmoji).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    });
  });
});
