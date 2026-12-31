import { test, expect } from "./fixtures.js";
import type { Client } from "@modelcontextprotocol/client";
import { createClient } from "./helpers.js";

test.describe.configure({ mode: "serial" });

test.describe("Progress Notifications (Transport Layer)", () => {
  let client: Client;

  test.beforeAll(async () => {
    client = await createClient();
  });

  test.afterAll(async () => {
    await client.close();
  });

  test("pg_dump_table emits progress events", async () => {
    const notifications: Array<{ progress: number; total?: number }> = [];

    // We use callTool with the onprogress option (SDK v2 2-arg signature)
    const response = await client.callTool(
      {
        name: "pg_dump_table",
        arguments: {
          table: "test_products",
          includeData: true,
          limit: 5, // keep it small for speed
        },
      },
      {
        onprogress: (progress) => {
          notifications.push({
            progress: progress.progress,
            total: progress.total,
          });
        },
      },
    );

    // Verify the tool actually completed
    expect(response.content.length).toBeGreaterThan(0);
    expect(response.isError).toBeFalsy();

    // Verify progress notifications were emitted and received over the transport
    expect(notifications.length).toBeGreaterThanOrEqual(2);

    // Verify the sequence: 1/3, 2/3, 3/3
    expect(notifications[0].progress).toBe(1);
    expect(notifications[0].total).toBe(3);

    // The last notification should be completion
    const last = notifications[notifications.length - 1];
    expect(last.progress).toBe(3);
    expect(last.total).toBe(3);
  });

  test("pg_copy_export emits complete 1/3..3/3 progress even on 0-row result", async () => {
    const notifications: Array<{ progress: number; total?: number }> = [];

    const response = await client.callTool(
      {
        name: "pg_copy_export",
        arguments: {
          query: "SELECT id FROM test_products WHERE 1 = 0",
          format: "csv",
        },
      },
      {
        onprogress: (progress) => {
          notifications.push({
            progress: progress.progress,
            total: progress.total,
          });
        },
      },
    );

    expect(response.isError).toBeFalsy();
    expect(notifications).toEqual([
      { progress: 1, total: 3 },
      { progress: 2, total: 3 },
      { progress: 3, total: 3 },
    ]);
  });

  test("pg_analyze emits 1/2 and 2/2 progress events", async () => {
    const notifications: Array<{ progress: number; total?: number }> = [];

    const response = await client.callTool(
      {
        name: "pg_analyze",
        arguments: { table: "test_products" },
      },
      {
        onprogress: (progress) => {
          notifications.push({
            progress: progress.progress,
            total: progress.total,
          });
        },
      },
    );

    expect(response.isError).toBeFalsy();
    expect(notifications).toEqual([
      { progress: 1, total: 2 },
      { progress: 2, total: 2 },
    ]);
  });

  test("pg_execute_code propagates progress notifications from inner pg.* calls", async () => {
    const notifications: Array<{ progress: number; total?: number }> = [];

    const response = await client.callTool(
      {
        name: "pg_execute_code",
        arguments: {
          code: 'return await pg.admin.analyze({ table: "test_products" });',
        },
      },
      {
        onprogress: (progress) => {
          notifications.push({
            progress: progress.progress,
            total: progress.total,
          });
        },
      },
    );

    expect(response.isError).toBeFalsy();
    expect(notifications).toEqual([
      { progress: 1, total: 2 },
      { progress: 2, total: 2 },
    ]);
  });

  test("pg_transaction_execute emits per-statement progress over Streamable HTTP", async () => {
    const notifications: Array<{ progress: number; total?: number }> = [];

    const response = await client.callTool(
      {
        name: "pg_transaction_execute",
        arguments: {
          read_only: true,
          statements: [
            { sql: "SELECT 1 AS a" },
            { sql: "SELECT 2 AS b" },
            { sql: "SELECT 3 AS c" },
          ],
        },
      },
      {
        onprogress: (progress) => {
          notifications.push({
            progress: progress.progress,
            total: progress.total,
          });
        },
      },
    );

    expect(response.isError).toBeFalsy();
    expect(notifications).toEqual([
      { progress: 1, total: 3 },
      { progress: 2, total: 3 },
      { progress: 3, total: 3 },
    ]);
  });

  test("pg_execute_code calling pg.core.readQuery({ stream: true }) preserves buffered rows", async () => {
    const notifications: Array<{ progress: number; total?: number }> = [];

    const response = await client.callTool(
      {
        name: "pg_execute_code",
        arguments: {
          code: 'const r = await pg.core.readQuery({ sql: "SELECT id FROM test_products LIMIT 3", stream: true }); return { hasRows: Array.isArray(r.rows), count: r.rows?.length ?? 0, streamed: r.streamed ?? false };',
        },
      },
      {
        onprogress: (progress) => {
          notifications.push({
            progress: progress.progress,
            total: progress.total,
          });
        },
      },
    );

    expect(response.isError).toBeFalsy();
    const text = (response.content[0] as { text?: string } | undefined)?.text ?? "{}";
    const parsed = JSON.parse(text) as {
      result?: { hasRows?: boolean; count?: number; streamed?: boolean };
    };
    expect(parsed.result).toEqual({
      hasRows: true,
      count: 3,
      streamed: false,
    });
    expect(notifications).toEqual([]);
  });

  test("validation-before-progress emits 0 notifications on invalid inputs", async () => {
    const copyNotifications: Array<{ progress: number; total?: number }> = [];
    await client.callTool(
      {
        name: "pg_copy_export",
        arguments: { query: "SELECT 1", format: "binary" },
      },
      {
        onprogress: (progress) => {
          copyNotifications.push({
            progress: progress.progress,
            total: progress.total,
          });
        },
      },
    );
    expect(copyNotifications).toEqual([]);

    const analyzeNotifications: Array<{ progress: number; total?: number }> = [];
    await client.callTool(
      {
        name: "pg_analyze",
        arguments: { columns: ["id"] },
      },
      {
        onprogress: (progress) => {
          analyzeNotifications.push({
            progress: progress.progress,
            total: progress.total,
          });
        },
      },
    );
    expect(analyzeNotifications).toEqual([]);
  });
});
