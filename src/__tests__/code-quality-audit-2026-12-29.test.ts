/**
 * Regression tests for the 2026-12-29 fresh full-repo code-quality audit.
 */

import { describe, expect, it } from "vitest";
import { assertSafeSnapshotFilename } from "../audit/backup-sidecar.js";
import { CreateIndexSchema } from "../adapters/postgresql/schemas/core/index-schemas.js";
import {
  assertWriteAllowedInContext,
  isReadonlyContextActive,
  runInReadonlyContext,
} from "../codemode/readonly-context.js";
import { QueryError } from "../types/index.js";
import {
  MAX_IDENTIFIER_LENGTH,
  truncatePgIdentifier,
  validateIdentifier,
} from "../utils/identifiers.js";
import { isWinReservedDeviceName } from "../utils/validate-path.js";

describe("2026-12-29 code-quality audit regressions", () => {
  describe("CreateIndexSchema auto-generated index names", () => {
    it("preserves short simple identifier names unchanged", () => {
      const parsed = CreateIndexSchema.parse({
        table: "users",
        columns: ["email"],
      });
      expect(parsed.name).toBe("idx_users_email");
      expect(() => {
        validateIdentifier(parsed.name);
      }).not.toThrow();
    });

    it("sanitizes expression columns into collision-resistant valid PostgreSQL identifiers", () => {
      const expr = CreateIndexSchema.parse({
        table: "users",
        columns: ["lower(email)"],
      });
      const plain = CreateIndexSchema.parse({
        table: "users",
        columns: ["lower_email"],
      });
      expect(expr.name).toMatch(/^idx_users_lower_email_[0-9a-f]{8}$/);
      expect(plain.name).toBe("idx_users_lower_email");
      expect(expr.name).not.toBe(plain.name);
      expect(() => {
        validateIdentifier(expr.name);
      }).not.toThrow();
    });

    it("truncates multi-byte UTF-8 and 63/64-byte boundaries in truncatePgIdentifier", () => {
      const exact63 = "a".repeat(63);
      expect(truncatePgIdentifier(exact63)).toBe(exact63);

      const over64 = "a".repeat(64);
      const trunc64 = truncatePgIdentifier(over64);
      expect(Buffer.byteLength(trunc64, "utf8")).toBe(MAX_IDENTIFIER_LENGTH);
      expect(trunc64).toMatch(/_[0-9a-f]{8}$/);

      // 20 x 4-byte emoji = 80 UTF-8 bytes (40 UTF-16 code units < 63)
      const multibyte = "\u{1F600}".repeat(20);
      const truncMulti = truncatePgIdentifier(multibyte);
      expect(Buffer.byteLength(truncMulti, "utf8")).toBeLessThanOrEqual(
        MAX_IDENTIFIER_LENGTH,
      );
      expect(truncMulti).toMatch(/_[0-9a-f]{8}$/);
      expect(truncMulti).not.toContain("\uFFFD");
    });

    it("truncates auto-generated names exceeding 63 UTF-8 bytes with a hash suffix", () => {
      const parsed = CreateIndexSchema.parse({
        table: "organization_audit_events",
        columns: ["organization_id", "created_at", "event_type"],
      });
      expect(Buffer.byteLength(parsed.name, "utf8")).toBeLessThanOrEqual(
        MAX_IDENTIFIER_LENGTH,
      );
      expect(parsed.name).toMatch(/_[0-9a-f]{8}$/);
      expect(() => {
        validateIdentifier(parsed.name);
      }).not.toThrow();
    });

    it("produces distinct truncated names for inputs sharing the same prefix", () => {
      const a = truncatePgIdentifier(
        "idx_organization_audit_events_organization_id_created_at_event_type_a",
      );
      const b = truncatePgIdentifier(
        "idx_organization_audit_events_organization_id_created_at_event_type_b",
      );
      expect(a).not.toBe(b);
      expect(Buffer.byteLength(a, "utf8")).toBeLessThanOrEqual(
        MAX_IDENTIFIER_LENGTH,
      );
      expect(Buffer.byteLength(b, "utf8")).toBeLessThanOrEqual(
        MAX_IDENTIFIER_LENGTH,
      );
    });
  });

  describe("runInReadonlyContext monotonicity", () => {
    it("prevents nested callers from downgrading an active readonly context", () => {
      expect(isReadonlyContextActive()).toBe(false);
      runInReadonlyContext(true, () => {
        expect(isReadonlyContextActive()).toBe(true);
        runInReadonlyContext(false, () => {
          expect(isReadonlyContextActive()).toBe(true);
          expect(() => {
            assertWriteAllowedInContext("INSERT");
          }).toThrow(QueryError);
        });
        expect(isReadonlyContextActive()).toBe(true);
      });
      expect(isReadonlyContextActive()).toBe(false);
    });
  });

  describe("Win32 reserved device names and snapshot filename hardening", () => {
    it("rejects COM0, LPT0, console, and superscript devices in isWinReservedDeviceName", () => {
      expect(isWinReservedDeviceName("com0")).toBe(true);
      expect(isWinReservedDeviceName("COM0.tar.gz")).toBe(true);
      expect(isWinReservedDeviceName("lpt0")).toBe(true);
      expect(isWinReservedDeviceName("LPT0.meta.json")).toBe(true);
      expect(isWinReservedDeviceName("conin$")).toBe(true);
      expect(isWinReservedDeviceName("CONOUT$.tar.gz")).toBe(true);
      expect(isWinReservedDeviceName("com\u00b9")).toBe(true);
      expect(isWinReservedDeviceName("lpt\u00b2")).toBe(true);
      expect(isWinReservedDeviceName("con.")).toBe(true);
      expect(isWinReservedDeviceName("backup.tar.gz")).toBe(false);
    });

    it("rejects reserved devices and trailing dots or spaces in assertSafeSnapshotFilename", () => {
      for (const bad of [
        "com0",
        "lpt0",
        "COM0.tar.gz",
        "LPT0.meta.json",
        "snap.tar.gz.",
        "snap.tar.gz ",
      ]) {
        expect(() => {
          assertSafeSnapshotFilename(bad);
        }).toThrow(/Invalid snapshot filename/);
      }
      expect(() => {
        assertSafeSnapshotFilename("snap-2026-12-29.tar.gz");
      }).not.toThrow();
    });
  });
});
