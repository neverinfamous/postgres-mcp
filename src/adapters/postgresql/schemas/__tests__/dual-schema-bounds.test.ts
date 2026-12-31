/**
 * Regression tests for dual-schema registration vs. handler validation parity.
 *
 * Ensures MCP-registered *SchemaBase schemas accept wrong-type/out-of-range
 * scalar inputs so handlers can return structured VALIDATION_ERROR payloads
 * instead of leaking raw SDK -32602 errors.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { ClusterSchema } from "../admin.js";
import { CronCreateExtensionSchema } from "../cron.js";
import { FindSchema, ModifyDocSchema, RemoveDocSchema } from "../docstore.js";
import {
  MaskDataSchema,
  MaskDataSchemaBase,
  SensitiveTablesSchema,
  SensitiveTablesSchemaBase,
  UserPrivilegesSchema,
  UserPrivilegesSchemaBase,
} from "../security.js";
import {
  EmbedSchema,
  EmbedSchemaBase,
  HybridSearchSchema,
  HybridSearchSchemaBase,
  VectorClusterSchema,
  VectorClusterSchemaBase,
  VectorCreateIndexSchema,
  VectorCreateIndexSchemaBase,
  VectorDimensionReduceSchema,
  VectorDimensionReduceSchemaBase,
} from "../vector/input.js";
import { RoleListSchema, RoleListSchemaBase } from "../roles.js";
import {
  BloatRiskInput,
  ConnectionSpikeInput,
} from "../performance-input-extra.js";
import {
  GeometryColumnSchema,
  GeometryColumnSchemaBase,
  GeometryDistanceSchemaBase,
} from "../postgis/basic.js";
import { CreateIndexSchema, CreateIndexSchemaBase, GetIndexesSchemaBase } from "../core/index-schemas.js";
import { ListTablesSchemaBase, ReadQuerySchemaBase } from "../core/queries.js";
import { CreateSequenceSchemaBase } from "../schema-mgmt.js";
import {
  StatsDescriptiveSchemaBase,
  StatsHypothesisSchemaBase,
  StatsPercentilesSchemaBase,
  StatsSamplingSchemaBase,
} from "../stats/base-schemas.js";
import { StatsHypothesisSchema, StatsPercentilesSchema } from "../stats/input.js";
import { ListViewsSchema, ListViewsSchemaBase } from "../schema-mgmt-list.js";
import { RegexpMatchSchema, RegexpMatchSchemaBase } from "../text-search.js";
import {
  ListObjectsSchema,
  ListObjectsSchemaBase,
} from "../../tools/core/schemas/input.js";
import {
  KcacheQueryStatsSchema,
  KcacheResourceAnalysisSchema,
  KcacheTopCpuSchema,
  KcacheTopIoSchema,
} from "../extensions/kcache.js";
import {
  LtreeMatchSchema,
  LtreeMatchSchemaBase,
  LtreeQuerySchema,
  LtreeQuerySchemaBase,
  LtreeSubpathSchema,
  LtreeSubpathSchemaBase,
} from "../extensions/ltree.js";
import {
  PgcryptoGenRandomUuidSchemaBase,
  PgcryptoGenSaltSchemaBase,
  PgcryptoRandomBytesSchemaBase,
} from "../extensions/pgcrypto.js";
import { StatsRankSchema, StatsRankSchemaBase } from "../stats/window.js";
import {
  AuditListBackupsSchema,
  AuditListBackupsSchemaBase,
  CopyExportSchema,
  CopyExportSchemaBase,
  CreateBackupPlanSchema,
  CreateBackupPlanSchemaBase,
  DumpTableSchema,
  DumpTableSchemaBase,
  PhysicalBackupSchema,
  PhysicalBackupSchemaBase,
} from "../backup.js";
import {
  StatsDistinctSchemaBase,
  StatsFrequencySchemaBase,
  StatsOutliersSchema,
  StatsOutliersSchemaBase,
  StatsSummarySchemaBase,
  StatsTopNSchema,
  StatsTopNSchemaBase,
} from "../stats/advanced.js";
import { createListExtensionsTool } from "../../tools/core/objects.js";
import { ObjectDetailsOutputSchema } from "../../tools/core/schemas/output.js";
import { createRoleListTool } from "../../tools/roles/management.js";
import {
  createMockPostgresAdapter,
  createMockRequestContext,
} from "../../../../__tests__/mocks/index.js";
import type { PostgresAdapter } from "../../postgres-adapter.js";

describe("dual-schema registration vs. handler bounds", () => {
  it("relaxes all 16 vector *SchemaBase numeric fields to accept raw strings", () => {
    expect(
      VectorCreateIndexSchemaBase.safeParse({
        lists: "abc",
        m: "abc",
        efConstruction: "abc",
        ef_construction: "abc",
      }).success,
    ).toBe(true);
    expect(
      VectorCreateIndexSchema.safeParse({
        table: "t",
        column: "c",
        lists: "abc",
      }).success,
    ).toBe(false);

    expect(
      HybridSearchSchemaBase.safeParse({
        vectorWeight: "abc",
        limit: "abc",
      }).success,
    ).toBe(true);
    expect(
      HybridSearchSchema.safeParse({
        table: "t",
        vectorWeight: "abc",
      }).success,
    ).toBe(false);

    expect(
      VectorClusterSchemaBase.safeParse({
        k: "abc",
        clusters: "abc",
        iterations: "abc",
        sampleSize: "abc",
      }).success,
    ).toBe(true);
    expect(
      VectorClusterSchema.safeParse({
        table: "t",
        column: "c",
        k: "abc",
      }).success,
    ).toBe(false);

    expect(
      VectorDimensionReduceSchemaBase.safeParse({
        limit: "abc",
        targetDimensions: "abc",
        target_dimensions: "abc",
        dimensions: "abc",
        seed: "abc",
      }).success,
    ).toBe(true);
    expect(
      VectorDimensionReduceSchema.safeParse({
        targetDimensions: 4,
        seed: "abc",
      }).success,
    ).toBe(false);

    expect(EmbedSchemaBase.safeParse({ dimensions: "abc" }).success).toBe(true);
    expect(EmbedSchema.safeParse({ text: "hi", dimensions: "abc" }).success).toBe(
      false,
    );
  });

  it("relaxes RoleListSchemaBase.limit and returns structured VALIDATION_ERROR from handler", async () => {
    const mcpSchema = RoleListSchemaBase.partial();
    for (const badLimit of [0, -1, 1001, "abc"]) {
      expect(mcpSchema.safeParse({ limit: badLimit }).success).toBe(true);
      expect(RoleListSchema.safeParse({ limit: badLimit }).success).toBe(false);
    }

    const mockAdapter = createMockPostgresAdapter();
    const tool = createRoleListTool(mockAdapter as unknown as PostgresAdapter);
    const ctx = createMockRequestContext();

    const resZero = (await tool.handler({ limit: 0 }, ctx)) as {
      success: boolean;
      code: string;
    };
    expect(resZero.success).toBe(false);
    expect(resZero.code).toBe("VALIDATION_ERROR");

    const resStr = (await tool.handler({ limit: "abc" }, ctx)) as {
      success: boolean;
      code: string;
    };
    expect(resStr.success).toBe(false);
    expect(resStr.code).toBe("VALIDATION_ERROR");
  });

  it("aligns BloatRiskInput minRows max and ConnectionSpikeInput warningPercent min", () => {
    const bloatRes = BloatRiskInput.safeParse({ minRows: 1_000_001 });
    expect(bloatRes.success).toBe(false);
    if (!bloatRes.success) {
      expect(bloatRes.error.issues[0]?.message).toBe(
        "minRows must be between 0 and 1000000",
      );
    }

    const spikeRes = ConnectionSpikeInput.safeParse({ warningPercent: -5 });
    expect(spikeRes.success).toBe(false);
    if (!spikeRes.success) {
      expect(spikeRes.error.issues[0]?.message).toBe(
        "warningPercent must be between 10 and 100",
      );
    }
  });

  it("relaxes GeometryColumnSchemaBase.srid and aligns ListViewsSchema.truncateDefinition cap to 4096", () => {
    expect(GeometryColumnSchemaBase.safeParse({ srid: "abc" }).success).toBe(
      true,
    );
    expect(
      GeometryColumnSchema.safeParse({
        table: "t",
        column: "g",
        srid: "abc",
      }).success,
    ).toBe(false);

    expect(
      ListViewsSchemaBase.safeParse({ truncateDefinition: 5000 }).success,
    ).toBe(true);
    expect(
      ListViewsSchema.safeParse({ truncateDefinition: 4096 }).success,
    ).toBe(true);
    expect(
      ListViewsSchema.safeParse({ truncateDefinition: 0 }).success,
    ).toBe(true);
    expect(
      ListViewsSchema.safeParse({ truncateDefinition: 4097 }).success,
    ).toBe(false);
  });

  it("preserves preprocessor aliases and relaxed bounds on *SchemaBase (H8, H9, M3)", () => {
    expect("filter" in StatsDescriptiveSchemaBase.shape).toBe(true);
    expect("col" in StatsDescriptiveSchemaBase.shape).toBe(true);
    expect("fractions" in StatsPercentilesSchemaBase.shape).toBe(true);
    expect("columns" in StatsSamplingSchemaBase.shape).toBe(true);
    expect("test" in StatsHypothesisSchemaBase.shape).toBe(true);
    expect("minvalue" in CreateSequenceSchemaBase.shape).toBe(true);
    expect("maxvalue" in CreateSequenceSchemaBase.shape).toBe(true);
    expect("name" in GetIndexesSchemaBase.shape).toBe(true);

    // H9: test alias promoted & blank populationStdDev does not force z_test
    const hyp = StatsHypothesisSchema.parse({
      table: "m",
      column: "v",
      test: "z_test",
      hypothesizedMean: 50,
    });
    expect(hyp.testType).toBe("z_test");
    const hypBlank = StatsHypothesisSchema.parse({
      table: "m",
      column: "v",
      populationStdDev: "",
    });
    expect(hypBlank.testType).toBe("t_test");

    // M3: *SchemaBase accepts raw strings/unbounded inputs for handler error formatting
    expect(
      GeometryDistanceSchemaBase.safeParse({
        point: { lat: "invalid", lng: -74 },
      }).success,
    ).toBe(true);
    expect(
      CreateIndexSchemaBase.safeParse({
        table: "t",
        columns: '["a"]',
        type: "BTREE",
      }).success,
    ).toBe(true);
    expect(
      CreateIndexSchema.safeParse({
        table: "t",
        columns: '["a"]',
        type: "BTREE",
      }).success,
    ).toBe(true);
    expect(ReadQuerySchemaBase.safeParse({ sql: "SELECT 1", limit: 0 }).success).toBe(true);
    expect(ListTablesSchemaBase.safeParse({ limit: -1 }).success).toBe(true);
    expect(
      StatsPercentilesSchemaBase.safeParse({
        table: "t",
        column: "v",
        percentiles: Array.from({ length: 101 }, () => 0.5),
      }).success,
    ).toBe(true);
  });

  it("relaxes kcache, pgcrypto, ltree, stats *SchemaBase fields and keeps strict handler bounds", async () => {
    expect(KcacheQueryStatsSchema.safeParse({ limit: "abc", minCalls: "abc", queryPreviewLength: "abc" }).success).toBe(true);
    expect(KcacheTopCpuSchema.safeParse({ limit: "abc", queryPreviewLength: "abc" }).success).toBe(true);
    expect(KcacheTopIoSchema.safeParse({ limit: "abc", queryPreviewLength: "abc" }).success).toBe(true);
    expect(KcacheResourceAnalysisSchema.safeParse({ limit: "abc", threshold: "abc", minCalls: "abc" }).success).toBe(true);

    expect(PgcryptoGenRandomUuidSchemaBase.safeParse({ count: "abc" }).success).toBe(true);
    expect(PgcryptoRandomBytesSchemaBase.safeParse({ length: "abc", encoding: "invalid" }).success).toBe(true);
    expect(PgcryptoGenSaltSchemaBase.safeParse({ iterations: "abc" }).success).toBe(true);

    expect(LtreeQuerySchemaBase.safeParse({ mode: "bad", limit: "abc", maxResults: "abc" }).success).toBe(true);
    expect(LtreeQuerySchema.safeParse({ table: "t", column: "p", path: "a", limit: "abc" }).success).toBe(false);
    expect(LtreeSubpathSchemaBase.safeParse({ offset: "abc", length: "abc", end: "abc" }).success).toBe(true);
    expect(LtreeSubpathSchema.safeParse({ path: "a.b.c", offset: "1", end: "3" }).success).toBe(true);
    expect(LtreeSubpathSchema.safeParse({ path: "a.b.c", offset: "abc" }).success).toBe(false);
    expect(LtreeMatchSchemaBase.safeParse({ limit: "abc", maxResults: "abc" }).success).toBe(true);
    expect(LtreeMatchSchema.safeParse({ table: "t", column: "p", pattern: "a.*", limit: "abc" }).success).toBe(false);

    expect(StatsRankSchemaBase.safeParse({ table: "t", orderBy: "id", method: "invalid" }).success).toBe(true);
    expect(StatsRankSchema.safeParse({ table: "t", orderBy: "id", method: "invalid" }).success).toBe(false);

    const mockAdapter = createMockPostgresAdapter();
    const extTool = createListExtensionsTool(mockAdapter as unknown as PostgresAdapter);
    const extRes = (await extTool.handler({ unexpected: true }, createMockRequestContext())) as {
      success: boolean;
      code: string;
    };
    expect(extRes.success).toBe(false);
    expect(extRes.code).toBe("VALIDATION_ERROR");

    const parsedDetails = ObjectDetailsOutputSchema.safeParse({
      name: "t",
      schema: "public",
      type: "table",
      columns: [],
      rowCount: 0,
      extraDynamicField: "ok",
    });
    expect(parsedDetails.success).toBe(true);
  });

  it("coerces string elements in StatsPercentilesSchema percentiles and rejects invalid strings", () => {
    const unit = StatsPercentilesSchema.parse({
      table: "t",
      column: "v",
      percentiles: ["0.25", "0.5"],
    });
    expect(unit.percentiles).toEqual([0.25, 0.5]);

    const pct = StatsPercentilesSchema.parse({
      table: "t",
      column: "v",
      fractions: ["25", "50"],
    });
    expect(pct.percentiles).toEqual([0.25, 0.5]);

    expect(
      StatsPercentilesSchema.safeParse({
        table: "t",
        column: "v",
        percentiles: ["abc"],
      }).success,
    ).toBe(false);
  });

  it("declares col and filter alias keys on advanced stats *SchemaBase definitions", () => {
    for (const schema of [
      StatsOutliersSchemaBase,
      StatsTopNSchemaBase,
      StatsDistinctSchemaBase,
      StatsFrequencySchemaBase,
    ]) {
      expect(schema.shape).toHaveProperty("col");
      expect(schema.shape).toHaveProperty("filter");
    }
    expect(StatsSummarySchemaBase.shape).toHaveProperty("filter");
  });

  it("relaxes backup *SchemaBase numeric scalars and stats *SchemaBase enums while keeping handler validation strict", () => {
    // CopyExportSchemaBase / CopyExportSchema
    expect(CopyExportSchemaBase.safeParse({ limit: "abc" }).success).toBe(true);
    expect(CopyExportSchema.parse({ table: "t", limit: "10" }).effectiveLimit).toBe(10);
    expect(CopyExportSchema.safeParse({ table: "t", limit: "abc" }).success).toBe(false);

    // CreateBackupPlanSchemaBase / CreateBackupPlanSchema
    expect(CreateBackupPlanSchemaBase.safeParse({ retention: "abc" }).success).toBe(true);
    expect(CreateBackupPlanSchema.parse({ retention: "7" }).retention).toBe(7);
    expect(CreateBackupPlanSchema.safeParse({ retention: "abc" }).success).toBe(false);

    // PhysicalBackupSchemaBase / PhysicalBackupSchema
    expect(PhysicalBackupSchemaBase.safeParse({ compress: "abc" }).success).toBe(true);
    expect(PhysicalBackupSchema.parse({ compress: "6" }).compress).toBe(6);
    expect(PhysicalBackupSchema.safeParse({ compress: "abc" }).success).toBe(false);

    // DumpTableSchemaBase / DumpTableSchema
    expect(DumpTableSchemaBase.safeParse({ limit: "abc" }).success).toBe(true);
    expect(DumpTableSchema.parse({ table: "t", limit: "25" }).limit).toBe(25);
    expect(DumpTableSchema.safeParse({ table: "t", limit: "abc" }).success).toBe(false);

    // AuditListBackupsSchemaBase / AuditListBackupsSchema
    expect(AuditListBackupsSchemaBase.safeParse({ limit: "abc" }).success).toBe(true);
    expect(AuditListBackupsSchema.parse({ limit: "15" }).limit).toBe(15);
    expect(AuditListBackupsSchema.safeParse({ limit: "abc" }).success).toBe(false);

    // StatsOutliersSchemaBase / StatsOutliersSchema
    expect(
      StatsOutliersSchemaBase.safeParse({ table: "t", column: "v", method: "invalid" }).success,
    ).toBe(true);
    expect(
      StatsOutliersSchema.safeParse({ table: "t", column: "v", method: "invalid" }).success,
    ).toBe(false);

    // StatsTopNSchemaBase / StatsTopNSchema
    expect(
      StatsTopNSchemaBase.safeParse({ table: "t", column: "v", direction: "sideways" }).success,
    ).toBe(true);
    expect(
      StatsTopNSchema.safeParse({ table: "t", column: "v", direction: "sideways" }).success,
    ).toBe(false);
  });

  it("relaxes security *SchemaBase bounds while keeping handler validation strict", () => {
    expect(
      MaskDataSchemaBase.safeParse({
        value: "abc",
        type: "partial",
        keepFirst: -1,
        keepLast: 99_999,
        maskChar: "",
      }).success,
    ).toBe(true);
    expect(
      MaskDataSchema.safeParse({
        value: "abc",
        type: "partial",
        keepFirst: -1,
      }).success,
    ).toBe(false);
    expect(
      MaskDataSchema.safeParse({
        value: "abc",
        type: "partial",
        maskChar: "",
      }).success,
    ).toBe(false);

    const longPatterns = ["a".repeat(129)];
    expect(
      SensitiveTablesSchemaBase.safeParse({ patterns: longPatterns }).success,
    ).toBe(true);
    expect(
      SensitiveTablesSchema.safeParse({ patterns: longPatterns }).success,
    ).toBe(false);
  });

  it("rejects non-record inputs on ClusterSchema/CronCreateExtensionSchema and non-JSON docstore filters safely", () => {
    expect(ClusterSchema.safeParse(undefined).success).toBe(true);
    expect(ClusterSchema.safeParse({}).success).toBe(true);
    expect(ClusterSchema.safeParse("users").success).toBe(false);
    expect(ClusterSchema.safeParse(["users"]).success).toBe(false);

    expect(CronCreateExtensionSchema.safeParse(undefined).success).toBe(true);
    expect(CronCreateExtensionSchema.safeParse({}).success).toBe(true);
    expect(CronCreateExtensionSchema.safeParse("bad").success).toBe(false);

    const bigIntFilter: Record<string, unknown> = { a: 1n };
    const circularFilter: Record<string, unknown> = {};
    circularFilter["self"] = circularFilter;
    expect(FindSchema.safeParse({ collection: "docs", filter: bigIntFilter }).success).toBe(false);
    expect(FindSchema.safeParse({ collection: "docs", filter: circularFilter }).success).toBe(false);
    expect(ModifyDocSchema.safeParse({ collection: "docs", filter: bigIntFilter }).success).toBe(false);
    expect(RemoveDocSchema.safeParse({ collection: "docs", filter: circularFilter }).success).toBe(false);

    expect(
      StatsHypothesisSchema.safeParse({
        table: "t",
        column: "v",
        testType: "z_test",
        populationStdDev: 0,
      }).success,
    ).toBe(false);
    expect(
      StatsHypothesisSchema.safeParse({
        table: "t",
        column: "v",
        testType: "z_test",
        populationStdDev: -5,
      }).success,
    ).toBe(false);
    expect(
      StatsHypothesisSchema.safeParse({
        table: "t",
        column: "v",
        testType: "z_test",
        sigma: 0,
      }).success,
    ).toBe(false);
  });

  let cachedSchemaBaseFiles: { rel: string; sf: ts.SourceFile }[] | undefined;
  const loadSchemaBaseSourceFiles = (): { rel: string; sf: ts.SourceFile }[] => {
    if (cachedSchemaBaseFiles) return cachedSchemaBaseFiles;
    const schemasRoot = join(process.cwd(), "src", "adapters", "postgresql", "schemas");
    const files: { rel: string; sf: ts.SourceFile }[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "__tests__") continue;
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath);
          continue;
        }
        if (!entry.name.endsWith(".ts")) continue;
        const sourceText = readFileSync(fullPath, "utf-8");
        if (!sourceText.includes("SchemaBase")) continue;
        const sf = ts.createSourceFile(fullPath, sourceText, ts.ScriptTarget.Latest, false);
        const rel = relative(process.cwd(), fullPath).replace(/\\/g, "/");
        files.push({ rel, sf });
      }
    };
    walk(schemasRoot);
    cachedSchemaBaseFiles = files;
    return files;
  };

  it("enforces zero strict constraints (.int/.min/.max/.refine/.strict/z.preprocess) on all exported *SchemaBase definitions", () => {
    const violations: string[] = [];
    const constraintRe = /\.(?:int|min|max|refine|strict)\(|z\.preprocess\(/;

    for (const { rel, sf } of loadSchemaBaseSourceFiles()) {
      for (const stmt of sf.statements) {
        if (!ts.isVariableStatement(stmt)) continue;
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name) || !decl.name.text.endsWith("SchemaBase")) continue;
          if (!decl.initializer) continue;
          const body = decl.initializer.getText(sf);
          if (constraintRe.test(body)) {
            violations.push(`${rel} :: ${decl.name.text}`);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  }, 15_000);

  it("keeps RegexpMatchSchemaBase alias fields aligned with preprocessTextParams", () => {
    for (const alias of ["value", "text", "query"] as const) {
      const baseInput = { table: "docs", column: "body", [alias]: "^foo" };
      expect(RegexpMatchSchemaBase.safeParse(baseInput).success).toBe(true);
      const parsed = RegexpMatchSchema.parse(baseInput);
      expect(parsed.pattern).toBe("^foo");
    }
  });

  it("keeps defaults off UserPrivilegesSchemaBase and applies them on UserPrivilegesSchema", () => {
    expect(UserPrivilegesSchemaBase.parse({})).toEqual({});
    expect(UserPrivilegesSchema.parse({})).toEqual({
      includeRoles: true,
      summary: false,
      includeGrants: false,
    });
  });

  it("allows singular string types in ListObjectsSchemaBase for preprocessListObjectsParams", () => {
    expect(ListObjectsSchemaBase.safeParse({ types: "table" }).success).toBe(
      true,
    );
    const parsed = ListObjectsSchema.parse({ types: "table" });
    expect(parsed.types).toEqual(["table"]);
  });

  it("preserves schema on HybridSearchSchemaBase and HybridSearchSchema", () => {
    const baseParsed = HybridSearchSchemaBase.safeParse({
      schema: "analytics",
    });
    expect(baseParsed.success).toBe(true);
    if (baseParsed.success) {
      expect(baseParsed.data.schema).toBe("analytics");
    }
    const parsed = HybridSearchSchema.parse({
      table: "docs",
      schema: "analytics",
      vectorColumn: "emb",
      textColumn: "body",
      vector: [1, 0],
      textQuery: "hello",
    });
    expect(parsed.schema).toBe("analytics");
  });

  it("rejects iterations for md5 and des in PgcryptoGenSaltSchema", async () => {
    const { PgcryptoGenSaltSchema } = await import("../extensions/pgcrypto.js");
    expect(
      PgcryptoGenSaltSchema.safeParse({ type: "md5", iterations: 10 }).success,
    ).toBe(false);
    expect(
      PgcryptoGenSaltSchema.safeParse({ type: "des", iterations: 10 }).success,
    ).toBe(false);
    expect(
      PgcryptoGenSaltSchema.safeParse({ type: "bf", iterations: 10 }).success,
    ).toBe(true);
  });

  it("accepts undefined input on all-optional backup and extension create schemas", async () => {
    const { PgcryptoCreateExtensionSchema } = await import(
      "../extensions/pgcrypto.js"
    );
    const { LtreeCreateExtensionSchema } = await import(
      "../extensions/ltree.js"
    );
    const { DumpSchemaSchema } = await import("../backup.js");
    expect(DumpSchemaSchema.safeParse(undefined).success).toBe(true);
    expect(CreateBackupPlanSchema.safeParse(undefined).success).toBe(true);
    expect(PhysicalBackupSchema.safeParse(undefined).success).toBe(true);
    expect(AuditListBackupsSchema.safeParse(undefined).success).toBe(true);
    expect(PgcryptoCreateExtensionSchema.safeParse(undefined).success).toBe(true);
    expect(LtreeCreateExtensionSchema.safeParse(undefined).success).toBe(true);
  });

  it("does not duplicate jobId in CronCleanupHistorySchema error path", async () => {
    const { CronCleanupHistorySchema } = await import("../cron.js");
    const res = CronCleanupHistorySchema.safeParse({ jobId: "abc" });
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.issues[0]?.path).toEqual(["jobId"]);
    }
  });

  it("keeps all window *SchemaBase fields optional and enforces schema on table-targeting *SchemaBase", () => {
    const windowRequiredViolations: string[] = [];
    const missingSchemaViolations: string[] = [];
    const exemptedNoSchema = new Set([
      // partman schemas accept schema.table in parentTable/targetTable directly
      "PartmanCreateParentSchemaBase",
      "PartmanRunMaintenanceSchemaBase",
      "PartmanShowConfigSchemaBase",
      "PartmanShowPartitionsSchemaBase",
      "PartmanPartitionDataSchemaBase",
      "PartmanRetentionSchemaBase",
      "PartmanUndoPartitionSchemaBase",
      "PartmanAnalyzeHealthSchemaBase",
      "PartmanCheckDefaultSchemaBase",
      // Dump/backup, polymorphic reindex, or helper schemas with alternate qualification
      "AuditListBackupsSchemaBase",
      "ReindexSchemaBase",
      "SchemaDiffSchemaBase",
    ]);

    for (const { rel, sf } of loadSchemaBaseSourceFiles()) {
      for (const stmt of sf.statements) {
        if (!ts.isVariableStatement(stmt)) continue;
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name) || !decl.name.text.endsWith("SchemaBase")) continue;
          const name = decl.name.text;
          const init = decl.initializer;
          if (!init || !ts.isCallExpression(init)) continue;
          if (init.expression.getText(sf) !== "z.object") continue;
          const arg0 = init.arguments[0];
          if (!arg0 || !ts.isObjectLiteralExpression(arg0)) continue;
          let hasTableKey = false;
          let hasSchemaKey = false;
          for (const prop of arg0.properties) {
            if (!ts.isPropertyAssignment(prop)) continue;
            const propName = prop.name.getText(sf).replace(/['"]/g, "");
            if (propName === "table" || propName === "tableName") hasTableKey = true;
            if (propName === "schema") hasSchemaKey = true;
            if (
              rel.endsWith("stats/window.ts") &&
              !prop.initializer.getText(sf).includes(".optional()")
            ) {
              windowRequiredViolations.push(`${rel} :: ${name}.${propName}`);
            }
          }
          if (hasTableKey && !hasSchemaKey && !exemptedNoSchema.has(name)) {
            missingSchemaViolations.push(`${rel} :: ${name}`);
          }
        }
      }
    }

    expect(windowRequiredViolations).toEqual([]);
    expect(missingSchemaViolations).toEqual([]);
  }, 15_000);

  it("skips JSON.parse on deeply nested CreateIndexSchema columns strings while parsing flat string arrays", () => {
    const deepCols = "[".repeat(100) + "]".repeat(100);
    const rejected = CreateIndexSchema.safeParse({
      name: "idx_test",
      table: "users",
      columns: deepCols,
    });
    expect(rejected.success).toBe(false);

    const accepted = CreateIndexSchema.safeParse({
      name: "idx_test",
      table: "users",
      columns: '["a","b"]',
    });
    expect(accepted.success).toBe(true);
    if (accepted.success) {
      expect(accepted.data.columns).toEqual(["a", "b"]);
    }
  });
});
